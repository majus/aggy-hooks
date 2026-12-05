import { nowSec } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';

/**
 * §4.1 step 2: one D1 batch that deducts the cost (guarded by credits >= cost), writes the charge
 * ledger row and inserts the probe_requests row. Each statement is guarded by changes() > 0 so a
 * failed guard leaves nothing behind. Returns true when reserved; throws 402 when credits are short.
 * A duplicate (user_id, idempotency_key) makes the batch throw, which the caller handles.
 */
export async function reserveCredits(env, { user, cost, request, probes }) {
  const now = nowSec();
  const stmts = [
    env.DB.prepare('UPDATE users SET credits = credits - ?1 WHERE id = ?2 AND credits >= ?1').bind(cost, user.id),
    env.DB.prepare(
      `INSERT INTO probe_requests (id, user_id, idempotency_key, request_hash, chain, pool_id, pool_key, zero_for_one, hook_data,
         hook_code_hash, hook_implementation, can_change_output, can_affect_swap, status, credits_reserved, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ? WHERE changes() > 0`,
    ).bind(
      request.id, user.id, request.idempotencyKey, request.hash, request.chain, request.poolId, JSON.stringify(request.poolKey),
      request.zeroForOne ? 1 : 0, request.hookData, request.hookCodeHash, request.hookImplementation,
      request.canChangeOutput ? 1 : 0, request.canAffectSwap ? 1 : 0, cost, now,
    ),
    env.DB.prepare(
      `INSERT INTO ledger (user_id, kind, credits, balance_after, probe_request_id, detail, created_at)
       SELECT ?, 'charge', ?, (SELECT credits FROM users WHERE id = ?), ?, ?, ? WHERE changes() > 0`,
    ).bind(user.id, -cost, user.id, request.id, `reserve for ${probes.length} probe(s)`, now),
    ...probes.map((size, position) =>
      env.DB.prepare(
        `INSERT INTO probes (probe_request_id, position, chain, pool_id, probe_size, status, created_at)
         SELECT ?, ?, ?, ?, ?, 'pending', ? WHERE EXISTS (SELECT 1 FROM probe_requests WHERE id = ?)`,
      ).bind(request.id, position, request.chain, request.poolId, size.toString(), now, request.id),
    ),
  ];
  const res = await env.DB.batch(stmts);
  if (res[1].meta.changes !== 1) throw new ApiError(402, 'insufficient_credits', 'Not enough credits for this request');
}

/**
 * §4.1 steps 4-5: refund the probes that were not charged and record credits_charged.
 * Idempotent: only the first call (status still 'running') changes anything.
 */
export async function settleRequest(env, { requestId, userId, probeCredits, chargedProbes, errorCode = null }) {
  const now = nowSec();
  const row = await env.DB.prepare('SELECT credits_reserved FROM probe_requests WHERE id = ? AND status = ?').bind(requestId, 'running').first();
  if (!row) return;
  const charged = errorCode ? 0 : Math.min(row.credits_reserved, chargedProbes * probeCredits);
  const refund = row.credits_reserved - charged;
  const res = await env.DB.batch([
    env.DB.prepare(
      `UPDATE probe_requests SET status = 'completed', credits_charged = ?, error_code = ?, completed_at = ?
       WHERE id = ? AND status = 'running'`,
    ).bind(charged, errorCode, now, requestId),
    env.DB.prepare('UPDATE users SET credits = credits + ?1 WHERE id = ?2 AND changes() > 0 AND ?1 > 0').bind(refund, userId),
    env.DB.prepare(
      `INSERT INTO ledger (user_id, kind, credits, balance_after, probe_request_id, detail, created_at)
       SELECT ?, 'refund', ?, (SELECT credits FROM users WHERE id = ?), ?, ?, ? WHERE changes() > 0`,
    ).bind(userId, refund, userId, requestId, errorCode ? `refund: ${errorCode}` : 'refund for uncharged probes', now),
  ]);
  void res;
}
