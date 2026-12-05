import { Hono } from 'hono';
import { ApiError, badRequest } from '../lib/errors.js';
import { newId, nowSec, sha256Hex } from '../lib/crypto.js';
import { parseAmount, parseHex, parsePoolKey, readJson, ZERO_ADDRESS } from '../lib/validate.js';
import { loadConfig } from '../config.js';
import { authenticate, userRateLimit } from '../middleware.js';
import { requireChain } from './pools.js';
import { inspectPool } from '../inspect.js';
import { publicClient, rpc } from '../chain-client.js';
import { erc20Abi } from '../abi.js';
import { reserveCredits, settleRequest } from '../probes/credits.js';
import { privateKeyToAddress } from 'viem/accounts';

export const probes = new Hono();
probes.use('*', authenticate(), userRateLimit);

const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,128}$/;
const ERROR_STATUS = { upstream_unavailable: 503, probe_wallet_unfunded: 503 };
const ERROR_MESSAGE = {
  upstream_unavailable: 'Chain RPC unavailable',
  probe_wallet_unfunded: 'The probe contract lacks the input currency or the probe wallet lacks gas',
};

/** Public shape of one probe row (§5.5). */
function probeView(r) {
  return {
    probe_size: r.probe_size,
    status: r.status === 'pending' ? 'not_run' : r.status,
    probe_tx_hash: r.probe_tx_hash,
    block: r.block,
    quoted_out: r.quoted_out,
    realized_in: r.realized_in,
    realized_out: r.realized_out,
    deviation_bps: r.deviation_bps,
    verdict: r.verdict,
    swap_gas_used: r.swap_gas_used,
    revert_reason: r.revert_reason,
  };
}

async function loadResult(env, cfg, req) {
  const rows = await env.DB.prepare('SELECT * FROM probes WHERE probe_request_id = ? ORDER BY position').bind(req.id).all();
  const key = JSON.parse(req.pool_key);
  return {
    probe_request_id: req.id,
    status: req.status,
    chain: req.chain,
    pool: {
      pool_id: req.pool_id, currency0: key.currency0, currency1: key.currency1, fee: key.fee, tick_spacing: key.tickSpacing, hooks: key.hooks,
    },
    hook: {
      code_hash: req.hook_code_hash, implementation: req.hook_implementation,
      can_change_output: !!req.can_change_output, can_affect_swap: !!req.can_affect_swap,
    },
    zero_for_one: !!req.zero_for_one,
    probes: rows.results.map(probeView),
    tolerance_bps: cfg.toleranceBps,
    credits_charged: req.credits_charged,
  };
}

/** Sends the response for a request row: 200 result, 202 running, or the stored request-level error. */
async function respond(c, cfg, req) {
  const user = await c.env.DB.prepare('SELECT credits FROM users WHERE id = ?').bind(req.user_id).first();
  c.header('X-Credits-Remaining', String(user.credits));
  c.set('probeRequestId', req.id);
  if (req.status === 'running') {
    c.header('X-Credits-Cost', String(req.credits_reserved));
    return c.json({ probe_request_id: req.id, status: 'running' }, 202);
  }
  c.header('X-Credits-Cost', String(req.credits_charged ?? 0));
  if (req.error_code) {
    throw new ApiError(ERROR_STATUS[req.error_code] ?? 503, req.error_code, ERROR_MESSAGE[req.error_code] ?? 'Probe request failed');
  }
  return c.json(await loadResult(c.env, cfg, req), 200);
}

/** Polls D1 until the request completes or the sync timeout passes. */
async function waitForCompletion(env, id, timeoutS) {
  const deadline = Date.now() + timeoutS * 1000;
  for (;;) {
    const row = await env.DB.prepare('SELECT * FROM probe_requests WHERE id = ?').bind(id).first();
    if (row.status === 'completed' || Date.now() >= deadline) return row;
    await new Promise((r) => setTimeout(r, 400));
  }
}

probes.post('/', async (c) => {
  const env = c.env;
  const cfg = loadConfig(env);
  const user = c.get('user');
  const body = await readJson(c);

  // --- validation (costs nothing) ---
  const idemKey = c.req.header('Idempotency-Key') ?? null;
  if (idemKey !== null && !IDEMPOTENCY_KEY.test(idemKey)) throw badRequest('Idempotency-Key must be 1-128 printable ASCII characters');
  if (body.chain === undefined) throw badRequest('chain is required');
  const chain = requireChain(cfg, body.chain);
  const poolKey = parsePoolKey(body.pool);
  if (body.zero_for_one !== undefined && typeof body.zero_for_one !== 'boolean') throw badRequest('zero_for_one must be a boolean');
  const zeroForOne = body.zero_for_one ?? true;
  const hookData = parseHex(body.hook_data, 'hook_data');
  if (!Array.isArray(body.probe_sizes) || body.probe_sizes.length < 1 || body.probe_sizes.length > cfg.maxProbeSizes) {
    throw badRequest(`probe_sizes must have 1 to ${cfg.maxProbeSizes} entries`);
  }
  if (poolKey.hooks === ZERO_ADDRESS) throw new ApiError(400, 'no_hook', 'This pool has no hook; there is nothing to probe');

  const inputCurrency = zeroForOne ? poolKey.currency0 : poolKey.currency1;
  const token = chain.probeTokens.find((t) => t.address === inputCurrency);
  if (!token) throw new ApiError(400, 'unsupported_input_currency', 'The probe contract does not hold this input currency');
  const sizes = body.probe_sizes.map((s, i) => parseAmount(s, `probe_sizes[${i}]`, token.maxProbeAmount));

  // Idempotency: the hash covers everything that defines the request.
  const requestHash = await sha256Hex(JSON.stringify([chain.slug, poolKey, zeroForOne, sizes.map(String), hookData]));
  if (idemKey) {
    const prior = await env.DB.prepare('SELECT * FROM probe_requests WHERE user_id = ? AND idempotency_key = ?').bind(user.id, idemKey).first();
    if (prior) {
      if (nowSec() - prior.created_at < cfg.idempotencyTtlH * 3600) {
        if (prior.request_hash !== requestHash) throw new ApiError(409, 'idempotency_conflict', 'Idempotency-Key was used with a different request');
        return respond(c, cfg, prior.status === 'running' ? await waitForCompletion(env, prior.id, cfg.syncTimeoutS) : prior);
      }
      // Expired: free the key for reuse.
      await env.DB.prepare('UPDATE probe_requests SET idempotency_key = NULL WHERE id = ?').bind(prior.id).run();
    }
  }

  // --- on-chain pre-checks (still free) ---
  const inspected = await inspectPool(env, chain, poolKey);
  if (!inspected.initialized) throw new ApiError(404, 'pool_not_found', 'Pool is not initialized');
  const client = publicClient(env, chain);
  const total = sizes.reduce((a, b) => a + b, 0n);
  const [held, gas] = await rpc(() =>
    Promise.all([
      inputCurrency === ZERO_ADDRESS
        ? client.getBalance({ address: chain.contracts.aggyProbe })
        : client.readContract({ address: inputCurrency, abi: erc20Abi, functionName: 'balanceOf', args: [chain.contracts.aggyProbe] }),
      client.getBalance({ address: privateKeyToAddress(env.PROBE_WALLET_KEY) }),
    ]),
  );
  if (held < total || gas < chain.minWalletBalance) {
    throw new ApiError(503, 'probe_wallet_unfunded', ERROR_MESSAGE.probe_wallet_unfunded);
  }

  // --- reserve credits, then hand off to the chain's Durable Object ---
  const id = newId('pr');
  const cost = cfg.probeCredits * sizes.length;
  try {
    await reserveCredits(env, {
      user, cost, probes: sizes,
      request: {
        id, idempotencyKey: idemKey, hash: requestHash, chain: chain.slug, poolId: inspected.pool_id, poolKey,
        zeroForOne, hookData, hookCodeHash: inspected.hook.code_hash, hookImplementation: inspected.hook.implementation,
        canChangeOutput: inspected.hook.can_change_output, canAffectSwap: inspected.hook.can_affect_swap,
      },
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // A parallel request with the same Idempotency-Key won the unique index.
    const prior = idemKey && (await env.DB.prepare('SELECT * FROM probe_requests WHERE user_id = ? AND idempotency_key = ?').bind(user.id, idemKey).first());
    if (prior && prior.request_hash === requestHash) return respond(c, cfg, await waitForCompletion(env, prior.id, cfg.syncTimeoutS));
    if (prior) throw new ApiError(409, 'idempotency_conflict', 'Idempotency-Key was used with a different request');
    throw err;
  }
  c.set('probeRequestId', id);

  try {
    await env.PROBE_RUNNER.getByName(chain.slug).enqueue({
      requestId: id, userId: user.id, chain: chain.slug, pool: poolKey, zeroForOne, hookData,
      sizes: sizes.map(String), probeCredits: cfg.probeCredits,
    });
  } catch (err) {
    // Nothing ran: refund the whole reservation (§4.1 step 5).
    await settleRequest(env, { requestId: id, userId: user.id, probeCredits: cfg.probeCredits, chargedProbes: 0, errorCode: 'upstream_unavailable' });
    throw new ApiError(503, 'upstream_unavailable', ERROR_MESSAGE.upstream_unavailable);
  }

  return respond(c, cfg, await waitForCompletion(env, id, cfg.syncTimeoutS));
});

probes.get('/:id', async (c) => {
  const cfg = loadConfig(c.env);
  const req = await c.env.DB.prepare('SELECT * FROM probe_requests WHERE id = ? AND user_id = ?').bind(c.req.param('id'), c.get('user').id).first();
  if (!req) throw new ApiError(404, 'not_found', 'Probe request not found'); // other users' requests look the same
  return respond(c, cfg, req);
});

export const poolHistory = new Hono();
poolHistory.use('*', authenticate(), userRateLimit);

poolHistory.get('/:chain/:poolId/probes', async (c) => {
  const cfg = loadConfig(c.env);
  const chain = requireChain(cfg, c.req.param('chain'));
  const poolId = c.req.param('poolId').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(poolId)) throw badRequest('pool_id must be a 32-byte hex string');
  const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query('limit') ?? '50', 10) || 50));
  const cursor = Number.parseInt(c.req.query('cursor') ?? '', 10);
  const useCursor = Number.isFinite(cursor);
  const rows = await c.env.DB.prepare(
    `SELECT p.id, p.probe_size, p.status, p.probe_tx_hash, p.block, p.quoted_out, p.realized_in, p.realized_out, p.deviation_bps,
            p.verdict, p.swap_gas_used, p.revert_reason, p.created_at, r.zero_for_one, r.hook_code_hash
     FROM probes p JOIN probe_requests r ON r.id = p.probe_request_id
     WHERE p.chain = ? AND p.pool_id = ? AND p.status IN ('settled', 'reverted', 'quote_failed') AND (? IS NULL OR p.id < ?)
     ORDER BY p.id DESC LIMIT ?`,
  ).bind(chain.slug, poolId, useCursor ? cursor : null, useCursor ? cursor : null, limit + 1).all();
  const page = rows.results.slice(0, limit);
  return c.json({
    probes: page.map(({ id, zero_for_one, hook_code_hash, created_at, ...r }) => ({ ...probeView({ ...r, probe_size: r.probe_size }), zero_for_one: !!zero_for_one, hook_code_hash, created_at })),
    next_cursor: rows.results.length > limit ? String(page[page.length - 1].id) : null,
  });
});

