import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { q, tx } from "./db.js";

const PROD = process.env.NODE_ENV === "production";
const DEV = !process.env.DATABASE_URL && !PROD;
if (PROD && !process.env.DATABASE_URL) throw new Error("DATABASE_URL is required in production");
// Local dev gets a fixed throwaway secret; anything deployed must set its own.
const SECRET = process.env.JWT_SECRET ?? (DEV ? "abixcine-local-dev-secret-not-for-production" : undefined);
if (!SECRET || SECRET.length < 32) throw new Error("JWT_SECRET must be set (32+ characters)");
if (PROD && /change-me|not-for-production/.test(SECRET)) throw new Error("JWT_SECRET is a placeholder; generate a real one");

const ACCESS_TTL = "15m";
const REFRESH_DAYS = 60;
/** A rotated token presented again within this window is a lost response / retry, not theft. */
const REUSE_GRACE_MS = 30_000;
/** bcrypt only reads 72 bytes; longer inputs just burn CPU. */
export const MAX_PASSWORD = 128;

export const hashPassword = (pw) => bcrypt.hash(pw, 11);
export const checkPassword = (pw, hash) => bcrypt.compare(pw, hash);

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

export function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, avatarHue: u.avatar_hue, createdAt: u.created_at };
}

const accessFor = (user) => jwt.sign({ sub: user.id, ver: user.token_version ?? 0 }, SECRET, { expiresIn: ACCESS_TTL, algorithm: "HS256" });
const newRefreshToken = () => crypto.randomBytes(32).toString("base64url");
const EXPIRES_IN = 900;

/**
 * Short-lived JWT for API calls plus a long-lived opaque refresh token (stored hashed, rotated on use).
 * Each sign-in starts a token family; rotations stay in it so theft detection only kills that device's chain.
 */
export async function issueTokens(user, device, familyId = crypto.randomUUID()) {
  const refreshToken = newRefreshToken();
  await q(
    `INSERT INTO refresh_tokens (user_id, token_hash, device, family_id, expires_at)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' days')::interval)`,
    [user.id, sha256(refreshToken), device?.slice(0, 120) ?? null, familyId, String(REFRESH_DAYS)],
  );
  return { accessToken: accessFor(user), refreshToken, expiresIn: EXPIRES_IN };
}

/**
 * Renewing and signing out take turns within a token's family. Side by side, a renewal could slip a
 * new token in just after sign-out looked for live ones. Null when the token is unknown.
 */
const withFamily = (token, fn) =>
  tx(async (run) => {
    const hash = sha256(token);
    const { rows } = await run(`SELECT pg_advisory_xact_lock(hashtextextended(COALESCE(family_id, id)::text, 0)) FROM refresh_tokens WHERE token_hash = $1`, [hash]);
    return rows.length ? fn(run, hash) : null;
  });

/** End a token's whole family: the token itself and whatever took over from it. */
const revokeFamily = (run, hash) =>
  run(
    `UPDATE refresh_tokens SET revoked_at = now()
      WHERE revoked_at IS NULL AND (token_hash = $1 OR family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1))`,
    [hash],
  );

/** The random id a device sends along when it renews; hashed, like the tokens. */
const retryHash = (id) => (typeof id === "string" && id.length >= 16 && id.length <= 100 ? sha256(id) : null);

/**
 * The refresh answer never reached the device, and it asks again with the token it still has.
 * Honoured within the grace window, for whoever knows the id the first request came with (a stolen
 * spent token isn't enough), as long as the token it should have received was never used. That one
 * is taken back in the same statement, so a family only ever has one live token.
 */
async function reissue(run, hash, device, retry) {
  const id = crypto.randomUUID();
  const token = newRefreshToken();
  const { rows } = await run(
    `WITH spent AS (
       SELECT id, replaced_by FROM refresh_tokens
        WHERE token_hash = $1 AND retry_hash = $7 AND replaced_by IS NOT NULL AND replaced_at > now() - ($6 || ' milliseconds')::interval
     ), lost AS (
       UPDATE refresh_tokens t SET revoked_at = now(), replaced_at = now() FROM spent
        WHERE t.id = spent.replaced_by AND t.revoked_at IS NULL
        RETURNING t.user_id, t.family_id
     ), relinked AS (
       UPDATE refresh_tokens t SET replaced_by = $2 FROM spent WHERE t.id = spent.id AND EXISTS (SELECT 1 FROM lost)
     ), fresh AS (
       INSERT INTO refresh_tokens (id, user_id, token_hash, device, family_id, expires_at)
       SELECT $2::uuid, user_id, $3::text, $4::text, family_id, now() + ($5 || ' days')::interval FROM lost
     )
     SELECT u.* FROM lost JOIN users u ON u.id = lost.user_id`,
    [hash, id, sha256(token), device?.slice(0, 120) ?? null, String(REFRESH_DAYS), String(REUSE_GRACE_MS), retry],
  );
  return rows[0] ? { user: publicUser(rows[0]), accessToken: accessFor(rows[0]), refreshToken: token, expiresIn: EXPIRES_IN } : null;
}

/**
 * Exchange a refresh token for a new pair. The revoke is a single conditional UPDATE, so two
 * concurrent refreshes with the same token can't both win. Presenting an already-rotated token
 * after the grace window revokes that token's family (theft signal). `retryId` lets the same
 * device ask again if the answer gets lost; older app versions don't send one and get a 401.
 */
export const rotateRefresh = (token, device, retryId) => withFamily(token, (run, h) => rotate(run, h, device, retryHash(retryId)));

async function rotate(run, h, device, retry) {
  const id = crypto.randomUUID();
  const fresh = newRefreshToken();
  // Revoke, store the new token and read the account in one statement: the revoke stays a single
  // conditional UPDATE, and a spent token always says which one replaced it (see reissue).
  // Tokens from before families start one here, under their own id.
  const { rows } = await run(
    `WITH revoked AS (
       UPDATE refresh_tokens SET revoked_at = now(), replaced_at = now(), replaced_by = $2, retry_hash = $6, family_id = COALESCE(family_id, id)
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
        RETURNING user_id, family_id
     ), fresh AS (
       INSERT INTO refresh_tokens (id, user_id, token_hash, device, family_id, expires_at)
       SELECT $2::uuid, user_id, $3::text, $4::text, family_id, now() + ($5 || ' days')::interval FROM revoked
     )
     SELECT u.* FROM revoked r JOIN users u ON u.id = r.user_id`,
    [h, id, sha256(fresh), device?.slice(0, 120) ?? null, String(REFRESH_DAYS), retry],
  );
  if (!rows[0]) {
    const again = await reissue(run, h, device, retry);
    if (again) return again;
    const { rows: old } = await run(`SELECT replaced_at FROM refresh_tokens WHERE token_hash = $1`, [h]);
    const o = old[0];
    if (o?.replaced_at && Date.now() - new Date(o.replaced_at).getTime() > REUSE_GRACE_MS) {
      await revokeFamily(run, h);
    }
    return null;
  }
  return { user: publicUser(rows[0]), accessToken: accessFor(rows[0]), refreshToken: fresh, expiresIn: EXPIRES_IN };
}

/** Sign out: the device may still hold a spent token whose replacement never reached it, so all of its family goes. */
export const revokeRefresh = (token) => withFamily(token, revokeFamily);

/**
 * token_version per user, cached briefly so every API request isn't a second query. Changes made
 * here (sign-out-everywhere, account deletion) drop the entry at once; another server instance
 * sees them within VERSION_TTL_MS.
 */
const VERSION_TTL_MS = 15_000;
const versionCache = new Map();

export function forgetTokenVersion(userId) {
  versionCache.delete(userId);
}

async function tokenVersion(userId) {
  const hit = versionCache.get(userId);
  if (hit && Date.now() - hit.at < VERSION_TTL_MS) return hit.version;
  const { rows } = await q(`SELECT token_version FROM users WHERE id = $1`, [userId]);
  const version = rows[0] ? rows[0].token_version : null;
  if (versionCache.size > 5000) versionCache.clear();
  versionCache.set(userId, { version, at: Date.now() });
  return version;
}

/** Sign out everywhere: bump the token version (kills access tokens) and revoke every refresh token. */
export async function revokeAll(userId) {
  await q(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [userId]);
  forgetTokenVersion(userId);
  await q(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
}

/**
 * Fastify preHandler: requires a valid Bearer access token, sets req.userId.
 * One indexed lookup confirms the account still exists and the token wasn't revoked by sign-out-everywhere.
 */
export async function requireUser(req, reply) {
  const h = req.headers.authorization ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return reply.code(401).send({ error: "unauthorized" });
  let payload;
  try {
    payload = jwt.verify(token, SECRET, { algorithms: ["HS256"] });
  } catch {
    return reply.code(401).send({ error: "token_expired" });
  }
  const version = await tokenVersion(payload.sub);
  if (version == null || version !== (payload.ver ?? 0)) return reply.code(401).send({ error: "unauthorized" });
  req.userId = payload.sub;
}

/** Housekeeping: expired and long-revoked refresh tokens are dead weight. */
export const pruneTokens = () =>
  Promise.all([
    q(`DELETE FROM refresh_tokens WHERE expires_at < now() OR revoked_at < now() - interval '7 days'`),
    // Tombstones only need to outlive the longest a device plausibly stays offline.
    q(`DELETE FROM progress WHERE deleted_at < now() - interval '90 days'`),
    q(`DELETE FROM watchlist WHERE deleted_at < now() - interval '90 days'`),
  ]);
