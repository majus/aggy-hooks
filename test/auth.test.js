import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { api, seedOtp, signUp } from './helpers.js';
import { nowSec } from '../src/lib/crypto.js';

describe('OTP sign-up and sign-in', () => {
  it('creates the account on first verify, grants free credits and ledger row', async () => {
    const s = await signUp();
    expect(s.token_type).toBe('Bearer');
    const me = await (await api('/v1/me', { token: s.access_token })).json();
    expect(me.credits).toBe(20);
    expect(me.email).toBe(s.email);
    const ledger = await (await api('/v1/me/ledger', { token: s.access_token })).json();
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ kind: 'grant', credits: 20, balance_after: 20 });
  });

  it('does not grant credits twice on sign-in', async () => {
    const s = await signUp();
    await seedOtp(s.email, '654321');
    const r = await api('/v1/auth/verify', { method: 'POST', body: { email: s.email, code: '654321' } });
    expect(r.status).toBe(200);
    const me = await (await api('/v1/me', { token: (await r.json()).access_token })).json();
    expect(me.credits).toBe(20);
  });

  it('answers /otp identically for known and unknown emails and stores only a hash', async () => {
    const known = await signUp();
    await env.DB.prepare('UPDATE otp_codes SET created_at = created_at - 120 WHERE email = ?').bind(known.email).run();
    const a = await api('/v1/auth/otp', { method: 'POST', body: { email: known.email } });
    const b = await api('/v1/auth/otp', { method: 'POST', body: { email: `nobody-${Date.now()}@example.com` } });
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual(await b.json());
    const row = await env.DB.prepare('SELECT code_hash FROM otp_codes WHERE email = ? ORDER BY id DESC').bind(known.email).first();
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('limits to one code per 60 s per email, with Retry-After', async () => {
    const email = `rl-${Date.now()}@example.com`;
    expect((await api('/v1/auth/otp', { method: 'POST', body: { email } })).status).toBe(200);
    const second = await api('/v1/auth/otp', { method: 'POST', body: { email } });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await second.json()).error.code).toBe('rate_limited');
  });

  it('limits to 10 codes per rolling hour per email', async () => {
    const email = `hour-${Date.now()}@example.com`;
    for (let i = 0; i < 10; i++) await seedOtp(email, '111111', { createdAt: nowSec() - 3000 + i });
    const r = await api('/v1/auth/otp', { method: 'POST', body: { email } });
    expect(r.status).toBe(429);
  });

  it('invalidates an older code when a new one is issued', async () => {
    const email = `inv-${Date.now()}@example.com`;
    await seedOtp(email, '111111');
    await seedOtp(email, '222222');
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email, code: '111111' } })).status).toBe(401);
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email, code: '222222' } })).status).toBe(200);
  });

  it('codes are single use, expire, and lock after 5 wrong attempts', async () => {
    const email = `lock-${Date.now()}@example.com`;
    await seedOtp(email, '123456');
    for (let i = 0; i < 5; i++) {
      expect((await api('/v1/auth/verify', { method: 'POST', body: { email, code: '000000' } })).status).toBe(401);
    }
    // even the right code is refused after 5 attempts
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email, code: '123456' } })).status).toBe(401);

    const e2 = `once-${Date.now()}@example.com`;
    await seedOtp(e2, '123456');
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email: e2, code: '123456' } })).status).toBe(200);
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email: e2, code: '123456' } })).status).toBe(401);

    const e3 = `exp-${Date.now()}@example.com`;
    await seedOtp(e3, '123456', { createdAt: nowSec() - 700 });
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email: e3, code: '123456' } })).status).toBe(401);
  });

  it('normalises emails and rejects malformed input', async () => {
    const base = `mixed-${Date.now()}@example.com`;
    await seedOtp(base, '123456');
    const r = await api('/v1/auth/verify', { method: 'POST', body: { email: `  ${base.toUpperCase()} `, code: '123456' } });
    expect(r.status).toBe(200);
    const me = await (await api('/v1/me', { token: (await r.json()).access_token })).json();
    expect(me.email).toBe(base);
    expect((await api('/v1/auth/otp', { method: 'POST', body: { email: 'nope' } })).status).toBe(400);
    expect((await api('/v1/auth/verify', { method: 'POST', body: { email: 'a@b.co', code: '12' } })).status).toBe(400);
  });
});

describe('per-IP limits', () => {
  it('limits /otp to 5 per 60 s and /verify to 10 per 60 s per IP', async () => {
    const ip = '198.51.100.7';
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await api('/v1/auth/otp', { method: 'POST', ip, body: { email: `ip${i}-${Date.now()}@example.com` } })).status);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes[5]).toBe(429);

    const v = [];
    for (let i = 0; i < 11; i++) v.push((await api('/v1/auth/verify', { method: 'POST', ip: '198.51.100.8', body: { email: 'a@b.co', code: '000000' } })).status);
    expect(v.slice(0, 10).every((x) => x === 401)).toBe(true);
    expect(v[10]).toBe(429);
  });
});

describe('sessions', () => {
  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const s = await signUp();
    const r1 = await api('/v1/auth/refresh', { method: 'POST', body: { refresh_token: s.refresh_token } });
    expect(r1.status).toBe(200);
    const s2 = await r1.json();
    expect(s2.refresh_token).not.toBe(s.refresh_token);
    // replay of the rotated token revokes the family, including the new token
    expect((await api('/v1/auth/refresh', { method: 'POST', body: { refresh_token: s.refresh_token } })).status).toBe(401);
    expect((await api('/v1/auth/refresh', { method: 'POST', body: { refresh_token: s2.refresh_token } })).status).toBe(401);
  });

  it('logout revokes one family; logout-all invalidates every access token', async () => {
    const s = await signUp();
    expect((await api('/v1/auth/logout', { method: 'POST', token: s.access_token, body: { refresh_token: s.refresh_token } })).status).toBe(200);
    expect((await api('/v1/auth/refresh', { method: 'POST', body: { refresh_token: s.refresh_token } })).status).toBe(401);

    const t = await signUp();
    expect((await api('/v1/me', { token: t.access_token })).status).toBe(200);
    expect((await api('/v1/auth/logout-all', { method: 'POST', token: t.access_token })).status).toBe(200);
    expect((await api('/v1/me', { token: t.access_token })).status).toBe(401);
    expect((await api('/v1/auth/refresh', { method: 'POST', body: { refresh_token: t.refresh_token } })).status).toBe(401);
  });

  it('rejects missing, malformed and tampered credentials, and disabled users', async () => {
    const s = await signUp();
    expect((await api('/v1/me')).status).toBe(401);
    expect((await api('/v1/me', { token: 'garbage' })).status).toBe(401);
    expect((await api('/v1/me', { token: s.access_token + 'x' })).status).toBe(401);
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE email = ?").bind(s.email).run();
    const r = await api('/v1/me', { token: s.access_token });
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('account_disabled');
  });

  it('every response has X-Request-Id and the documented error shape', async () => {
    const r = await api('/v1/me');
    expect(r.headers.get('X-Request-Id')).toMatch(/^req_/);
    expect(await r.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
  });
});

describe('API key', () => {
  it('creates, authenticates, regenerates (old key dies), and revokes', async () => {
    const s = await signUp();
    const created = await (await api('/v1/api-key', { method: 'POST', token: s.access_token })).json();
    expect(created.api_key).toMatch(/^ak_live_[0-9A-Za-z]{43}$/);
    expect((await api('/v1/me', { token: created.api_key })).status).toBe(200);

    const meta = await (await api('/v1/api-key', { token: s.access_token })).json();
    expect(meta.api_key).toBeUndefined();
    expect(meta.prefix).toBe(created.api_key.slice(0, 16));

    const second = await (await api('/v1/api-key', { method: 'POST', token: s.access_token })).json();
    expect((await api('/v1/me', { token: created.api_key })).status).toBe(401);
    expect((await api('/v1/me', { token: second.api_key })).status).toBe(200);

    // key management requires a JWT
    expect((await api('/v1/api-key', { token: second.api_key })).status).toBe(401);
    expect((await api('/v1/api-key', { method: 'DELETE', token: s.access_token })).status).toBe(200);
    expect((await api('/v1/me', { token: second.api_key })).status).toBe(401);
    expect((await api('/v1/api-key', { token: s.access_token })).status).toBe(404);
  });

  it('stores only a hash of the key', async () => {
    const s = await signUp();
    const { api_key } = await (await api('/v1/api-key', { method: 'POST', token: s.access_token })).json();
    const rows = await env.DB.prepare('SELECT key_hash FROM api_keys').all();
    expect(JSON.stringify(rows.results)).not.toContain(api_key);
  });
});
