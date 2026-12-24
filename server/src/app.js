import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { checkPassword, forgetTokenVersion, hashPassword, issueTokens, MAX_PASSWORD, pruneTokens, publicUser, requireUser, revokeAll, revokeRefresh, rotateRefresh } from "./auth.js";
import { q } from "./db.js";
import { tmdbProxy } from "./tmdb.js";

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KEY_RX = /^[a-z]+:[a-z0-9:]+$/i; // e.g. tmdb:movie:603, anilist:21
// Settings that follow the user across devices. Device-specific things (library folders) stay local.
const SYNCED_SETTINGS = [
  "preferredQuality",
  "autoplayNext",
  "autoSkipIntro",
  "reduceMotion",
  "animeAudio",
  "audioByTitle",
  "subtitlePref",
  "disabledSources",
  "enabledExtras",
  "downloadQuality",
  "downloadFormat",
  "downloadQualityPolicy",
  "theme",
  "dynamicLight",
];
const QUALITIES = new Set([2160, 1080, 720, 480]);
const DL_QUALITIES = new Set([2160, 1080, 720, 480, 360]);
const DL_FORMATS = new Set(["mp4", "mkv"]);
const DL_POLICIES = new Set(["ask", "strict", "best"]);
const THEMES = new Set(["noir", "crimson", "indigo", "emerald", "violet", "solstice", "alabaster", "washi"]);
const AUDIO = new Set(["sub", "dub"]);
const EP_KEY_RX = /^(main|s\d+:e\d+)$/;
const MAX_EPISODES = 2500;
const MAX_AUDIO_TITLES = 2000;
const MAX_SOURCE_IDS = 300;
const idList = (v) => Array.isArray(v) && v.length <= MAX_SOURCE_IDS && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 80);
/** Client clocks are trusted for last-write-wins, but never further ahead than this (else a bad clock locks a row forever). */
const MAX_SKEW_MS = 5 * 60_000;
const MAX_MEDIA_BYTES = 8 * 1024;
const MAX_SUBTITLE_PREF_BYTES = 2048;
const MAX_WATCHLIST = 2000;
/**
 * Every sync sends both lists whole, and one busy account must not make the server build a reply of
 * hundreds of megabytes. Far above what real lists take: about a kilobyte or two per title.
 */
const MAX_SYNC_PROGRESS_BYTES = 8 * 1024 * 1024;
const MAX_WATCHLIST_BYTES = 4 * 1024 * 1024;

const isPlainObject = (v) =>
  !!v && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

const SUBTITLE_ENUMS = {
  mode: new Set(["auto", "on", "off"]),
  size: new Set(["xs", "s", "m", "l", "xl"]),
  font: new Set(["sans", "serif", "mono", "rounded"]),
  bg: new Set(["glass", "box", "none"]),
  edge: new Set(["shadow", "outline", "raised", "none"]),
  preferHearingImpaired: new Set(["any", "avoid", "prefer"]),
  signLayout: new Set(["separate", "positioned", "hide"]),
  assMode: new Set(["native", "clean"]),
};

function sanitizeSubtitlePref(raw) {
  if (!isPlainObject(raw)) return null;
  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (!serialized || serialized.length > MAX_SUBTITLE_PREF_BYTES) return null;

  const clean = {};
  for (const [key, val] of Object.entries(raw)) {
    if (key === "on" || key === "autoFetchOnline") {
      if (typeof val === "boolean") clean[key] = val;
    } else if (key in SUBTITLE_ENUMS) {
      if (typeof val === "string" && SUBTITLE_ENUMS[key].has(val)) clean[key] = val;
    } else if (key === "lang" || key === "secondaryLang") {
      if (typeof val === "string") {
        const trimmed = val.trim().toLowerCase();
        if (trimmed.length <= 24 && /^[a-z0-9_-]*$/.test(trimmed)) clean[key] = trimmed;
      }
    } else if (key === "color") {
      if (typeof val === "string") {
        const trimmed = val.trim().toLowerCase();
        if (/^#[0-9a-f]{3,8}$/.test(trimmed)) clean[key] = trimmed;
      }
    } else if (key === "bgOpacity") {
      if (typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 1) clean[key] = val;
    } else if (key === "bottomPct") {
      if (typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 100) clean[key] = val;
    } else if (key === "lineHeight") {
      if (typeof val === "number" && Number.isFinite(val) && val >= 0.5 && val <= 4) clean[key] = val;
    }
  }
  return clean;
}

/** Parse a client timestamp: reject garbage, clamp the future. */
function clientTime(v) {
  const n = Number(v ?? Date.now());
  if (!Number.isFinite(n) || n < 1_000) return null;
  return new Date(Math.min(n, Date.now() + MAX_SKEW_MS));
}
const mediaOk = (m) =>
  isPlainObject(m) && typeof m.key === "string" && KEY_RX.test(m.key) && typeof m.title === "string" && JSON.stringify(m).length <= MAX_MEDIA_BYTES;
const optInt = (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 0 && v < 100_000);

/** Keep only well-formed values; a malformed field is dropped rather than stored and synced to every device. */
function sanitizeSettings(body) {
  const clean = {};
  for (const [k, v] of Object.entries(body)) {
    if (!SYNCED_SETTINGS.includes(k)) continue;
    if (k === "preferredQuality") {
      if (QUALITIES.has(v)) clean[k] = v;
    } else if (k === "autoplayNext" || k === "autoSkipIntro" || k === "reduceMotion") {
      if (typeof v === "boolean") clean[k] = v;
    } else if (k === "animeAudio") {
      if (AUDIO.has(v)) clean[k] = v;
    } else if (k === "audioByTitle") {
      if (!isPlainObject(v)) continue;
      const entries = Object.entries(v).filter(([key, a]) => KEY_RX.test(key) && key.length <= 80 && AUDIO.has(a));
      if (entries.length <= MAX_AUDIO_TITLES) clean[k] = Object.fromEntries(entries);
    } else if (k === "disabledSources") {
      if (idList(v)) clean[k] = v;
    } else if (k === "enabledExtras") {
      // null means "never chosen" on the client, which is different from an empty list.
      if (v === null || idList(v)) clean[k] = v;
    } else if (k === "downloadQuality") {
      if (v === null || DL_QUALITIES.has(v)) clean[k] = v;
    } else if (k === "downloadFormat") {
      if (DL_FORMATS.has(v)) clean[k] = v;
    } else if (k === "downloadQualityPolicy") {
      if (DL_POLICIES.has(v)) clean[k] = v;
    } else if (k === "theme") {
      if (typeof v === "string" && THEMES.has(v)) clean[k] = v;
    } else if (k === "dynamicLight") {
      if (typeof v === "boolean") clean[k] = v;
    } else if (k === "subtitlePref") {
      clean[k] = v; // validated separately by the route
    }
  }
  return clean;
}

function sanitizeEpisodes(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  const entries = Object.entries(raw);
  for (let i = 0; i < entries.length && Object.keys(out).length < MAX_EPISODES; i++) {
    const [epk, val] = entries[i];
    if (!EP_KEY_RX.test(epk) || !isPlainObject(val)) continue;
    const pos = typeof val.position === "number" && Number.isFinite(val.position) && val.position >= 0 && val.position < 1e7 ? val.position : null;
    const dur = typeof val.duration === "number" && Number.isFinite(val.duration) && val.duration >= 0 && val.duration < 1e7 ? val.duration : null;
    const uat = typeof val.updatedAt === "number" && Number.isFinite(val.updatedAt) && val.updatedAt >= 0 ? Math.min(val.updatedAt, Date.now() + MAX_SKEW_MS) : Date.now();
    if (pos === null || dur === null) continue;
    if (!optInt(val.season) || !optInt(val.episode)) continue;
    if (val.audio !== undefined && val.audio !== null && !AUDIO.has(val.audio)) continue;
    out[epk] = {
      ...(val.season != null ? { season: val.season } : {}),
      ...(val.episode != null ? { episode: val.episode } : {}),
      ...(val.audio ? { audio: val.audio } : {}),
      position: pos,
      duration: dur,
      updatedAt: uat,
      ...(val.completed === true ? { completed: true } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function mergeEpisodes(a, b) {
  if (!a && !b) return undefined;
  const out = { ...(a ?? {}) };
  for (const [k, ep] of Object.entries(b ?? {})) {
    if (!out[k] || ep.updatedAt > out[k].updatedAt) out[k] = ep;
  }
  const entries = Object.entries(out);
  if (entries.length > MAX_EPISODES) {
    entries.sort((x, y) => y[1].updatedAt - x[1].updatedAt);
    return Object.fromEntries(entries.slice(0, MAX_EPISODES));
  }
  return entries.length ? out : undefined;
}

export async function buildApp({ logger = true } = {}) {
  // Trust only Render's own proxy hop(s); `true` would let a client spoof X-Forwarded-For and dodge rate limits.
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
  const app = Fastify({ logger, bodyLimit: 512 * 1024, trustProxy: Number.isInteger(hops) && hops >= 0 && hops <= 5 ? hops : 1 });

  // Never leak SQL errors or upstream messages to clients.
  app.setErrorHandler((err, req, reply) => {
    if (err.validation || (err.statusCode && err.statusCode < 500)) return reply.code(err.statusCode ?? 400).send({ error: err.code ?? "bad_request" });
    if (err.code === "23503") return reply.code(401).send({ error: "unauthorized" }); // account deleted mid-session
    req.log.error(err);
    return reply.code(500).send({ error: "server_error" });
  });

  // Desktop app origins (Tauri on Windows uses http://tauri.localhost) plus local dev.
  await app.register(cors, {
    origin: (process.env.CORS_ORIGINS ?? "tauri://localhost,http://tauri.localhost,https://tauri.localhost,http://localhost:1420,http://localhost:4173").split(","),
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });

  // Touches the DB so Render's health check notices a dead database, not just a live process.
  app.get("/health", { config: { rateLimit: false } }, async (req, reply) => {
    try {
      await q("SELECT 1");
      return { ok: true, tmdbProxy: !!process.env.TMDB_KEY };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  if (process.env.NODE_ENV !== "test") setInterval(() => pruneTokens().catch(() => {}), 6 * 3600_000).unref();

  // ---------- auth ----------
  const authLimit = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };
  // Login limits run as preHandlers, i.e. after the JSON body is parsed. As an onRequest hook the
  // body was still undefined, so every client shared the one key "login:" and eight bad passwords
  // anywhere locked the whole service out for fifteen minutes.
  const loginEmail = (req) => (typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 200) : "");
  // createRateLimit, not app.rateLimit: the plugin lets only one of its own handlers run per
  // request, and the global one has already run by now, so an app.rateLimit preHandler is a no-op.
  const loginChecks = [
    app.createRateLimit({ max: 10, timeWindow: 60_000, keyGenerator: (req) => `auth:${req.ip}` }),
    // One address guessing at one account.
    app.createRateLimit({ max: 8, timeWindow: 15 * 60_000, keyGenerator: (req) => `login:${req.ip}:${loginEmail(req)}` }),
    // Many addresses guessing at one account: generous enough that a stranger can't cheaply lock the owner out.
    app.createRateLimit({ max: 60, timeWindow: 15 * 60_000, keyGenerator: (req) => `login-any:${loginEmail(req)}` }),
  ];
  const loginLimits = async (req, reply) => {
    for (const check of loginChecks) {
      const r = await check(req);
      if (!r.isAllowed && r.isExceeded) {
        return reply.code(429).header("retry-after", String(r.ttlInSeconds)).send({ error: "rate_limited" });
      }
    }
  };
  const pwOk = (pw) => typeof pw === "string" && pw.length <= MAX_PASSWORD;

  app.post("/auth/signup", authLimit, async (req, reply) => {
    const { email = "", password = "", name = "" } = req.body ?? {};
    const em = String(email).trim().toLowerCase();
    if (!EMAIL_RX.test(em)) return reply.code(400).send({ error: "invalid_email" });
    if (!pwOk(password)) return reply.code(400).send({ error: "password_too_long" });
    if (password.length < 8) return reply.code(400).send({ error: "weak_password" });
    const nm = String(name).trim().slice(0, 40) || em.split("@")[0];
    const hue = Math.floor(Math.random() * 360);
    try {
      // One statement, so a user row never exists without its settings row.
      const { rows } = await q(
        `WITH u AS (INSERT INTO users (email, name, password_hash, avatar_hue) VALUES ($1, $2, $3, $4) RETURNING *),
              s AS (INSERT INTO user_settings (user_id) SELECT id FROM u)
         SELECT * FROM u`,
        [em, nm, await hashPassword(password), hue],
      );
      return { user: publicUser(rows[0]), ...(await issueTokens(rows[0], req.headers["user-agent"])) };
    } catch (e) {
      if (e.code === "23505") return reply.code(409).send({ error: "email_taken" });
      throw e;
    }
  });

  app.post("/auth/login", { preHandler: loginLimits }, async (req, reply) => {
    const { email = "", password = "" } = req.body ?? {};
    if (!pwOk(password)) return reply.code(401).send({ error: "bad_credentials" });
    const { rows } = await q(`SELECT * FROM users WHERE lower(email) = lower($1)`, [String(email).trim()]);
    const u = rows[0];
    // Compare against a dummy hash when the user doesn't exist so timing doesn't leak which emails are registered.
    const ok = await checkPassword(password, u?.password_hash ?? "$2a$11$C6UzMDM.H6dfI/f/IKcEeO7Q9rG2n3Yw2yQq1uQ0eY0uC5mJ8Z7xW");
    if (!u || !ok) return reply.code(401).send({ error: "bad_credentials" });
    return { user: publicUser(u), ...(await issueTokens(u, req.headers["user-agent"])) };
  });

  app.post("/auth/refresh", authLimit, async (req, reply) => {
    const r = await rotateRefresh(String(req.body?.refreshToken ?? ""), req.headers["user-agent"], req.body?.retryId);
    if (!r) return reply.code(401).send({ error: "invalid_refresh" });
    return r;
  });

  app.post("/auth/logout", async (req) => {
    if (req.body?.refreshToken) await revokeRefresh(String(req.body.refreshToken));
    return { ok: true };
  });

  app.post("/auth/logout-all", { preHandler: requireUser }, async (req) => {
    await revokeAll(req.userId);
    return { ok: true };
  });

  // ---------- account ----------
  app.get("/me", { preHandler: requireUser }, async (req, reply) => {
    const { rows } = await q(`SELECT * FROM users WHERE id = $1`, [req.userId]);
    if (!rows[0]) return reply.code(404).send({ error: "not_found" });
    return { user: publicUser(rows[0]) };
  });

  app.patch("/me", { preHandler: requireUser }, async (req, reply) => {
    const { name, avatarHue } = req.body ?? {};
    const { rows } = await q(
      `UPDATE users SET name = COALESCE($2, name), avatar_hue = COALESCE($3, avatar_hue) WHERE id = $1 RETURNING *`,
      [req.userId, typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : null, Number.isInteger(avatarHue) ? ((avatarHue % 360) + 360) % 360 : null],
    );
    if (!rows[0]) return reply.code(404).send({ error: "not_found" }); // account deleted on another device
    return { user: publicUser(rows[0]) };
  });

  app.delete("/me", { preHandler: requireUser }, async (req) => {
    await q(`DELETE FROM users WHERE id = $1`, [req.userId]);
    forgetTokenVersion(req.userId);
    return { ok: true };
  });

  // ---------- sync ----------
  app.get("/sync", { preHandler: requireUser }, async (req) => {
    const [p, w, s, pd, wd] = await Promise.all([
      // The newest titles, up to 500 and the size limit. Apps don't send a missing old one back up
      // (see pushLocalOnly in src/lib/progress.ts).
      q(
        `SELECT media_key, data, updated_at FROM (
           SELECT media_key, data, updated_at,
                  sum(octet_length(data::text)) OVER (ORDER BY updated_at DESC, media_key) AS bytes
           FROM (SELECT media_key, data, updated_at FROM progress WHERE user_id = $1 AND deleted_at IS NULL
                 ORDER BY updated_at DESC, media_key LIMIT 500) newest
         ) sized
         WHERE bytes <= $2 ORDER BY updated_at DESC, media_key`,
        [req.userId, MAX_SYNC_PROGRESS_BYTES],
      ),
      q(`SELECT media_key, media, added_at FROM watchlist WHERE user_id = $1 AND deleted_at IS NULL ORDER BY added_at DESC LIMIT ${MAX_WATCHLIST}`, [req.userId]),
      q(`SELECT data FROM user_settings WHERE user_id = $1`, [req.userId]),
      q(`SELECT media_key, deleted_at FROM progress WHERE user_id = $1 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500`, [req.userId]),
      q(`SELECT media_key, deleted_at FROM watchlist WHERE user_id = $1 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500`, [req.userId]),
    ]);
    const tomb = (rows) => rows.map((r) => ({ key: r.media_key, deletedAt: new Date(r.deleted_at).getTime() }));
    return {
      progress: p.rows.map((r) => ({ ...r.data, updatedAt: new Date(r.updated_at).getTime() })),
      watchlist: w.rows.map((r) => ({ media: r.media, addedAt: new Date(r.added_at).getTime() })),
      settings: s.rows[0]?.data ?? {},
      // Deleted on some device: other devices drop their copy instead of pushing it back.
      progressDeleted: tomb(pd.rows),
      watchlistDeleted: tomb(wd.rows),
    };
  });

  // Each write is a plain function so the single-write routes and the batch route share it.
  const bad = { status: 400, body: { error: "bad_request" } };
  const ok = { status: 200, body: { ok: true } };

  /**
   * Two devices can save the same show at the same moment. Each write merges into the row it read, so
   * it only lands if that row is still the same one; otherwise it starts over from the newer row.
   */
  async function putProgress(userId, key, e) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const done = await tryPutProgress(userId, key, e);
      if (done) return done;
    }
    throw new Error("progress row kept changing"); // the device keeps the write and sends it again
  }

  /** Undefined when another write got in between. */
  async function tryPutProgress(userId, key, e = {}) {
    const num = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e7;
    if (!KEY_RX.test(key) || !isPlainObject(e) || !num(e.position) || !num(e.duration)) return bad;
    const updatedAt = clientTime(e.updatedAt);
    // Every client reads `media.key` off these rows: a row without its title would break their sync.
    if (!updatedAt || !mediaOk(e.media) || !optInt(e.season) || !optInt(e.episode)) return bad;
    if (e.audio !== undefined && e.audio !== null && !AUDIO.has(e.audio)) return bad;

    // Union-merge per-episode timestamps across devices rather than letting one episode overwrite all prior ones.
    const existingRes = await q(`SELECT data, updated_at, deleted_at, xmin::text AS version FROM progress WHERE user_id = $1 AND media_key = $2`, [userId, key]);
    const existing = existingRes.rows[0];
    const existingDeleted = existing?.deleted_at ? new Date(existing.deleted_at) : null;
    const isRevive = Boolean(existingDeleted && existingDeleted < updatedAt);
    const activeExisting = existing && (!existingDeleted || isRevive) ? existing : null;
    const existingUpdatedAt = activeExisting ? new Date(activeExisting.updated_at) : null;

    let incomingEpisodes = sanitizeEpisodes(e.episodes);
    const existingEpisodes = !existingDeleted ? sanitizeEpisodes(activeExisting?.data?.episodes) : undefined;
    if (!incomingEpisodes && existingEpisodes && (e.position > 0 || e.finished === true || e.caughtUp === true) && !e.upNext) {
      const k = e.season == null && e.episode == null ? "main" : `s${e.season ?? 0}:e${e.episode ?? 1}`;
      incomingEpisodes = {
        [k]: {
          ...(e.season != null ? { season: e.season } : {}),
          ...(e.episode != null ? { episode: e.episode } : {}),
          ...(e.audio ? { audio: e.audio } : {}),
          position: e.position,
          duration: e.duration,
          updatedAt: updatedAt.getTime(),
          ...(e.finished === true || e.caughtUp === true ? { completed: true } : {}),
        },
      };
    }
    const mergedEpisodes = mergeEpisodes(existingEpisodes, incomingEpisodes);

    const isCursorNewer = !existingUpdatedAt || existingUpdatedAt < updatedAt || isRevive;
    const cursorSource = isCursorNewer
      ? {
          media: e.media,
          season: e.season ?? undefined,
          episode: e.episode ?? undefined,
          audio: e.audio ?? undefined,
          position: e.position,
          duration: e.duration,
          ...(e.upNext === true ? { upNext: true } : {}),
          ...(e.caughtUp === true ? { caughtUp: true } : {}),
          ...(e.finished === true ? { finished: true } : {}),
        }
      : {
          ...activeExisting.data,
          media: { ...activeExisting.data.media, ...(e.media.nextAiring ? { nextAiring: e.media.nextAiring } : {}) },
        };

    const nextPayload = {
      ...cursorSource,
      ...(mergedEpisodes ? { episodes: mergedEpisodes, schemaVersion: 2 } : e.schemaVersion === 2 ? { schemaVersion: 2 } : {}),
    };
    const finalUpdatedAt = isCursorNewer ? updatedAt : existingUpdatedAt;

    if (!existing) {
      const { rowCount } = await q(
        `INSERT INTO progress (user_id, media_key, data, updated_at, deleted_at) VALUES ($1, $2, $3, $4, NULL)
         ON CONFLICT (user_id, media_key) DO NOTHING`,
        [userId, key, JSON.stringify(nextPayload), finalUpdatedAt],
      );
      if (!rowCount) return undefined;
    } else if (!existingDeleted || isRevive) {
      const { rowCount } = await q(
        `UPDATE progress SET data = $3, updated_at = $4, deleted_at = NULL WHERE user_id = $1 AND media_key = $2 AND xmin::text = $5`,
        [userId, key, JSON.stringify(nextPayload), finalUpdatedAt, existing.version],
      );
      if (!rowCount) return undefined;
    }
    return ok;
  }

  /**
   * How long ago the device removed it, in seconds: a removal made offline arrives late, and must not
   * take something watched since with it. Below a minute it counts as now, as it does for older apps
   * that don't say. Sent as an age, not a time of day, so a wrong clock on that device doesn't matter.
   */
  const removedAgo = (b) => {
    const s = isPlainObject(b) ? Number(b.agoMs) / 1000 : 0;
    return Number.isFinite(s) && s >= 60 ? Math.min(s, 5 * 365 * 86400) : 0;
  };

  async function deleteProgress(userId, key, body) {
    const ago = removedAgo(body);
    // Soft delete: the tombstone tells other devices this was removed (a newer watch revives it).
    await q(
      `UPDATE progress SET deleted_at = now() - make_interval(secs => $3::float8) WHERE user_id = $1 AND media_key = $2 AND deleted_at IS NULL
       AND ($3::float8 = 0 OR updated_at <= now() - make_interval(secs => $3::float8))`,
      [userId, key, ago],
    );
    return ok;
  }

  async function putWatchlist(userId, key, body) {
    if (!KEY_RX.test(key) || !mediaOk(body?.media)) return bad;
    // One statement: the caps are checked and the row written together, so two devices adding at
    // once can't both slip past it; an existing row refreshes its artwork instead of going stale.
    const { rowCount } = await q(
      `INSERT INTO watchlist (user_id, media_key, media)
       SELECT $1, $2, $3::jsonb
       FROM (SELECT count(*) AS titles, coalesce(sum(octet_length(media::text)), 0) AS bytes
             FROM watchlist WHERE user_id = $1 AND media_key <> $2 AND deleted_at IS NULL) others
       WHERE others.titles < $4 AND others.bytes + octet_length($3::jsonb::text) <= $5
       ON CONFLICT (user_id, media_key) DO UPDATE SET
         media = EXCLUDED.media,
         added_at = CASE WHEN watchlist.deleted_at IS NULL THEN watchlist.added_at ELSE now() END,
         deleted_at = NULL`,
      [userId, key, JSON.stringify(body.media), MAX_WATCHLIST, MAX_WATCHLIST_BYTES],
    );
    if (!rowCount) return { status: 413, body: { error: "watchlist_full" } };
    return ok;
  }

  async function deleteWatchlist(userId, key, body) {
    const ago = removedAgo(body);
    await q(
      `UPDATE watchlist SET deleted_at = now() - make_interval(secs => $3::float8) WHERE user_id = $1 AND media_key = $2 AND deleted_at IS NULL
       AND ($3::float8 = 0 OR added_at <= now() - make_interval(secs => $3::float8))`,
      [userId, key, ago],
    );
    return ok;
  }

  async function putSettings(userId, body = {}) {
    if (!isPlainObject(body)) return bad;
    const clean = sanitizeSettings(body);
    if ("subtitlePref" in clean) {
      const sanitized = sanitizeSubtitlePref(clean.subtitlePref);
      if (!sanitized) return bad;
      clean.subtitlePref = sanitized;
    }
    await q(
      `INSERT INTO user_settings (user_id, data, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (user_id) DO UPDATE SET data = user_settings.data || EXCLUDED.data, updated_at = now()`,
      [userId, JSON.stringify(clean)],
    );
    return ok;
  }

  const answer = (reply, r) => reply.code(r.status).send(r.body);
  app.put("/progress/:key", { preHandler: requireUser }, async (req, reply) => answer(reply, await putProgress(req.userId, req.params.key, req.body ?? {})));
  app.delete("/progress/:key", { preHandler: requireUser }, async (req, reply) => answer(reply, await deleteProgress(req.userId, req.params.key, req.body)));
  app.put("/watchlist/:key", { preHandler: requireUser }, async (req, reply) => answer(reply, await putWatchlist(req.userId, req.params.key, req.body)));
  app.delete("/watchlist/:key", { preHandler: requireUser }, async (req, reply) => answer(reply, await deleteWatchlist(req.userId, req.params.key, req.body)));
  app.put("/settings", { preHandler: requireUser }, async (req, reply) => answer(reply, await putSettings(req.userId, req.body ?? {})));

  /**
   * Many queued writes in one request (a device coming back online, the player closing): the same
   * writes as the routes above, applied in order, each answered on its own. A write that fails on
   * the server stops the batch there, so the client keeps it and everything after it, in order.
   */
  const MAX_BATCH = 50;
  function route(path, method) {
    const m = /^\/(progress|watchlist)\/([^/?#]+)$/.exec(path);
    if (m) {
      let key;
      try {
        key = decodeURIComponent(m[2]);
      } catch {
        return null;
      }
      if (m[1] === "progress") return method === "PUT" ? (u, b) => putProgress(u, key, b ?? {}) : method === "DELETE" ? (u, b) => deleteProgress(u, key, b) : null;
      return method === "PUT" ? (u, b) => putWatchlist(u, key, b) : method === "DELETE" ? (u, b) => deleteWatchlist(u, key, b) : null;
    }
    if (path === "/settings" && method === "PUT") return (u, b) => putSettings(u, b ?? {});
    return null;
  }
  app.post("/sync/batch", { preHandler: requireUser, bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const ops = req.body?.ops;
    if (!Array.isArray(ops) || ops.length > MAX_BATCH) return reply.code(400).send({ error: "bad_request" });
    const results = [];
    for (const op of ops) {
      const run = isPlainObject(op) && typeof op.path === "string" && op.path.length <= 300 ? route(op.path, op.method) : null;
      if (!run) {
        results.push({ status: 400 });
        continue;
      }
      try {
        results.push({ status: (await run(req.userId, op.body)).status });
      } catch (err) {
        if (err?.code === "23503") return reply.code(401).send({ error: "unauthorized" });
        req.log.error(err);
        results.push({ status: 500 });
        break; // the rest stay queued on the device, still in order
      }
    }
    return { results };
  });

  // ---------- catalog proxy ----------
  // Lets every signed-in user browse TMDB without their own key, if TMDB_KEY is set on the server.
  app.get("/tmdb/*", { preHandler: requireUser, config: { rateLimit: { max: 120, timeWindow: "1 minute", keyGenerator: (req) => req.userId ?? req.ip } } }, tmdbProxy);

  return app;
}
