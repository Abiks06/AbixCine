import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "./types";

/** Nothing watched, listed or chosen on this PC may be lost, or reach another account, through sync. */

const user = (id: string) => ({ id, email: `${id}@x.y`, name: id, avatarHue: 1, createdAt: "" });
const media = (key: string): Media => ({ key, kind: "movie", title: `Title ${key}`, overview: "", genres: [] });
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const settleAll = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setTimeout(r, 0));
};

interface Write {
  path: string;
  method: string;
  body?: any;
  token?: string;
}
/** Every write the server accepted, whether it came alone or in a batch. */
let writes: Write[] = [];
let refreshes = 0;
let up = true;
let sync: Record<string, unknown> = {};
let onRequest: ((path: string, init: RequestInit) => Response | Promise<Response> | undefined) | undefined;

// Each test loads the modules afresh, which is slow while the whole suite runs beside it.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  writes = [];
  refreshes = 0;
  up = true;
  sync = {};
  onRequest = undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (!up) throw new TypeError("offline");
      const path = decodeURIComponent(new URL(url).pathname);
      const custom = await onRequest?.(path, init);
      if (custom) return custom;
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const token = (init.headers as Record<string, string> | undefined)?.authorization?.replace("Bearer ", "");
      if (path === "/sync") return json(sync);
      if (path === "/auth/login") {
        const id = String(body.email).split("@")[0];
        return json({ user: user(id), accessToken: `${id}-token`, refreshToken: `${id}-refresh` });
      }
      if (path === "/auth/refresh") {
        refreshes++;
        return json({ user: user("a"), accessToken: "a-token-2", refreshToken: "a-refresh-2" });
      }
      if (path.startsWith("/auth") || path === "/health") return json({ ok: true });
      if (path === "/sync/batch") {
        for (const o of body.ops as Write[]) writes.push({ ...o, path: decodeURIComponent(o.path), token });
        return json({ results: body.ops.map(() => ({ status: 200 })) });
      }
      writes.push({ path, method, body, token });
      return json({ ok: true });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const signedInAs = (id: string) =>
  localStorage.setItem("abx.auth.v1", JSON.stringify({ user: user(id), accessToken: `${id}-token`, refreshToken: `${id}-refresh` }));
const guest = () => localStorage.setItem("abx.auth.v1", JSON.stringify({ user: null, guest: true }));
const load = async () => ({
  account: await import("./account"),
  progress: await import("./progress"),
  watchlist: await import("./watchlist"),
  settings: await import("./settings"),
});
const outbox = () => JSON.parse(localStorage.getItem("abx.outbox.v1") || "{}") as Record<string, { body?: any }>;
const uploaded = () => writes.filter((w) => w.method === "PUT" && w.path.startsWith("/progress/")).map((w) => w.path.slice("/progress/".length));

describe("history that only this PC has", () => {
  it("goes up when a guest signs in", async () => {
    guest();
    const { account, progress } = await load();
    progress.saveProgress({ media: media("tmdb:movie:603"), position: 900, duration: 7000 });
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(uploaded()).toEqual(["tmdb:movie:603"]);
    expect(writes[0].body).toMatchObject({ position: 900, media: { key: "tmdb:movie:603" } });
  });

  it("stays deleted when another device removed it since, and comes back when watched after that", async () => {
    guest();
    const { account, progress } = await load();
    progress.saveProgress({ media: media("tmdb:movie:1"), position: 900, duration: 7000 });
    progress.saveProgress({ media: media("tmdb:movie:2"), position: 900, duration: 7000 });
    sync = {
      progressDeleted: [
        { key: "tmdb:movie:1", deletedAt: Date.now() + 1000 },
        { key: "tmdb:movie:2", deletedAt: Date.now() - 60_000 },
      ],
    };
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(uploaded()).toEqual(["tmdb:movie:2"]);
    expect(progress.getProgress("tmdb:movie:1")).toBeUndefined();
  });

  it("goes up when an episode was watched later here than the server knows, though it knows as many", async () => {
    signedInAs("a");
    const show: Media = { ...media("tmdb:tv:5"), kind: "tv" };
    const ep = (episode: number, position: number, updatedAt: number) => ({ season: 1, episode, position, duration: 2400, updatedAt });
    const now = Date.now();
    const entry = (updatedAt: number, one: number, oneAt: number) => ({
      media: show, season: 1, episode: 2, position: 600, duration: 2400, updatedAt, schemaVersion: 2,
      episodes: { "s1:e1": ep(1, one, oneAt), "s1:e2": ep(2, 600, now - 1000) },
    });
    // The other device was used last, but episode 1 went further here.
    localStorage.setItem("abx.progress.v1", JSON.stringify({ [show.key]: entry(now - 5000, 2000, now - 5000) }));
    sync = { progress: [entry(now - 1000, 100, now - 90_000)] };
    const { account } = await load();
    await account.signIn("a@x.y", "password");
    await settleAll();
    const sent = writes.find((w) => w.path === `/progress/${show.key}`);
    expect(sent?.body.episodes["s1:e1"].position).toBe(2000);

    // The same on both sides: nothing to send.
    writes = [];
    sync = { progress: [sent!.body] };
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(uploaded()).toEqual([]);
  });

  it("leaves out files that only exist on this PC, which the server refuses", async () => {
    guest();
    const { account, progress } = await load();
    progress.saveProgress({ media: media("local:movie:home-video"), position: 900, duration: 7000 });
    progress.saveProgress({ media: media("local:movie:holiday"), position: 900, duration: 7000 });
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(uploaded()).toEqual([]);
  });

  it("sends what lies beyond the server's 500 newest once, not at every sync", async () => {
    signedInAs("a");
    const now = Date.now();
    const row = (key: string, updatedAt: number) => ({ media: media(key), position: 900, duration: 7000, updatedAt, episodes: { main: { position: 900, duration: 7000, updatedAt } } });
    localStorage.setItem("abx.progress.v1", JSON.stringify({ "tmdb:movie:9001": row("tmdb:movie:9001", now - 9_000_000) }));
    sync = { progress: Array.from({ length: 500 }, (_, i) => row(`tmdb:movie:${i + 1}`, now - i * 1000)) };
    const { account, progress } = await load();
    await account.bootAccount();
    await settleAll();
    expect(uploaded()).toEqual(["tmdb:movie:9001"]);
    await account.bootAccount();
    await settleAll();
    expect(uploaded()).toEqual(["tmdb:movie:9001"]);
    // Watched since the last sync: the server can't have had it before.
    progress.restoreProgress({ ...row("tmdb:movie:9002", Date.now() + 5), schemaVersion: 2 });
    await settleAll();
    writes = [];
    await account.bootAccount();
    await settleAll();
    expect(uploaded()).toEqual(["tmdb:movie:9002"]);
  });
});

describe("history the server had before", () => {
  it("isn't brought back when another device deleted it so long ago that the server forgot", async () => {
    signedInAs("a");
    const { account, progress } = await load();
    progress.saveProgress({ media: media("tmdb:movie:1"), position: 900, duration: 7000 });
    await settleAll();
    await account.bootAccount(); // the server has it now
    await settleAll();
    await new Promise((r) => setTimeout(r, 5));
    await account.bootAccount();
    await settleAll();
    writes = [];
    await account.bootAccount(); // deleted elsewhere, its record pruned: simply not listed
    await settleAll();
    expect(uploaded()).toEqual([]);
  });

  it("goes up in full when it was watched as a guest between two sign-ins", async () => {
    signedInAs("a");
    const { account, progress } = await load();
    await account.bootAccount();
    await settleAll();
    await account.signOut();
    account.continueAsGuest();
    progress.saveProgress({ media: media("tmdb:movie:7"), position: 900, duration: 7000 });
    // Meanwhile the account's list filled up with newer titles from other devices.
    const later = Date.now() + 60_000;
    sync = { progress: Array.from({ length: 500 }, (_, i) => ({ media: media(`tmdb:movie:${i + 1000}`), position: 1, duration: 7000, updatedAt: later })) };
    writes = [];
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(uploaded()).toEqual(["tmdb:movie:7"]);
  });
});

describe("settings changed while offline", () => {
  it("all go up, not just the last", async () => {
    signedInAs("a");
    const { account, settings } = await load();
    up = false;
    settings.updateSettings({ theme: "crimson" });
    await settleAll();
    settings.updateSettings({ autoplayNext: false });
    settings.updateSettings({ theme: "indigo" });
    await settleAll();
    expect(outbox()["/settings"].body).toEqual({ theme: "indigo", autoplayNext: false });
    up = true;
    sync = { settings: { theme: "noir", autoplayNext: true } };
    await account.flushOutbox();
    expect(writes.map((w) => w.body)).toEqual([{ theme: "indigo", autoplayNext: false }]);
  });

  it("survive a send that fails after a newer change", async () => {
    signedInAs("a");
    const { account, settings } = await load();
    let fail!: () => void;
    let failed = false;
    onRequest = (path) =>
      path === "/settings" && !failed
        ? new Promise<Response>((r) => {
            fail = () => {
              failed = true;
              r(json({ error: "server_error" }, 500));
            };
          })
        : undefined;
    settings.updateSettings({ theme: "crimson" });
    await settleAll();
    settings.updateSettings({ autoplayNext: false });
    await settleAll();
    fail();
    await settleAll();
    await account.flushOutbox();
    expect(writes.at(-1)?.body).toEqual({ theme: "crimson", autoplayNext: false });
  });

  it("aren't put back by the server's older copy while they wait", async () => {
    signedInAs("a");
    sync = { settings: { theme: "noir", autoplayNext: false } };
    onRequest = (path) => (path === "/settings" ? json({ error: "server_error" }, 500) : undefined);
    const { account, settings } = await load();
    settings.updateSettings({ theme: "crimson" });
    await account.bootAccount();
    await settleAll();
    expect(settings.getSettings().theme).toBe("crimson");
    expect(settings.getSettings().autoplayNext).toBe(false);
  });
});

describe("a removal the server hasn't got yet", () => {
  it("isn't undone by what the server still lists", async () => {
    guest();
    const { account, progress, watchlist } = await load();
    await account.signIn("a@x.y", "password");
    await settleAll();
    const film = media("tmdb:movie:1");
    progress.saveProgress({ media: film, position: 900, duration: 7000 });
    watchlist.toggleList(film, true);
    await settleAll();
    sync = { progress: [progress.getProgress(film.key)], watchlist: [{ media: film, addedAt: Date.now() }] };
    onRequest = (path) => (/^\/(sync\/batch|progress|watchlist)/.test(path) ? json({ error: "server_error" }, 500) : undefined);
    progress.removeProgress(film.key);
    watchlist.toggleList(film, true);
    await account.bootAccount();
    await settleAll();
    expect(progress.getProgress(film.key)).toBeUndefined();
    expect(watchlist.inList(film.key)).toBe(false);
  });
});

describe("parts of a show that became one entry", () => {
  it("are taken off the server too, after the whole is up", async () => {
    guest();
    const { account, progress } = await load();
    await account.signIn("a@x.y", "password");
    await settleAll();
    const part = { ...media("anilist:2"), kind: "anime" as const };
    progress.saveProgress({ media: part, episode: 3, position: 900, duration: 1440 });
    await settleAll();
    writes = [];
    progress.saveProgress({ media: { ...part, key: "anilist:1" }, season: 1, episode: 14, position: 60, duration: 1440 }, undefined, { aliasKeys: ["anilist:2"] });
    await settleAll();
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["PUT /progress/anilist:1", "DELETE /progress/anilist:2"]);
  });
});

describe("signing out", () => {
  it("sends the last position first", async () => {
    signedInAs("a");
    const { account, progress } = await load();
    progress.saveProgress({ media: media("tmdb:movie:1"), position: 100, duration: 7000 });
    await settleAll();
    progress.saveProgress({ media: media("tmdb:movie:1"), position: 105, duration: 7000 });
    expect(await account.signOut()).toBe(true);
    expect(writes.at(-1)?.body.position).toBe(105);
    expect(account.getAuth().user).toBeNull();
    expect(progress.getAllProgress()).toEqual([]);
  });

  it("keeps everything when changes can't be sent, until told to drop them", async () => {
    signedInAs("a");
    const { account, watchlist } = await load();
    up = false;
    watchlist.toggleList(media("tmdb:movie:605"));
    await settleAll();
    expect(await account.signOut()).toBe(false);
    expect(account.getAuth().user?.id).toBe("a");
    expect(watchlist.inList("tmdb:movie:605")).toBe(true);
    expect(account.unsentCount()).toBe(1);
    expect(await account.signOut({ discard: true })).toBe(true);
    expect(account.getAuth().user).toBeNull();
    expect(watchlist.inList("tmdb:movie:605")).toBe(false);
    expect(outbox()).toEqual({});
  });
});

describe("a sign-in that expired", () => {
  const expire = () => {
    onRequest = (path) => (path === "/health" || path === "/auth/login" ? undefined : json({ error: "unauthorized" }, 401));
  };

  it("keeps unsent changes for when the same account signs in again", async () => {
    signedInAs("a");
    const { account, watchlist } = await load();
    expire();
    watchlist.toggleList(media("tmdb:movie:1"));
    watchlist.toggleList(media("tmdb:movie:2"));
    await settleAll();
    expect(account.getAuth().user).toBeNull();
    expect(Object.keys(outbox())).toHaveLength(2);
    onRequest = undefined;
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(new Set(writes.map((w) => w.path))).toEqual(new Set(["/watchlist/tmdb:movie:1", "/watchlist/tmdb:movie:2"]));
  });

  it("still queues what is removed after it, so the title doesn't come back", async () => {
    signedInAs("a");
    const { account, progress } = await load();
    progress.saveProgress({ media: media("tmdb:movie:1"), position: 900, duration: 7000 });
    await settleAll();
    expire();
    await account.bootAccount();
    await settleAll();
    expect(account.getAuth().user).toBeNull();
    account.continueAsGuest();
    progress.removeProgress("tmdb:movie:1");
    await settleAll();
    onRequest = undefined;
    writes = [];
    await account.signIn("a@x.y", "password");
    await settleAll();
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["DELETE /progress/tmdb:movie:1"]);
  });

  it("keeps everything when the same person has to sign up again", async () => {
    signedInAs("a");
    const { account, progress, watchlist } = await load();
    expire();
    watchlist.toggleList(media("tmdb:movie:1"));
    progress.saveProgress({ media: media("tmdb:movie:2"), position: 900, duration: 7000 });
    await settleAll();
    expect(account.getAuth().user).toBeNull();
    // The server lost its data: the same address gets a new id.
    onRequest = (path) => (path === "/auth/signup" ? json({ user: { ...user("a2"), email: "A@x.y" }, accessToken: "a2-token", refreshToken: "a2-refresh" }) : undefined);
    await account.signUp("a", "a@x.y", "password");
    await settleAll();
    expect(new Set(writes.map((w) => w.path))).toEqual(new Set(["/watchlist/tmdb:movie:1", "/progress/tmdb:movie:2"]));
    expect(progress.getAllProgress()).toHaveLength(1);
  });

  it("never hands them to a different account", async () => {
    signedInAs("a");
    const { account, progress, watchlist } = await load();
    expire();
    watchlist.toggleList(media("tmdb:movie:1"));
    progress.saveProgress({ media: media("tmdb:movie:2"), position: 900, duration: 7000 });
    await settleAll();
    expect(account.getAuth().user).toBeNull();
    onRequest = undefined;
    await account.signIn("b@x.y", "password");
    await settleAll();
    expect(writes).toEqual([]);
    expect(progress.getAllProgress()).toEqual([]);
    expect(watchlist.inList("tmdb:movie:1")).toBe(false);
  });
});

describe("an account change while something is on its way", () => {
  it("throws away the first account's sync answer", async () => {
    signedInAs("a");
    const { account, progress, settings } = await load();
    const theirs = settings.getSettings().theme;
    let answer!: (r: Response) => void;
    onRequest = (path) => (path === "/sync" ? new Promise<Response>((r) => (answer = r)) : undefined);
    void account.bootAccount();
    await settleAll();
    const late = answer;
    onRequest = undefined;
    await account.signOut({ discard: true });
    await account.signIn("b@x.y", "password");
    await settleAll();
    late(json({ progress: [{ media: media("tmdb:movie:1"), position: 900, duration: 7000, updatedAt: Date.now() }], settings: { theme: theirs === "crimson" ? "noir" : "crimson" } }));
    await settleAll();
    expect(progress.getAllProgress()).toEqual([]);
    expect(settings.getSettings().theme).toBe(theirs);
    expect(uploaded()).toEqual([]);
  });

  it("doesn't sign out whoever signed in while the first account's changes were being sent", async () => {
    signedInAs("a");
    const { account, watchlist } = await load();
    let answer!: (r: Response) => void;
    onRequest = (path) => (path.startsWith("/watchlist") ? new Promise<Response>((r) => (answer = r)) : undefined);
    watchlist.toggleList(media("tmdb:movie:1"));
    await settleAll();
    const leaving = account.signOut();
    otherWindow({ user: user("b"), accessToken: "b-token", refreshToken: "b-refresh", owner: "b" });
    answer(json({ ok: true }));
    expect(await leaving).toBe(true);
    expect(account.getAuth()).toMatchObject({ user: { id: "b" }, refreshToken: "b-refresh" });
  });
});

/** Another window saved this sign-in state. */
const otherWindow = (v: unknown) => {
  localStorage.setItem("abx.auth.v1", JSON.stringify(v));
  window.dispatchEvent(Object.assign(new Event("storage"), { key: "abx.auth.v1" }));
};

describe("another window", () => {
  it("switching accounts doesn't send the first one's queue as the second", async () => {
    signedInAs("a");
    const { account, watchlist } = await load();
    up = false;
    watchlist.toggleList(media("tmdb:movie:1"));
    await settleAll();
    up = true;
    otherWindow({ user: user("b"), accessToken: "b-token", refreshToken: "b-refresh", owner: "b" });
    await account.flushOutbox();
    expect(writes).toEqual([]);
    expect(account.unsentCount()).toBe(0);
  });

  it("whose sign-in expired doesn't wipe this one's history, but another account's does", async () => {
    signedInAs("a");
    const { account, progress } = await load();
    progress.saveProgress({ media: media("tmdb:movie:1"), position: 900, duration: 7000 });
    await settleAll();
    otherWindow({ user: null, accessToken: null, refreshToken: null, owner: "a" });
    expect(account.getAuth().user).toBeNull();
    expect(progress.getAllProgress()).toHaveLength(1);
    otherWindow({ user: user("b"), accessToken: "b-token", refreshToken: "b-refresh", owner: "b" });
    expect(account.getAuth().user?.id).toBe("b");
    expect(progress.getAllProgress()).toEqual([]);
  });
});

describe("renewing the sign-in", () => {
  it("keeps the token another window got first, and ends neither", async () => {
    signedInAs("a");
    const { account } = await load();
    let answer!: (r: Response) => void;
    let loggedOut = 0;
    onRequest = (path, init) => {
      if (path === "/me") return (init.headers as Record<string, string>).authorization === "Bearer a-token-3" ? json({ user: user("a") }) : json({ error: "token_expired" }, 401);
      if (path === "/auth/refresh") return new Promise<Response>((r) => (answer = r));
      if (path === "/auth/logout") loggedOut++;
      return undefined;
    };
    const asked = account.api("/me");
    await settleAll();
    otherWindow({ user: user("a"), accessToken: "a-token-3", refreshToken: "a-refresh-3", owner: "a" });
    answer(json({ user: user("a"), accessToken: "a-token-2", refreshToken: "a-refresh-2" }));
    await expect(asked).resolves.toMatchObject({ user: { id: "a" } });
    expect(account.getAuth().refreshToken).toBe("a-refresh-3");
    expect(loggedOut).toBe(0);
  });

  it("doesn't sign back in when the viewer signed out meanwhile", async () => {
    signedInAs("a");
    const { account } = await load();
    let answer!: (r: Response) => void;
    const loggedOut: string[] = [];
    onRequest = (path, init) => {
      if (path === "/me") return json({ error: "token_expired" }, 401);
      if (path === "/auth/refresh") return new Promise<Response>((r) => (answer = r));
      if (path === "/auth/logout") loggedOut.push(JSON.parse(String(init.body)).refreshToken);
      return undefined;
    };
    const asked = account.api("/me").catch(() => "refused");
    await settleAll();
    await account.signOut({ discard: true });
    answer(json({ user: user("a"), accessToken: "a-token-2", refreshToken: "a-refresh-2" }));
    expect(await asked).toBe("refused");
    expect(account.getAuth().user).toBeNull();
    expect(loggedOut).toContain("a-refresh-2");
  });

  it("asks again at once when the answer is lost", async () => {
    signedInAs("a");
    const { account } = await load();
    let lost = 0;
    const ids: string[] = [];
    onRequest = (path, init) => {
      if (path === "/auth/refresh") ids.push(JSON.parse(String(init.body)).retryId);
      if (path === "/me") return (init.headers as Record<string, string>).authorization === "Bearer a-token-2" ? json({ user: user("a") }) : json({ error: "token_expired" }, 401);
      if (path === "/auth/refresh" && !lost++) throw new TypeError("connection reset");
      return undefined;
    };
    await expect(account.api("/me")).resolves.toMatchObject({ user: { id: "a" } });
    expect(refreshes).toBe(1);
    // The same id both times: that is how the server knows it is the same device asking.
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(account.getAuth().refreshToken).toBe("a-refresh-2");
  });
});
