import { Hono } from 'hono';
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

pools.post('/inspect', async (c) => {
  const cfg = loadConfig(c.env);
  const body = await readJson(c);
  if (body.chain === undefined) throw badRequest('chain is required');
  const chain = requireChain(cfg, body.chain);
  const key = parsePoolKey(body.pool);
  return c.json(await inspectPool(c.env, chain, key));
});
