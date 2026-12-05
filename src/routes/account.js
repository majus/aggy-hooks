import { Hono } from 'hono';
import { ApiError } from '../lib/errors.js';
import { nowSec, randomBase62 } from '../lib/crypto.js';
import { API_KEY_PREFIX, apiKeyHash, authenticate } from '../middleware.js';

export const me = new Hono();
me.use('*', authenticate());

me.get('/', (c) => {
  const u = c.get('user');
  return c.json({ id: u.id, email: u.email, credits: u.credits, status: u.status, created_at: u.created_at });
});

me.get('/ledger', async (c) => {
  const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query('limit') ?? '50', 10) || 50));
  const cursor = Number.parseInt(c.req.query('cursor') ?? '', 10);
  const rows = await c.env.DB.prepare(
    `SELECT id, kind, credits, balance_after, probe_request_id, detail, created_at FROM ledger
     WHERE user_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`,
  ).bind(c.get('user').id, Number.isFinite(cursor) ? cursor : null, Number.isFinite(cursor) ? cursor : null, limit + 1).all();
  const page = rows.results.slice(0, limit);
  return c.json({ entries: page, next_cursor: rows.results.length > limit ? String(page[page.length - 1].id) : null });
});

export const apiKey = new Hono();
apiKey.use('*', authenticate({ jwtOnly: true }));

apiKey.post('/', async (c) => {
  const env = c.env;
  const user = c.get('user');
  const key = API_KEY_PREFIX + randomBase62(43); // ~256 bits
  const now = nowSec();
  // One active key per user: regenerating replaces the old one atomically.
  await env.DB.batch([
    env.DB.prepare('DELETE FROM api_keys WHERE user_id = ?').bind(user.id),
    env.DB.prepare('INSERT INTO api_keys (user_id, key_hash, prefix, created_at) VALUES (?, ?, ?, ?)').bind(
      user.id, await apiKeyHash(env, key), key.slice(0, 16), now,
    ),
  ]);
  return c.json({ api_key: key, prefix: key.slice(0, 16), created_at: now }, 201);
});

apiKey.get('/', async (c) => {
  const row = await c.env.DB.prepare('SELECT prefix, created_at, last_used_at FROM api_keys WHERE user_id = ?').bind(c.get('user').id).first();
  if (!row) throw new ApiError(404, 'no_api_key', 'No active API key');
  return c.json(row);
});

apiKey.delete('/', async (c) => {
  await c.env.DB.prepare('DELETE FROM api_keys WHERE user_id = ?').bind(c.get('user').id).run();
  return c.json({ ok: true });
});
