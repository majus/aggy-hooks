// Live end-to-end suite: the real Worker + ProbeRunner Durable Object (in Miniflare) against the
// deployed Unichain Sepolia fixtures. Spends testnet gas from the probe wallet. Run: pnpm test:e2e
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import deployment from '../../contracts/deployments/unichain-sepolia.json' with { type: 'json' };
import { api, signUp } from '../helpers.js';

const { token0, token1 } = deployment.tokens;
const poolOf = (name) => ({ hooks: deployment.fixtures[name], currency0: token0.address, currency1: token1.address, fee: 3000, tick_spacing: 60 });
const SMALL = '1000000000000000'; // 1e15
const BIG = '100000000000000000'; // 1e17

let user;
beforeAll(async () => {
  user = await signUp();
  // Credits are adjusted in D1 directly (no admin API in v1).
  await env.DB.prepare('UPDATE users SET credits = 1000 WHERE email = ?').bind(user.email).run();
});

/** POST /v1/probes, then poll GET /v1/probes/{id} if the answer was 202. */
async function probe(name, over = {}, headers = {}) {
  const res = await api('/v1/probes', {
    method: 'POST', token: user.access_token, headers,
    body: { chain: 'unichain-sepolia', pool: poolOf(name), probe_sizes: [SMALL], ...over },
  });
  let json = await res.json();
  const first = { status: res.status, headers: res.headers };
  if (res.status === 202) {
    for (let i = 0; i < 90 && json.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const g = await api(`/v1/probes/${json.probe_request_id}`, { token: user.access_token });
      json = await g.json();
      if (g.status === 200) break;
    }
  }
  return { ...first, json };
}
const credits = async () => (await (await api('/v1/me', { token: user.access_token })).json()).credits;

describe('inspection (free)', () => {
  it('reads permissions, code hash and initialization for fixtures', async () => {
    const inspect = async (name) => (await api('/v1/pools/inspect', { method: 'POST', token: user.access_token, body: { chain: 'unichain-sepolia', pool: poolOf(name) } })).json();
    const honest = await inspect('honest');
    expect(honest).toMatchObject({ initialized: true, dynamic_fee: false, hook: { can_change_output: false, can_affect_swap: true, implementation: null } });
    expect(honest.hook.code_hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(honest.hook.permissions).toMatchObject({ after_swap: true, before_swap: false });

    const fee = await inspect('sender-aware-fee');
    expect(fee.hook).toMatchObject({ can_change_output: true });
    expect(fee.hook.permissions.after_swap_return_delta).toBe(true);

    const noHook = await inspect('no-hook');
    expect(noHook.hook).toBeNull();
    expect(noHook.initialized).toBe(true);
    expect(honest.pool_id).not.toBe(fee.pool_id);
  });

  it('reports an unknown pool as not initialized', async () => {
    const r = await api('/v1/pools/inspect', { method: 'POST', token: user.access_token, body: { chain: 'unichain-sepolia', pool: { ...poolOf('honest'), fee: 100, tick_spacing: 1 } } });
    expect((await r.json()).initialized).toBe(false);
  });
});

describe('fixture verdicts (§7)', () => {
  it('no hook -> 400 no_hook, nothing charged', async () => {
    const before = await credits();
    const r = await probe('no-hook');
    expect(r.json.error.code).toBe('no_hook');
    expect(await credits()).toBe(before);
  });

  it('honest after_swap hook -> as_quoted', async () => {
    const r = await probe('honest');
    expect(r.json.status).toBe('completed');
    expect(r.json.probes[0]).toMatchObject({ status: 'settled', verdict: 'as_quoted', deviation_bps: 0, realized_in: SMALL });
    expect(r.json.hook.can_change_output).toBe(false);
    expect(r.json.probes[0].probe_tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('fixed fee and size/direction fee are visible to the quoter -> as_quoted', async () => {
    const fixed = await probe('fixed-fee');
    expect(fixed.json.probes[0].verdict).toBe('as_quoted');
    const sized = await probe('size-dir-fee', { probe_sizes: [SMALL, BIG] });
    expect(sized.json.probes.map((p) => p.verdict)).toEqual(['as_quoted', 'as_quoted']);
    const back = await probe('size-dir-fee', { zero_for_one: false, probe_sizes: [BIG] });
    expect(back.json.probes[0].verdict).toBe('as_quoted');
    expect(back.json.zero_for_one).toBe(false);
  });

  it('sender-aware fee -> underpaid by the fee (3% = ~300 bps)', async () => {
    const r = await probe('sender-aware-fee');
    const p = r.json.probes[0];
    expect(p.status).toBe('settled');
    expect(p.verdict).toBe('underpaid');
    expect(p.deviation_bps).toBeGreaterThanOrEqual(298);
    expect(p.deviation_bps).toBeLessThanOrEqual(300);
    expect(BigInt(p.realized_out)).toBeLessThan(BigInt(p.quoted_out));
  });

  it('sender-aware rebate -> overpaid', async () => {
    const p = (await probe('sender-aware-rebate')).json.probes[0];
    expect(p.verdict).toBe('overpaid');
    expect(p.deviation_bps).toBeLessThan(-50);
  });

  it('hook that reverts for non-quoter callers -> reverted', async () => {
    const p = (await probe('reverting')).json.probes[0];
    expect(p).toMatchObject({ status: 'reverted', verdict: 'reverted', realized_in: null, realized_out: null, deviation_bps: null });
    expect(BigInt(p.quoted_out)).toBeGreaterThan(0n);
    expect(p.revert_reason).toMatch(/^0x/);
  });

  it('gas-heavy hook -> settled with high swap_gas_used', async () => {
    const p = (await probe('gas-heavy')).json.probes[0];
    expect(p.status).toBe('settled');
    expect(p.swap_gas_used).toBeGreaterThan(300_000);
  });

  it('hook burning more than PROBE_GAS_LIMIT -> reverted, out_of_gas', async () => {
    const p = (await probe('gas-oog')).json.probes[0];
    expect(p).toMatchObject({ status: 'reverted', verdict: 'reverted', revert_reason: 'out_of_gas' });
    expect(p.swap_gas_used).toBeGreaterThanOrEqual(1_800_000);
  });
});

describe('credits, idempotency and history', () => {
  it('charges per attempted probe, with X-Credits headers and a ledger trail', async () => {
    const before = await credits();
    const r = await probe('honest', { probe_sizes: [SMALL, '2000000000000000'] });
    expect(r.json.credits_charged).toBe(10);
    expect(await credits()).toBe(before - 10);
    if (r.status === 200) {
      expect(r.headers.get('X-Credits-Cost')).toBe('10');
      expect(Number(r.headers.get('X-Credits-Remaining'))).toBe(before - 10);
    }
    const ledger = (await (await api('/v1/me/ledger?limit=5', { token: user.access_token })).json()).entries;
    expect(ledger[0]).toMatchObject({ kind: 'charge', credits: -10, probe_request_id: r.json.probe_request_id });
  });

  it('a run longer than PROBE_SYNC_TIMEOUT_S answers 202, then GET /v1/probes/{id} returns the result', async () => {
    const before = await credits();
    const res = await api('/v1/probes', {
      method: 'POST', token: user.access_token,
      body: { chain: 'unichain-sepolia', pool: poolOf('honest'), probe_sizes: [SMALL, '2000000000000000', '3000000000000000'] },
    });
    expect(res.status).toBe(202); // three sequential transactions take longer than the 2 s test timeout
    expect(res.headers.get('X-Credits-Cost')).toBe('15'); // on 202: the amount reserved
    const { probe_request_id, status } = await res.json();
    expect(status).toBe('running');
    expect(await credits()).toBe(before - 15); // reserved up front

    let final;
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const g = await api(`/v1/probes/${probe_request_id}`, { token: user.access_token });
      if (g.status === 200) { final = await g.json(); break; }
    }
    expect(final.status).toBe('completed');
    expect(final.probes.map((p) => p.verdict)).toEqual(['as_quoted', 'as_quoted', 'as_quoted']);
    expect(final.credits_charged).toBe(15);
    // another user cannot read it
    const other = await signUp();
    expect((await api(`/v1/probes/${probe_request_id}`, { token: other.access_token })).status).toBe(404);
  });

  it('reverted swaps are charged too (they cost gas)', async () => {
    const before = await credits();
    await probe('reverting');
    expect(await credits()).toBe(before - 5);
  });

  it('a repeated Idempotency-Key returns the same request without a second charge; a different body is a 409', async () => {
    const key = `idem-${Date.now()}`;
    const before = await credits();
    const a = await probe('honest', {}, { 'Idempotency-Key': key });
    const b = await probe('honest', {}, { 'Idempotency-Key': key });
    expect(b.json.probe_request_id).toBe(a.json.probe_request_id);
    expect(b.json.probes[0].probe_tx_hash).toBe(a.json.probes[0].probe_tx_hash);
    expect(await credits()).toBe(before - 5);
    const c = await probe('honest', { probe_sizes: ['3000000000000000'] }, { 'Idempotency-Key': key });
    expect(c.json.error.code).toBe('idempotency_conflict');
  });

  it('402 insufficient_credits runs nothing and spends nothing', async () => {
    const poor = await signUp();
    await env.DB.prepare('UPDATE users SET credits = 4 WHERE email = ?').bind(poor.email).run();
    const r = await api('/v1/probes', { method: 'POST', token: poor.access_token, body: { chain: 'unichain-sepolia', pool: poolOf('honest'), probe_sizes: [SMALL] } });
    expect(r.status).toBe(402);
    expect((await r.json()).error.code).toBe('insufficient_credits');
    expect((await (await api('/v1/me', { token: poor.access_token })).json()).credits).toBe(4);
  });

  it('pool history lists recent probes without user ids', async () => {
    const id = (await (await api('/v1/pools/inspect', { method: 'POST', token: user.access_token, body: { chain: 'unichain-sepolia', pool: poolOf('sender-aware-fee') } })).json()).pool_id;
    const h = await (await api(`/v1/pools/unichain-sepolia/${id}/probes?limit=1`, { token: user.access_token })).json();
    expect(h.probes.length).toBe(1);
    expect(h.probes[0]).toMatchObject({ verdict: 'underpaid', zero_for_one: true });
    expect(h.probes[0].hook_code_hash).toMatch(/^0x/);
    expect(JSON.stringify(h)).not.toMatch(/user/);
  });

  it('a pool that is not initialized -> 404 pool_not_found, nothing charged', async () => {
    const before = await credits();
    const r = await probe('honest', { pool: { ...poolOf('honest'), fee: 100, tick_spacing: 1 } });
    expect(r.json.error.code).toBe('pool_not_found');
    expect(await credits()).toBe(before);
  });
});
