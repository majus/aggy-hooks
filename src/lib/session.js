import { sign, verify } from 'hono/jwt';
import { hmacHex, nowSec, randomToken } from './crypto.js';

export const ACCESS_TTL_S = 15 * 60;
export const REFRESH_TTL_S = 30 * 24 * 3600;

export const refreshHash = (env, token) => hmacHex(env.TOKEN_PEPPER, `refresh:${token}`);

/** Access JWT: HS256, 15 minutes, carries the user's token_version as `tv`. */
export async function signAccess(env, user) {
  const iat = nowSec();
  return sign({ sub: user.id, tv: user.token_version, iat, exp: iat + ACCESS_TTL_S }, env.JWT_SIGNING_KEY, 'HS256');
}

/** @returns the payload, or null when the token is malformed, expired or badly signed. */
export async function verifyAccess(env, token) {
  try {
    const p = await verify(token, env.JWT_SIGNING_KEY, 'HS256');
    return typeof p.sub === 'string' && Number.isInteger(p.tv) ? p : null;
  } catch {
    return null;
  }
}

/** Creates and stores a refresh token. Returns the opaque token (shown once). */
export async function createRefreshToken(env, userId, familyId) {
  const token = randomToken();
  await env.DB.prepare(
    'INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(userId, familyId, await refreshHash(env, token), nowSec() + REFRESH_TTL_S, nowSec())
    .run();
  return token;
}

export async function issueSession(env, user, familyId) {
  const [access_token, refresh_token] = await Promise.all([signAccess(env, user), createRefreshToken(env, user.id, familyId)]);
  return { access_token, refresh_token, token_type: 'Bearer', expires_in: ACCESS_TTL_S };
}
