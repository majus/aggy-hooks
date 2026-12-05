import { ApiError, unauthorized } from './lib/errors.js';
import { hmacHex, newId, nowSec } from './lib/crypto.js';
import { verifyAccess } from './lib/session.js';

export const API_KEY_PREFIX = 'ak_live_';
export const apiKeyHash = (env, key) => hmacHex(env.TOKEN_PEPPER, `apikey:${key}`);

/** Request id + structured log line (request id, user id, route, status, latency). */
export async function requestContext(c, next) {
  const requestId = newId('req');
  const start = Date.now();
  c.set('requestId', requestId);
  c.header('X-Request-Id', requestId);
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  try {
    await next();
  } finally {
    console.log(
      JSON.stringify({
        level: 'info',
        request_id: requestId,
        user_id: c.get('user')?.id ?? null,
        probe_request_id: c.get('probeRequestId') ?? undefined,
        route: `${c.req.method} ${c.req.routePath}`,
        status: c.res.status,
        latency_ms: Date.now() - start,
      }),
    );
  }
}

/**
 * Authenticates a Bearer token (access JWT or API key), loads the user row and checks status.
 * @param {{jwtOnly?: boolean}} [opts] key-management and logout routes accept a JWT only
 */
export const authenticate = (opts = {}) =>
  async function auth(c, next) {
    const header = c.req.header('Authorization') ?? '';
    const m = /^Bearer (\S+)$/.exec(header);
    if (!m) throw unauthorized();
    const token = m[1];
    const env = c.env;
    let user = null;

    if (token.startsWith(API_KEY_PREFIX)) {
      if (opts.jwtOnly) throw unauthorized('This route requires an access token, not an API key');
      const hash = await apiKeyHash(env, token);
      user = await env.DB.prepare(
        'SELECT u.* FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?',
      ).bind(hash).first();
      if (user) c.executionCtx.waitUntil(env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?').bind(nowSec(), hash).run());
    } else {
      const payload = await verifyAccess(env, token);
      if (payload) {
        user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first();
        if (user && user.token_version !== payload.tv) user = null;
      }
    }
    if (!user) throw unauthorized();
    if (user.status === 'disabled') throw new ApiError(403, 'account_disabled', 'This account is disabled');
    c.set('user', user);
    await next();
  };

/** Per-user rate limit (60 requests per 60 s) through the Rate Limiting binding. */
export async function userRateLimit(c, next) {
  const limiter = c.env.USER_API;
  if (limiter) {
    const { success } = await limiter.limit({ key: c.get('user').id });
    if (!success) throw new ApiError(429, 'rate_limited', 'Too many requests', { 'Retry-After': '60' });
  }
  await next();
}

export async function ipRateLimit(c, limiterName) {
  const limiter = c.env[limiterName];
  if (!limiter) return;
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const { success } = await limiter.limit({ key: ip });
  if (!success) throw new ApiError(429, 'rate_limited', 'Too many requests', { 'Retry-After': '60' });
}
