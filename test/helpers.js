import { env, exports } from 'cloudflare:workers';
import { hmacHex, nowSec } from '../src/lib/crypto.js';

let ipCounter = 0;
/** Each call gets its own client IP unless one is given, so per-IP limits only bite where a test asks. */
export const api = (path, { method = 'GET', body, token, headers = {}, ip } = {}) =>
  exports.default.fetch(`https://api.test${path}`, {
    method,
    headers: { 'cf-connecting-ip': ip ?? `10.0.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`, ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });

/** Inserts a known OTP for an email (the real code is only ever emailed). */
export async function seedOtp(email, code = '123456', { createdAt = nowSec() } = {}) {
  await env.DB.prepare('UPDATE otp_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL').bind(nowSec(), email).run();
  await env.DB.prepare('INSERT INTO otp_codes (email, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(email, await hmacHex(env.TOKEN_PEPPER, `otp:${email}:${code}`), createdAt + 600, createdAt).run();
  return code;
}

let n = 0;
/** Signs a fresh user up through the real endpoints and returns the session plus the email. */
export async function signUp(email = `user${++n}-${Math.random().toString(36).slice(2, 8)}@example.com`) {
  const code = await seedOtp(email);
  const res = await api('/v1/auth/verify', { method: 'POST', body: { email, code } });
  if (res.status !== 200) throw new Error(`signUp failed: ${res.status} ${await res.text()}`);
  return { email, ...(await res.json()) };
}
