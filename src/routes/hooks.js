import { Hono } from 'hono';
import { parseAddress } from '../lib/validate.js';
import { loadConfig } from '../config.js';
import { authenticate, userRateLimit } from '../middleware.js';
import { requireChain } from './pools.js';
import { DYNAMIC_FEE_FLAG, hookPermissions, swapEffects } from '../inspect.js';

export const hooks = new Hono();
hooks.use('*', authenticate(), userRateLimit);

/** Most pools GET /v1/hooks lists per hook; GET /v1/hooks/{chain}/{address} pages through the rest. */
const LIST_POOLS_PER_HOOK = 10;
const PROBE_STATUSES = `('settled', 'reverted', 'quote_failed')`;
// Probes of every pool of hook `h`, newest first. Used as a subquery body.
const HOOK_PROBES = `FROM probes p JOIN hook_pools hp ON hp.chain = p.chain AND hp.pool_id = p.pool_id
                     WHERE hp.hook_id = h.id AND p.status IN ${PROBE_STATUSES}`;

const HOOK_SELECT = `
  SELECT h.id, h.chain, h.address, h.code_hash, h.implementation, h.first_seen, h.last_seen,
    (SELECT COUNT(*) FROM hook_pools hp WHERE hp.hook_id = h.id) AS pool_count,
    (SELECT COUNT(*) FROM hook_pools hp WHERE hp.hook_id = h.id AND hp.fee = ${DYNAMIC_FEE_FLAG}) AS dynamic_fee_pools,
    (SELECT COUNT(*) ${HOOK_PROBES}) AS probe_count,
    (SELECT p.verdict ${HOOK_PROBES} ORDER BY p.id DESC LIMIT 1) AS last_verdict,
    (SELECT p.deviation_bps ${HOOK_PROBES} ORDER BY p.id DESC LIMIT 1) AS last_deviation_bps,
    (SELECT p.created_at ${HOOK_PROBES} ORDER BY p.id DESC LIMIT 1) AS last_probed_at
  FROM hooks h`;

function hookView(r) {
  const permissions = hookPermissions(r.address);
  return {
    chain: r.chain,
    address: r.address,
    code_hash: r.code_hash,
    implementation: r.implementation,
    permissions,
    // A hook is flagged as able to change output when any of its known pools has a dynamic fee.
    ...swapEffects(permissions, r.dynamic_fee_pools > 0),
    pool_count: r.pool_count,
    probe_count: r.probe_count,
    last_probe: r.last_probed_at === null ? null : { verdict: r.last_verdict, deviation_bps: r.last_deviation_bps, created_at: r.last_probed_at },
    first_seen: r.first_seen,
    last_seen: r.last_seen,
  };
}

/** The pool id and the pool key in the shape POST /v1/pools/inspect and POST /v1/probes take. */
function poolKeyView(r, hookAddress) {
  return {
    pool_id: r.pool_id,
    hooks: hookAddress,
    currency0: r.currency0,
    currency1: r.currency1,
    fee: r.fee,
    tick_spacing: r.tick_spacing,
  };
}

function poolView(r, hookAddress) {
  return {
    ...poolKeyView(r, hookAddress),
    dynamic_fee: r.fee === DYNAMIC_FEE_FLAG,
    probe_count: r.probe_count,
    last_probe: r.last_probed_at === null ? null : { verdict: r.last_verdict, deviation_bps: r.last_deviation_bps, created_at: r.last_probed_at },
    first_seen: r.first_seen,
    last_seen: r.last_seen,
  };
}

hooks.get('/', async (c) => {
  const cfg = loadConfig(c.env);
  const chainParam = c.req.query('chain');
  const chain = chainParam === undefined ? null : requireChain(cfg, chainParam);
  const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query('limit') ?? '50', 10) || 50));
  const cursor = Number.parseInt(c.req.query('cursor') ?? '', 10);
  const useCursor = Number.isFinite(cursor);
  const rows = await c.env.DB.prepare(
    `${HOOK_SELECT} WHERE (? IS NULL OR h.chain = ?) AND (? IS NULL OR h.id < ?) ORDER BY h.id DESC LIMIT ?`,
  ).bind(chain?.slug ?? null, chain?.slug ?? null, useCursor ? cursor : null, useCursor ? cursor : null, limit + 1).all();
  const page = rows.results.slice(0, limit);
  // One JSON-array binding, not one per hook: D1 allows 100 bound parameters and a page can hold 200 hooks.
  // The newest LIST_POOLS_PER_HOOK pools of each listed hook; pool_count says how many there are in all.
  const ids = page.map((h) => h.id);
  const poolRows = ids.length === 0 ? [] : (await c.env.DB.prepare(
    `SELECT * FROM (
       SELECT hp.hook_id, hp.pool_id, hp.currency0, hp.currency1, hp.fee, hp.tick_spacing,
         ROW_NUMBER() OVER (PARTITION BY hp.hook_id ORDER BY hp.last_seen DESC, hp.pool_id) AS rn
       FROM hook_pools hp WHERE hp.hook_id IN (SELECT value FROM json_each(?))
     ) WHERE rn <= ? ORDER BY hook_id, rn`,
  ).bind(JSON.stringify(ids), LIST_POOLS_PER_HOOK).all()).results;
  return c.json({
    hooks: page.map((h) => ({ ...hookView(h), pools: poolRows.filter((p) => p.hook_id === h.id).map((p) => poolKeyView(p, h.address)) })),
    next_cursor: rows.results.length > limit ? String(page[page.length - 1].id) : null,
  });
});

hooks.get('/:chain/:address', async (c) => {
  const cfg = loadConfig(c.env);
  const chain = requireChain(cfg, c.req.param('chain'));
  const address = parseAddress(c.req.param('address'), 'address');
  const hook = await c.env.DB.prepare(`${HOOK_SELECT} WHERE h.chain = ? AND h.address = ?`).bind(chain.slug, address).first();
  if (!hook) return c.json({ error: { code: 'not_found', message: 'No pool with this hook has been seen on this chain' } }, 404);
  const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query('limit') ?? '50', 10) || 50));
  const pools = await c.env.DB.prepare(
    `SELECT hp.pool_id, hp.currency0, hp.currency1, hp.fee, hp.tick_spacing, hp.first_seen, hp.last_seen,
       (SELECT COUNT(*) FROM probes p WHERE p.chain = hp.chain AND p.pool_id = hp.pool_id AND p.status IN ${PROBE_STATUSES}) AS probe_count,
       (SELECT p.verdict FROM probes p WHERE p.chain = hp.chain AND p.pool_id = hp.pool_id AND p.status IN ${PROBE_STATUSES} ORDER BY p.id DESC LIMIT 1) AS last_verdict,
       (SELECT p.deviation_bps FROM probes p WHERE p.chain = hp.chain AND p.pool_id = hp.pool_id AND p.status IN ${PROBE_STATUSES} ORDER BY p.id DESC LIMIT 1) AS last_deviation_bps,
       (SELECT p.created_at FROM probes p WHERE p.chain = hp.chain AND p.pool_id = hp.pool_id AND p.status IN ${PROBE_STATUSES} ORDER BY p.id DESC LIMIT 1) AS last_probed_at
     FROM hook_pools hp WHERE hp.hook_id = ? ORDER BY hp.last_seen DESC, hp.pool_id LIMIT ?`,
  ).bind(hook.id, limit).all();
  return c.json({ ...hookView(hook), pools: pools.results.map((r) => poolView(r, address)) });
});
