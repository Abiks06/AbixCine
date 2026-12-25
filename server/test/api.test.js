// Integration test against a real Postgres: DATABASE_URL=... JWT_SECRET=... npm test
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ownDatabase } from "./ownDatabase.js";

const removeDatabase = ownDatabase();
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret-123";
process.env.NODE_ENV ??= "test";
const { buildApp } = await import("../src/app.js");
const { migrate, pool, q } = await import("../src/db.js");

let app;
const email = `t${Date.now()}@example.com`;
let tokens;

before(async () => {
  await migrate();
  app = await buildApp({ logger: false });
});
after(async () => {
  await q(`DELETE FROM users WHERE email = $1`, [email]);
  await app.close();
  await pool.end();
  removeDatabase();
});

const call = (method, url, body, token) =>
  app.inject({ method, url, payload: body, headers: token ? { authorization: `Bearer ${token}` } : {} });

test("signup, duplicate, login", async () => {
  let r = await call("POST", "/auth/signup", { email, password: "short" });
  assert.equal(r.statusCode, 400);
  r = await call("POST", "/auth/signup", { email, password: "correct horse", name: "Ayo" });
  assert.equal(r.statusCode, 200);
  tokens = r.json();
  assert.equal(tokens.user.name, "Ayo");
  r = await call("POST", "/auth/signup", { email: email.toUpperCase(), password: "correct horse" });
  assert.equal(r.statusCode, 409);
  r = await call("POST", "/auth/login", { email, password: "wrong pass" });
  assert.equal(r.statusCode, 401);
  r = await call("POST", "/auth/login", { email, password: "correct horse" });
  assert.equal(r.statusCode, 200);
});

test("auth required", async () => {
  assert.equal((await call("GET", "/me")).statusCode, 401);
  assert.equal((await call("GET", "/me", null, "garbage")).statusCode, 401);
  assert.equal((await call("GET", "/me", null, tokens.accessToken)).json().user.email, email);
});

test("devices saving the same show at the same moment all count", async () => {
  const t = tokens.accessToken;
  const key = "tmdb:tv:1396";
  const media = { key, kind: "tv", title: "Y", genres: [], overview: "" };
  const watched = [1, 2, 3, 4, 5, 6];
  // The embedded database answers so fast that the requests would take turns: hold each read back a
  // moment, as a real one across the network does, so that they all start from the same row.
  const query = pool.query;
  pool.query = async (text, params) => {
    const r = await query.call(pool, text, params);
    if (/^SELECT data, updated_at, deleted_at/.test(text)) await new Promise((done) => setTimeout(done, 30));
    return r;
  };
  const answers = await Promise.all(
    watched.map((episode) =>
      call("PUT", `/progress/${key}`, {
        media, season: 1, episode, position: 10, duration: 1400, updatedAt: 5000 + episode,
        episodes: { [`s1:e${episode}`]: { season: 1, episode, position: 10, duration: 1400, updatedAt: 5000 + episode } },
      }, t),
    ),
  ).finally(() => (pool.query = query));
  assert.deepEqual(answers.map((r) => r.statusCode), watched.map(() => 200));
  const row = (await call("GET", "/sync", null, t)).json().progress.find((p) => p.media.key === key);
  assert.deepEqual(Object.keys(row.episodes).sort(), watched.map((e) => `s1:e${e}`));
  assert.equal(row.episode, 6);
  await call("DELETE", `/progress/${key}`, null, t);
});

test("progress sync keeps the newest write", async () => {
  const t = tokens.accessToken;
  const media = { key: "anilist:21", kind: "anime", title: "X", genres: [], overview: "" };
  await call("PUT", "/progress/anilist:21", { media, episode: 3, audio: "dub", position: 100, duration: 1400, updatedAt: 2000 }, t);
  await call("PUT", "/progress/anilist:21", { media, episode: 2, position: 50, duration: 1400, updatedAt: 1000 }, t); // older, ignored
  await call("PUT", "/watchlist/tmdb:movie:603", { media: { ...media, key: "tmdb:movie:603" } }, t);
  await call("PUT", "/settings", { preferredQuality: 720, animeAudio: "dub", libraryPaths: ["C:/x"] }, t);
  const s = (await call("GET", "/sync", null, t)).json();
  assert.equal(s.progress[0].episode, 3);
  assert.equal(s.progress[0].audio, "dub");
  assert.equal(s.watchlist.length, 1);
  assert.deepEqual(s.settings, { preferredQuality: 720, animeAudio: "dub" }); // libraryPaths stays local
});

test("deletes leave tombstones so another device's sync can't resurrect them", async () => {
  const t = tokens.accessToken;
  const media = { key: "tmdb:tv:1399", kind: "tv", title: "GoT", genres: [], overview: "" };
  const now = Date.now();
  await call("PUT", "/progress/tmdb:tv:1399", { media, season: 1, episode: 1, position: 10, duration: 3000, updatedAt: now - 5000 }, t);
  await call("PUT", "/watchlist/tmdb:tv:1399", { media }, t);
  await call("DELETE", "/progress/tmdb:tv:1399", null, t);
  await call("DELETE", "/watchlist/tmdb:tv:1399", null, t);

  let s = (await call("GET", "/sync", null, t)).json();
  assert.equal(s.progress.some((p) => p.media.key === "tmdb:tv:1399"), false);
  assert.equal(s.watchlist.some((w) => w.media.key === "tmdb:tv:1399"), false);
  assert.ok(s.progressDeleted.some((d) => d.key === "tmdb:tv:1399" && d.deletedAt > 0));
  assert.ok(s.watchlistDeleted.some((d) => d.key === "tmdb:tv:1399"));

  // A stale device pushing its older copy doesn't bring the progress back...
  await call("PUT", "/progress/tmdb:tv:1399", { media, season: 1, episode: 1, position: 10, duration: 3000, updatedAt: now - 4000 }, t);
  s = (await call("GET", "/sync", null, t)).json();
  assert.equal(s.progress.some((p) => p.media.key === "tmdb:tv:1399"), false);

  // ...but watching it again (a newer write) and re-adding it to the list do.
  await call("PUT", "/progress/tmdb:tv:1399", { media, season: 1, episode: 2, position: 20, duration: 3000, updatedAt: Date.now() + 1000 }, t);
  await call("PUT", "/watchlist/tmdb:tv:1399", { media }, t);
  s = (await call("GET", "/sync", null, t)).json();
  assert.equal(s.progress.find((p) => p.media.key === "tmdb:tv:1399")?.episode, 2);
  assert.ok(s.watchlist.some((w) => w.media.key === "tmdb:tv:1399"));
  assert.equal(s.watchlistDeleted.some((d) => d.key === "tmdb:tv:1399"), false);
});

test("a removal made offline doesn't take what was watched since with it", async () => {
  const t = tokens.accessToken;
  const media = (id) => ({ key: `tmdb:tv:${id}`, kind: "tv", title: "Late", genres: [], overview: "" });
  const at = (id, ago) => call("PUT", `/progress/tmdb:tv:${id}`, { media: media(id), season: 1, episode: 1, position: 10, duration: 3000, updatedAt: Date.now() - ago }, t);
  const HOUR = 3600_000;
  await at(71, 5 * HOUR);
  await at(72, HOUR);
  await call("PUT", "/watchlist/tmdb:tv:72", { media: media(72) }, t);
  // Both removed three hours ago on a PC that has only now come online.
  await call("DELETE", "/progress/tmdb:tv:71", { agoMs: 3 * HOUR }, t);
  await call("POST", "/sync/batch", { ops: [{ path: "/progress/tmdb:tv:72", method: "DELETE", body: { agoMs: 3 * HOUR } }, { path: "/watchlist/tmdb:tv:72", method: "DELETE", body: { agoMs: 3 * HOUR } }] }, t);
  let s = (await call("GET", "/sync", null, t)).json();
  const has = (id) => s.progress.some((p) => p.media.key === `tmdb:tv:${id}`);
  assert.deepEqual([has(71), has(72)], [false, true]);
  assert.ok(s.watchlist.some((w) => w.media.key === "tmdb:tv:72"));
  // Something another device watched after the removal, but sends later still, counts too.
  await at(71, 2 * HOUR);
  s = (await call("GET", "/sync", null, t)).json();
  assert.equal(has(71), true);
  // A removal made just now always works, whatever the clocks say.
  await call("DELETE", "/progress/tmdb:tv:72", { agoMs: 900 }, t);
  s = (await call("GET", "/sync", null, t)).json();
  assert.equal(has(72), false);
});

test("one account's lists can't make a sync reply huge", async () => {
  const r = (await call("POST", "/auth/signup", { email: `big${Date.now()}@example.com`, password: "correct horse" })).json();
  const t = r.accessToken;
  try {
    // 40 titles of about 300 KB each, title 40 the newest.
    await q(
      `INSERT INTO progress (user_id, media_key, data, updated_at)
       SELECT $1, 'tmdb:tv:' || n, jsonb_build_object('media', jsonb_build_object('key', 'tmdb:tv:' || n), 'pad', repeat('x', 300000)),
              now() - make_interval(mins => 100 - n)
       FROM generate_series(1, 40) n`,
      [r.user.id],
    );
    const res = await call("GET", "/sync", null, t);
    assert.ok(res.body.length < 9 * 1024 * 1024, `reply of ${res.body.length} bytes`);
    const got = res.json().progress.map((p) => p.media.key);
    assert.ok(got.length > 20 && got.length < 40);
    assert.deepEqual(got, got.map((_, i) => `tmdb:tv:${40 - i}`)); // the newest, none skipped

    // My List: full by size, though far from 2000 titles.
    const media = (id, size) => ({ key: `tmdb:movie:${id}`, kind: "movie", title: "X", genres: [], overview: "x".repeat(size) });
    await q(
      `INSERT INTO watchlist (user_id, media_key, media)
       SELECT $1, 'tmdb:movie:' || n, jsonb_build_object('key', 'tmdb:movie:' || n, 'overview', repeat('x', 7900)) FROM generate_series(1, 530) n`,
      [r.user.id],
    );
    const add = (id, size) => call("PUT", `/watchlist/tmdb:movie:${id}`, { media: media(id, size) }, t);
    assert.equal((await add(9001, 7000)).json().error, "watchlist_full");
    for (let n = 1; n <= 5; n++) await call("DELETE", `/watchlist/tmdb:movie:${n}`, null, t);
    assert.equal((await add(9001, 7000)).statusCode, 200);
    assert.equal((await add(9001, 100)).statusCode, 200); // refreshing a saved title still works
  } finally {
    await q(`DELETE FROM users WHERE id = $1`, [r.user.id]);
  }
});

test("refresh rotation, retry grace and reuse detection", async () => {
  let r = await call("POST", "/auth/refresh", { refreshToken: tokens.refreshToken });
  assert.equal(r.statusCode, 200);
  const next = r.json();
  // A retry of the old token right away (lost response) is refused but doesn't sign the user out.
  r = await call("POST", "/auth/refresh", { refreshToken: tokens.refreshToken });
  assert.equal(r.statusCode, 401);
  r = await call("POST", "/auth/refresh", { refreshToken: next.refreshToken });
  assert.equal(r.statusCode, 200);
  const third = r.json();
  // Reuse long after rotation is a theft signal: the whole family dies.
  await q(`UPDATE refresh_tokens SET replaced_at = now() - interval '5 minutes' WHERE replaced_at IS NOT NULL`);
  r = await call("POST", "/auth/refresh", { refreshToken: next.refreshToken });
  assert.equal(r.statusCode, 401);
  r = await call("POST", "/auth/refresh", { refreshToken: third.refreshToken });
  assert.equal(r.statusCode, 401);
  tokens = (await call("POST", "/auth/login", { email, password: "correct horse" })).json();
});

const login = async () =>
  (await app.inject({ method: "POST", url: "/auth/login", payload: { email, password: "correct horse" }, remoteAddress: "10.0.1.1" })).json();
/** Each from its own address: these tests are about the tokens, not the per-address limit. */
let address = 0;
const refresh = (refreshToken, retryId) =>
  app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken, retryId }, remoteAddress: `10.0.0.${++address}` });
const RETRY = "6f1c2f0e-9d0b-4a51-8f0e-1a2b3c4d5e6f";
const logout = (refreshToken) => call("POST", "/auth/logout", { refreshToken });
const minutesPass = () => q(`UPDATE refresh_tokens SET replaced_at = replaced_at - interval '5 minutes' WHERE replaced_at IS NOT NULL`);

test("a refresh whose answer got lost can be asked for again", async () => {
  const start = await login();
  assert.equal((await refresh(start.refreshToken, RETRY)).statusCode, 200); // never reached the device
  assert.equal((await refresh(start.refreshToken, RETRY)).statusCode, 200); // nor did this one
  const r = await refresh(start.refreshToken, RETRY);
  assert.equal(r.statusCode, 200);
  assert.equal((await call("GET", "/me", null, r.json().accessToken)).statusCode, 200);
  // The device carries on as usual from there.
  assert.equal((await refresh(r.json().refreshToken)).statusCode, 200);
});

test("a spent token alone gets nobody in: only whoever asked first may ask again", async () => {
  const start = await login();
  const owner = (await refresh(start.refreshToken, RETRY)).json();
  assert.equal((await refresh(start.refreshToken)).statusCode, 401);
  assert.equal((await refresh(start.refreshToken, "00000000-0000-4000-8000-000000000000")).statusCode, 401);
  // And trying it did the device no harm.
  assert.equal((await refresh(owner.refreshToken)).statusCode, 200);
});

test("asking again leaves one live token", async () => {
  const start = await login();
  const first = (await refresh(start.refreshToken, RETRY)).json();
  const second = (await refresh(start.refreshToken, RETRY)).json();
  assert.equal((await refresh(first.refreshToken)).statusCode, 401);
  await minutesPass();
  // The replaced one turning up later means two holders: the whole family dies.
  assert.equal((await refresh(first.refreshToken)).statusCode, 401);
  assert.equal((await refresh(second.refreshToken)).statusCode, 401);
});

test("an old token is no retry after the window, or after signing out", async () => {
  let start = await login();
  let next = (await refresh(start.refreshToken, RETRY)).json();
  await minutesPass();
  assert.equal((await refresh(start.refreshToken, RETRY)).statusCode, 401);
  assert.equal((await refresh(next.refreshToken)).statusCode, 401);

  start = await login();
  next = (await refresh(start.refreshToken, RETRY)).json();
  await logout(next.refreshToken);
  assert.equal((await refresh(start.refreshToken, RETRY)).statusCode, 401);
});

test("signing out with a token whose replacement never arrived ends that one too", async () => {
  const start = await login();
  const lost = (await refresh(start.refreshToken, RETRY)).json();
  await logout(start.refreshToken);
  assert.equal((await refresh(start.refreshToken, RETRY)).statusCode, 401);
  assert.equal((await refresh(lost.refreshToken)).statusCode, 401);
});

test("signing out wins over renewals on their way at the same moment", async () => {
  const start = await login();
  const next = (await refresh(start.refreshToken, RETRY)).json();
  const all = await Promise.all([refresh(start.refreshToken, RETRY), logout(next.refreshToken), refresh(start.refreshToken, RETRY)]);
  for (const r of [all[0], all[2]]) if (r.statusCode === 200) assert.equal((await refresh(r.json().refreshToken)).statusCode, 401);
});

test("a token from before families is still guarded against reuse", async () => {
  const start = await login();
  await q(`UPDATE refresh_tokens SET family_id = NULL WHERE revoked_at IS NULL`);
  await refresh(start.refreshToken, RETRY);
  const next = (await refresh(start.refreshToken, RETRY)).json();
  await minutesPass();
  assert.equal((await refresh(start.refreshToken)).statusCode, 401);
  assert.equal((await refresh(next.refreshToken)).statusCode, 401);
});

test("skip intros automatically follows the account", async () => {
  const t = tokens.accessToken;
  await call("PUT", "/settings", { autoSkipIntro: true }, t);
  assert.equal((await call("GET", "/sync", null, t)).json().settings.autoSkipIntro, true);
  await call("PUT", "/settings", { autoSkipIntro: "yes" }, t);
  assert.equal((await call("GET", "/sync", null, t)).json().settings.autoSkipIntro, true);
});

test("sync timestamps are validated and clamped", async () => {
  const t = tokens.accessToken;
  const media = { key: "anilist:22", kind: "anime", title: "Y", genres: [], overview: "" };
  let r = await call("PUT", "/progress/anilist:22", { media, position: 1, duration: 10, updatedAt: "soon" }, t);
  assert.equal(r.statusCode, 400);
  r = await call("PUT", "/progress/anilist:22", { media, position: 1, duration: 10, updatedAt: 1e20 }, t);
  assert.equal(r.statusCode, 200); // used to be a 500 "Invalid time value"; now clamped
  // A device clock in the year 3000 must not lock the row forever.
  await call("PUT", "/progress/anilist:22", { media, episode: 1, position: 1, duration: 10, updatedAt: 32503680000000 }, t);
  await new Promise((res) => setTimeout(res, 5));
  await call("PUT", "/progress/anilist:22", { media, episode: 2, position: 1, duration: 10, updatedAt: Date.now() + 6 * 60_000 }, t);
  const s = (await call("GET", "/sync", null, t)).json();
  assert.equal(s.progress.find((p) => p.media.key === "anilist:22").episode, 2);
  r = await call("PUT", "/watchlist/tmdb:movie:1", { media: { blob: "x".repeat(9000) } }, t);
  assert.equal(r.statusCode, 400);
});

test("sign out everywhere kills access tokens", async () => {
  const t = tokens.accessToken;
  assert.equal((await call("POST", "/auth/logout-all", null, t)).statusCode, 200);
  assert.equal((await call("GET", "/me", null, t)).statusCode, 401);
  assert.equal((await call("POST", "/auth/refresh", { refreshToken: tokens.refreshToken })).statusCode, 401);
  tokens = (await call("POST", "/auth/login", { email, password: "correct horse" })).json();
  assert.equal((await call("GET", "/me", null, tokens.accessToken)).statusCode, 200);
});

test("health checks the database", async () => {
  const r = await call("GET", "/health");
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().ok, true);
});

test("tmdb proxy is off without a key", async () => {
  delete process.env.TMDB_KEY;
  const r = await call("GET", "/tmdb/movie/popular", null, tokens.accessToken);
  assert.equal(r.statusCode, 501);
  const p = await call("GET", "/tmdb/person/525", null, tokens.accessToken);
  assert.notEqual(p.statusCode, 400);
  assert.equal(p.statusCode, 501);
});

test("subtitlePref sync validates, sanitizes, and enforces size limits", async () => {
  const t = tokens.accessToken;

  // Reject non-plain-object payloads
  for (const bad of ["string", ["array"], 123, null]) {
    const r = await call("PUT", "/settings", { subtitlePref: bad }, t);
    assert.equal(r.statusCode, 400);
  }

  // Reject oversized subtitlePref (> 2048 bytes)
  const oversized = await call("PUT", "/settings", { subtitlePref: { lang: "en", pad: "x".repeat(2500) } }, t);
  assert.equal(oversized.statusCode, 400);

  // Sanitize unknown/nested/unsafe fields while keeping valid primitives
  const valid = await call(
    "PUT",
    "/settings",
    {
      subtitlePref: {
        mode: "on",
        lang: "PT-BR",
        secondaryLang: "en",
        size: "l",
        font: "rounded",
        color: "#FFE88A",
        bg: "glass",
        bgOpacity: 0.8,
        edge: "outline",
        bottomPct: 12,
        lineHeight: 1.4,
        preferHearingImpaired: "avoid",
        autoFetchOnline: true,
        unknownKey: "should-be-dropped",
        nested: { deep: true },
      },
    },
    t,
  );
  assert.equal(valid.statusCode, 200);

  const synced = (await call("GET", "/sync", null, t)).json();
  assert.deepEqual(synced.settings.subtitlePref, {
    mode: "on",
    lang: "pt-br",
    secondaryLang: "en",
    size: "l",
    font: "rounded",
    color: "#ffe88a",
    bg: "glass",
    bgOpacity: 0.8,
    edge: "outline",
    bottomPct: 12,
    lineHeight: 1.4,
    preferHearingImpaired: "avoid",
    autoFetchOnline: true,
  });

  // Reject invalid color / size values via sanitization
  const unsafeColor = await call(
    "PUT",
    "/settings",
    { subtitlePref: { size: "m", color: "javascript:alert(1)", bgOpacity: 5 } },
    t,
  );
  assert.equal(unsafeColor.statusCode, 200);
  const afterUnsafe = (await call("GET", "/sync", null, t)).json();
  assert.deepEqual(afterUnsafe.settings.subtitlePref, { size: "m" });
});

test("failed logins for one account never lock anyone else out", async () => {
  const from = (ip, body) => app.inject({ method: "POST", url: "/auth/login", payload: body, remoteAddress: ip });
  const victim = `victim${Date.now()}@example.com`;
  let last;
  for (let i = 0; i < 9; i++) last = await from("10.9.0.1", { email: victim, password: "wrong pass" });
  assert.equal(last.statusCode, 429, "the guesser is limited");
  // A different person on a different address signs in normally.
  const r = await from("10.9.0.2", { email, password: "correct horse" });
  assert.equal(r.statusCode, 200);
  // And a request with no body at all is rejected as bad credentials, not counted against everyone.
  assert.equal((await from("10.9.0.3", undefined)).statusCode, 401);
});

test("progress rows must carry their title", async () => {
  const t = tokens.accessToken;
  let r = await call("PUT", "/progress/anilist:77", { position: 10, duration: 100, updatedAt: Date.now() }, t);
  assert.equal(r.statusCode, 400);
  r = await call("PUT", "/progress/anilist:77", { media: { key: "anilist:77", kind: "anime", title: "Y", genres: [], overview: "" }, position: -5, duration: 100 }, t);
  assert.equal(r.statusCode, 400);
});

test("settings sync drops malformed fields and keeps source toggles", async () => {
  const t = tokens.accessToken;
  const r = await call("PUT", "/settings", { preferredQuality: "huge", animeAudio: "dub", disabledSources: ["vidlink"], enabledExtras: null, junk: 1 }, t);
  assert.equal(r.statusCode, 200);
  const s = (await call("GET", "/sync", null, t)).json().settings;
  assert.equal(s.animeAudio, "dub");
  assert.deepEqual(s.disabledSources, ["vidlink"]);
  assert.equal(s.enabledExtras, null);
  assert.ok(!("junk" in s));
  assert.notEqual(s.preferredQuality, "huge");
});

test("batched writes apply in order and answer each one", async () => {
  const t = tokens.accessToken;
  const media = { key: "anilist:5114", kind: "anime", title: "FMA", genres: [], overview: "" };
  const now = Date.now();
  let r = await call(
    "POST",
    "/sync/batch",
    {
      ops: [
        { path: "/progress/anilist%3A5114", method: "PUT", body: { media, episode: 4, position: 30, duration: 1400, updatedAt: now - 2000 } },
        { path: "/watchlist/anilist:5114", method: "PUT", body: { media } },
        { path: "/settings", method: "PUT", body: { autoplayNext: false } },
        { path: "/progress/anilist:5114", method: "PUT", body: { media, position: -1, duration: 1 } },
        { path: "/nope", method: "PUT", body: {} },
        { path: "/watchlist/anilist:5114", method: "DELETE" },
      ],
    },
    t,
  );
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().results.map((x) => x.status), [200, 200, 200, 400, 400, 200]);
  r = await call("GET", "/sync", null, t);
  const s = r.json();
  assert.equal(s.progress.find((p) => p.media.key === "anilist:5114")?.episode, 4);
  assert.equal(s.settings.autoplayNext, false);
  assert.ok(!s.watchlist.some((w) => w.media.key === "anilist:5114"));
  assert.ok(s.watchlistDeleted.some((w) => w.key === "anilist:5114"));
  // Too many at once, or no list at all, is refused whole.
  assert.equal((await call("POST", "/sync/batch", { ops: Array.from({ length: 51 }, () => ({ path: "/settings", method: "PUT", body: {} })) }, t)).statusCode, 400);
  assert.equal((await call("POST", "/sync/batch", { ops: "x" }, t)).statusCode, 400);
  assert.equal((await call("POST", "/sync/batch", { ops: [] })).statusCode, 401);
});

test("progress sync performs per-episode CRDT merge and persists caughtUp + full settings", async () => {
  const t = tokens.accessToken;
  const base = Date.now();
  const media = {
    key: "anilist:170942",
    kind: "anime",
    title: "Solo Leveling",
    genres: ["Action"],
    overview: "",
    status: "RELEASING",
    nextAiring: { episode: 5, at: base + 86_400_000 },
  };

  // Device A watches ep 3 to 410s at base - 2000
  let r = await call(
    "PUT",
    "/progress/anilist:170942",
    {
      media,
      episode: 3,
      position: 410,
      duration: 1440,
      updatedAt: base - 2000,
      episodes: {
        "s0:e3": { episode: 3, position: 410, duration: 1440, updatedAt: base - 2000 },
      },
      schemaVersion: 2,
    },
    t,
  );
  assert.equal(r.statusCode, 200);

  // Device B watches ep 4 and catches up at base - 1000, without sending ep 3
  r = await call(
    "PUT",
    "/progress/anilist:170942",
    {
      media,
      episode: 4,
      position: 0,
      duration: 1440,
      caughtUp: true,
      updatedAt: base - 1000,
      episodes: {
        "s0:e4": { episode: 4, position: 1440, duration: 1440, completed: true, updatedAt: base - 1000 },
      },
      schemaVersion: 2,
    },
    t,
  );
  assert.equal(r.statusCode, 200);

  // Legacy v1 write (no `episodes` map) on ep 5 should still preserve s0:e3 and s0:e4
  r = await call(
    "PUT",
    "/progress/anilist:170942",
    {
      media,
      episode: 5,
      position: 120,
      duration: 1440,
      updatedAt: base,
    },
    t,
  );
  assert.equal(r.statusCode, 200);

  const synced = (await call("GET", "/sync", null, t)).json();
  const row = synced.progress.find((p) => p.media.key === "anilist:170942");
  assert.ok(row);
  assert.equal(row.episode, 5);
  assert.equal(row.position, 120);
  assert.equal(row.episodes["s0:e3"]?.position, 410);
  assert.equal(row.episodes["s0:e4"]?.completed, true);
  assert.equal(row.episodes["s0:e5"]?.position, 120);

  // Newly synced settings fields persist across /settings -> /sync
  const sRes = await call(
    "PUT",
    "/settings",
    {
      downloadQuality: 1080,
      downloadFormat: "mp4",
      downloadQualityPolicy: "ask",
      theme: "alabaster",
      dynamicLight: false,
      subtitlePref: { signLayout: "positioned", assMode: "native" },
    },
    t,
  );
  assert.equal(sRes.statusCode, 200);
  const s = (await call("GET", "/sync", null, t)).json().settings;
  assert.equal(s.downloadQuality, 1080);
  assert.equal(s.downloadFormat, "mp4");
  assert.equal(s.downloadQualityPolicy, "ask");
  assert.equal(s.theme, "alabaster");
  assert.equal(s.dynamicLight, false);
  assert.equal(s.subtitlePref.signLayout, "positioned");
  assert.equal(s.subtitlePref.assMode, "native");
});
