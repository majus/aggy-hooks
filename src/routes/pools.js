import { Hono } from 'hono';
import { isHex, size } from 'viem';
import { badRequest } from '../lib/errors.js';
import { parsePoolKey, readJson } from '../lib/validate.js';
import { loadConfig } from '../config.js';
import { publicChain, enabledChains, resolveChain } from '../chains.js';
import { authenticate, userRateLimit } from '../middleware.js';
import { inspectPool } from '../inspect.js';
import { ApiError } from '../lib/errors.js';

export const chainsRoute = new Hono();
chainsRoute.get('/', (c) => c.json({ chains: Object.values(enabledChains(loadConfig(c.env))).map(publicChain) }));

export const pools = new Hono();
pools.use('*', authenticate(), userRateLimit);

/** Resolve the `chain` field or throw unsupported_chain. */
export function requireChain(cfg, slug) {
  const chain = resolveChain(cfg, slug);
  if (!chain) throw new ApiError(400, 'unsupported_chain', 'Chain is not supported');
  return chain;
}

/**
 * The pool key a request names: either `pool` (the full key) or `pool_id` (looked up in the hook registry
 * by chain). Sending both is refused rather than letting one silently win. An unknown pool_id is 404
 * not_found: the registry only holds pools an inspect or probe has already touched.
 */
export async function resolvePoolKey(env, chain, body) {
  const hasPool = body.pool !== undefined;
  const hasId = body.pool_id !== undefined;
  if (hasPool && hasId) throw badRequest('send either pool or pool_id, not both');
  if (!hasId) return parsePoolKey(body.pool);
  if (typeof body.pool_id !== 'string' || !isHex(body.pool_id, { strict: true }) || size(body.pool_id) !== 32) {
    throw badRequest('pool_id must be a 32-byte hex string');
  }
  const row = await env.DB.prepare(
    `SELECT hp.currency0, hp.currency1, hp.fee, hp.tick_spacing, h.address AS hooks
     FROM hook_pools hp JOIN hooks h ON h.id = hp.hook_id WHERE hp.chain = ? AND hp.pool_id = ?`,
  ).bind(chain.slug, body.pool_id.toLowerCase()).first();
  if (!row) throw new ApiError(404, 'not_found', 'No pool with this pool_id has been seen on this chain; send the full pool key once');
  return { hooks: row.hooks, currency0: row.currency0, currency1: row.currency1, fee: row.fee, tickSpacing: row.tick_spacing };
}

pools.post('/inspect', async (c) => {
  const cfg = loadConfig(c.env);
  const body = await readJson(c);
  if (body.chain === undefined) throw badRequest('chain is required');
  const chain = requireChain(cfg, body.chain);
  const key = await resolvePoolKey(c.env, chain, body);
  return c.json(await inspectPool(c.env, chain, key));
});
