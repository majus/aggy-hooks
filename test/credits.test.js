import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { signUp } from './helpers.js';
import { reserveCredits, settleRequest } from '../src/probes/credits.js';

const POOL = '0x' + 'ab'.repeat(32);
const req = (id, over = {}) => ({
  id, idempotencyKey: null, hash: 'h' + id, chain: 'unichain-sepolia', poolId: POOL,
  poolKey: { hooks: '0x1' }, zeroForOne: true, hookData: '0x', hookCodeHash: null, hookImplementation: null,
  canChangeOutput: true, canAffectSwap: true, ...over,
});
const userRow = (email) => env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
const ledger = async (userId) => (await env.DB.prepare('SELECT kind, credits, balance_after FROM ledger WHERE user_id = ? ORDER BY id').bind(userId).all()).results;

describe('reserve then settle (one probe per request)', () => {
  it('reserves PROBE_CREDITS, writes the charge ledger row, the request row and one probe row', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    await reserveCredits(env, { user, cost: 5, size: 1n, request: req('pr_a') });
    expect((await userRow(s.email)).credits).toBe(15);
    expect(await ledger(user.id)).toEqual([
      { kind: 'grant', credits: 20, balance_after: 20 },
      { kind: 'charge', credits: -5, balance_after: 15 },
    ]);
    const r = await env.DB.prepare('SELECT status, credits_reserved FROM probe_requests WHERE id = ?').bind('pr_a').first();
    expect(r).toEqual({ status: 'running', credits_reserved: 5 });
    expect(await env.DB.prepare('SELECT position, probe_size, status FROM probes WHERE probe_request_id = ?').bind('pr_a').all().then((x) => x.results)).toEqual([{ position: 0, probe_size: '1', status: 'pending' }]);
  });

  it('a failed guard (insufficient credits) leaves nothing behind', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    await expect(reserveCredits(env, { user, cost: 25, size: 1n, request: req('pr_b') })).rejects.toMatchObject({ status: 402, code: 'insufficient_credits' });
    expect((await userRow(s.email)).credits).toBe(20);
    expect(await ledger(user.id)).toHaveLength(1);
    expect(await env.DB.prepare('SELECT id FROM probe_requests WHERE id = ?').bind('pr_b').first()).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM probes WHERE probe_request_id = ?').bind('pr_b').first()).n).toBe(0);
  });

  it('two concurrent reservations cannot both spend the same credits', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    const results = await Promise.allSettled([
      reserveCredits(env, { user, cost: 15, size: 1n, request: req('pr_c1') }),
      reserveCredits(env, { user, cost: 15, size: 1n, request: req('pr_c2') }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await userRow(s.email)).credits).toBe(5);
  });

  it('an attempted swap keeps the whole charge: credits_charged = PROBE_CREDITS, no refund row', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    await reserveCredits(env, { user, cost: 5, size: 1n, request: req('pr_e') });
    const args = { requestId: 'pr_e', userId: user.id, probeCredits: 5, chargedProbes: 1 };
    await settleRequest(env, args);
    await settleRequest(env, args); // a second call must change nothing
    expect((await userRow(s.email)).credits).toBe(15);
    expect((await ledger(user.id)).map((l) => l.kind)).toEqual(['grant', 'charge']);
    expect(await env.DB.prepare('SELECT status, credits_charged FROM probe_requests WHERE id = ?').bind('pr_e').first()).toEqual({ status: 'completed', credits_charged: 5 });
  });

  it('a quote_failed result (swap never attempted) is refunded in full: credits_charged = 0', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    await reserveCredits(env, { user, cost: 5, size: 1n, request: req('pr_d') });
    const args = { requestId: 'pr_d', userId: user.id, probeCredits: 5, chargedProbes: 0 };
    await settleRequest(env, args);
    await settleRequest(env, args);
    expect((await userRow(s.email)).credits).toBe(20);
    expect(await ledger(user.id)).toEqual([
      { kind: 'grant', credits: 20, balance_after: 20 },
      { kind: 'charge', credits: -5, balance_after: 15 },
      { kind: 'refund', credits: 5, balance_after: 20 },
    ]);
    expect(await env.DB.prepare('SELECT status, credits_charged FROM probe_requests WHERE id = ?').bind('pr_d').first()).toEqual({ status: 'completed', credits_charged: 0 });
  });

  it('a request that produced no result refunds the whole reservation and records the error', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    await reserveCredits(env, { user, cost: 5, size: 1n, request: req('pr_f') });
    await settleRequest(env, { requestId: 'pr_f', userId: user.id, probeCredits: 5, chargedProbes: 0, errorCode: 'upstream_unavailable' });
    expect((await userRow(s.email)).credits).toBe(20);
    expect(await env.DB.prepare('SELECT credits_charged, error_code FROM probe_requests WHERE id = ?').bind('pr_f').first()).toEqual({ credits_charged: 0, error_code: 'upstream_unavailable' });
  });

  it('enforces one request per (user, idempotency key)', async () => {
    const s = await signUp();
    const user = await userRow(s.email);
    await reserveCredits(env, { user, cost: 5, size: 1n, request: req('pr_g1', { idempotencyKey: 'k1' }) });
    await expect(reserveCredits(env, { user, cost: 5, size: 1n, request: req('pr_g2', { idempotencyKey: 'k1' }) })).rejects.toThrow();
    expect((await userRow(s.email)).credits).toBe(15); // the failed batch rolled back
  });
});
