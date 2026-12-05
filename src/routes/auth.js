import { Hono } from 'hono';
import { ApiError, badRequest, unauthorized } from '../lib/errors.js';
import { hmacHex, newId, nowSec, randomOtp, safeEqual } from '../lib/crypto.js';
import { parseEmail, readJson } from '../lib/validate.js';
import { sendOtpEmail } from '../lib/email.js';
import { issueSession, refreshHash } from '../lib/session.js';
import { authenticate, ipRateLimit } from '../middleware.js';
import { loadConfig } from '../config.js';

export const OTP_TTL_S = 600;
export const OTP_MAX_ATTEMPTS = 5;
export const otpHash = (env, email, code) => hmacHex(env.TOKEN_PEPPER, `otp:${email}:${code}`);

const auth = new Hono();

auth.post('/otp', async (c) => {
  await ipRateLimit(c, 'OTP_IP');
  const env = c.env;
  const email = parseEmail((await readJson(c)).email);
  const now = nowSec();

  // Per-email limits come from D1 (the Rate Limiting binding has no hour-long windows).
  const recent = await env.DB.prepare(
    'SELECT created_at FROM otp_codes WHERE email = ? AND created_at > ? ORDER BY created_at DESC',
  ).bind(email, now - 3600).all();
  const rows = recent.results;
  if (rows[0] && now - rows[0].created_at < 60) {
    throw new ApiError(429, 'rate_limited', 'Wait before requesting another code', { 'Retry-After': String(60 - (now - rows[0].created_at)) });
  }
  if (rows.length >= 10) {
    const retry = Math.max(1, rows[rows.length - 1].created_at + 3600 - now);
    throw new ApiError(429, 'rate_limited', 'Too many codes requested', { 'Retry-After': String(retry) });
  }

  const code = randomOtp();
  // A new code invalidates every earlier unconsumed one for this email.
  await env.DB.batch([
    env.DB.prepare('UPDATE otp_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL').bind(now, email),
    env.DB.prepare('INSERT INTO otp_codes (email, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)').bind(
      email, await otpHash(env, email, code), now + OTP_TTL_S, now,
    ),
  ]);
  await sendOtpEmail(env, loadConfig(env), email, code);
  // Same response whether or not the account exists.
  return c.json({ ok: true, message: 'If the address is valid, a code has been sent.' });
});

auth.post('/verify', async (c) => {
  await ipRateLimit(c, 'VERIFY_IP');
  const env = c.env;
  const cfg = loadConfig(env);
  const body = await readJson(c);
  const email = parseEmail(body.email);
  if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) throw badRequest('code must be 6 digits');
  const now = nowSec();
  const invalid = () => new ApiError(401, 'invalid_code', 'Code is invalid or expired');

  const row = await env.DB.prepare(
    'SELECT id, code_hash FROM otp_codes WHERE email = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1',
  ).bind(email, now).first();
  if (!row) throw invalid();

  // Count the attempt first, atomically, so parallel guesses cannot exceed the limit.
  const attempt = await env.DB.prepare(
    'UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND consumed_at IS NULL',
  ).bind(row.id, OTP_MAX_ATTEMPTS).run();
  if (attempt.meta.changes !== 1) throw invalid();
  if (!safeEqual(row.code_hash, await otpHash(env, email, body.code))) throw invalid();

  // Single use: only one concurrent request can flip consumed_at.
  const used = await env.DB.prepare('UPDATE otp_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').bind(now, row.id).run();
  if (used.meta.changes !== 1) throw invalid();

  let user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (!user) {
    const id = newId('u');
    // INSERT OR IGNORE: a parallel first sign-in for the same email creates the account once.
    const res = await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO users (id, email, credits, created_at) VALUES (?, ?, ?, ?)').bind(id, email, cfg.freeCredits, now),
      env.DB.prepare(
        `INSERT INTO ledger (user_id, kind, credits, balance_after, detail, created_at)
         SELECT ?, 'grant', ?, ?, 'sign-up grant', ? WHERE changes() > 0`,
      ).bind(id, cfg.freeCredits, cfg.freeCredits, now),
    ]);
    void res;
    user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  }
  if (user.status === 'disabled') throw new ApiError(403, 'account_disabled', 'This account is disabled');

  return c.json(await issueSession(env, user, newId('fam')));
});

auth.post('/refresh', async (c) => {
  const env = c.env;
  const body = await readJson(c);
  if (typeof body.refresh_token !== 'string' || body.refresh_token.length < 20 || body.refresh_token.length > 200) throw unauthorized('Invalid refresh token');
  const hash = await refreshHash(env, body.refresh_token);
  const now = nowSec();
  const tok = await env.DB.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').bind(hash).first();
  if (!tok) throw unauthorized('Invalid refresh token');

  const revokeFamily = () =>
    env.DB.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').bind(now, tok.family_id).run();

  if (tok.revoked_at) throw unauthorized('Refresh token revoked');
  if (tok.expires_at <= now) throw unauthorized('Refresh token expired');
  // Rotate: only one request can win the UPDATE. A second use of the same token is a replay.
  const rotated = await env.DB.prepare(
    'UPDATE refresh_tokens SET rotated_at = ? WHERE id = ? AND rotated_at IS NULL AND revoked_at IS NULL',
  ).bind(now, tok.id).run();
  if (rotated.meta.changes !== 1) {
    await revokeFamily();
    throw unauthorized('Refresh token reuse detected; the session was revoked');
  }
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(tok.user_id).first();
  if (!user) throw unauthorized();
  if (user.status === 'disabled') throw new ApiError(403, 'account_disabled', 'This account is disabled');
  return c.json(await issueSession(env, user, tok.family_id));
});

auth.post('/logout', authenticate({ jwtOnly: true }), async (c) => {
  const body = await readJson(c);
  if (typeof body.refresh_token !== 'string') throw badRequest('refresh_token is required');
  const user = c.get('user');
  const tok = await c.env.DB.prepare('SELECT family_id FROM refresh_tokens WHERE token_hash = ? AND user_id = ?')
    .bind(await refreshHash(c.env, body.refresh_token), user.id).first();
  if (tok) {
    await c.env.DB.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').bind(nowSec(), tok.family_id).run();
  }
  return c.json({ ok: true });
});

auth.post('/logout-all', authenticate({ jwtOnly: true }), async (c) => {
  const user = c.get('user');
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(nowSec(), user.id),
    c.env.DB.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').bind(user.id),
  ]);
  return c.json({ ok: true });
});

export default auth;
