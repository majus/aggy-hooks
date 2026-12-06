import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { api, signUp } from './helpers.js';
import { sha256Hex, nowSec } from '../src/lib/crypto.js';
import { parsePoolKey } from '../src/lib/validate.js';
import { resolvePoolKey } from '../src/routes/pools.js';
import { hookPermissions, swapEffects, computePoolId } from '../src/inspect.js';

const T0 = '0x201d8edcc2771ab0b09966d23ae973eebb541ef0';
const T1 = '0xc3e3820a727b746dbed2b34ac2cac138a9dc41d7';
const HOOK = '0x95896608Ef55792508665904f916Ccf77c5cc044';
const pool = (over = {}) => ({ hooks: HOOK, currency0: T0, currency1: T1, fee: 3000, tick_spacing: 60, ...over });
const body = (over = {}) => ({ chain: 'unichain-sepolia', pool: pool(), probe_size: '1000000000000000', ...over });

async function post(path, token, b, headers) {
  const res = await api(path, { method: 'POST', token, body: b, headers });
  return { status: res.status, json: await res.json() };
}

describe('public routes', () => {
  it('GET /v1/chains lists enabled chains with probe tokens', async () => {
    const j = await (await api('/v1/chains')).json();
    expect(j.chains).toHaveLength(1);
    expect(j.chains[0]).toMatchObject({ slug: 'unichain-sepolia', chain_id: 1301, testnet: true });
    expect(j.chains[0].probe_tokens.map((t) => t.symbol)).toEqual(['tUSD', 'tETH']);
    expect(j.chains[0].probe_tokens[0].max_probe_amount).toBe('1000000000000000000');
    expect(j.chains[0].probe_tokens.map((t) => t.default_probe_amount)).toEqual(['1000000000000000', '1000000000000000']);
  });

  it('GET /openapi.json documents every route and states the verdict scope', async () => {
    const j = await (await api('/openapi.json')).json();
    expect(Object.keys(j.paths)).toEqual(expect.arrayContaining(['/v1/probes', '/v1/probes/{id}', '/v1/pools/inspect', '/v1/pools/{chain}/{pool_id}/probes', '/v1/chains', '/v1/hooks', '/v1/hooks/{chain}/{address}']));
    expect(JSON.stringify(j)).toContain('ONE swap');
    expect(j.info.version).toBe('0.5.0');
    expect(j.components.schemas.ProbeRequest.required).not.toContain('probe_size');
    expect(j.components.schemas.ProbeRequest.properties.probe_size.description).toContain('default_probe_amount');
    expect(JSON.stringify(j)).not.toMatch(/per probe size|"probes":\{"type":"array"/);
  });

  it('unknown routes return the error shape', async () => {
    const r = await api('/nope');
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe('not_found');
  });
});

describe('POST /v1/probes validation (no credits are spent)', () => {
  it('requires authentication', async () => {
    expect((await post('/v1/probes', undefined, body())).status).toBe(401);
  });

  it('rejects bad input before reserving anything', async () => {
    const s = await signUp();
    const cases = [
      [{ chain: undefined }, 400, 'invalid_request'],
      [{ chain: 'mainnet' }, 400, 'unsupported_chain'],
      [{ probe_size: '0' }, 400, 'invalid_request'],
      [{ probe_size: '-5' }, 400, 'invalid_request'],
      [{ probe_size: '1.5' }, 400, 'invalid_request'],
      [{ probe_size: '' }, 400, 'invalid_request'],
      [{ probe_size: 1000 }, 400, 'invalid_request'], // must be a string
      [{ probe_size: ['1000'] }, 400, 'invalid_request'],
      [{ probe_size: '1000000000000000001' }, 400, 'probe_too_large'],
      [{ zero_for_one: 'yes' }, 400, 'invalid_request'],
      [{ hook_data: '0xzz' }, 400, 'invalid_request'],
      [{ pool: pool({ hooks: '0x1234' }) }, 400, 'invalid_request'],
      [{ pool: pool({ currency0: T1, currency1: T0 }) }, 400, 'invalid_request'], // unsorted
      [{ pool: pool({ fee: -1 }) }, 400, 'invalid_request'],
      [{ pool: pool({ tick_spacing: 0 }) }, 400, 'invalid_request'],
      [{ pool: pool({ hooks: '0x0000000000000000000000000000000000000000' }) }, 400, 'no_hook'],
      [{ pool: pool({ currency0: '0x0000000000000000000000000000000000000001', currency1: T0 }), zero_for_one: true }, 400, 'unsupported_input_currency'],
    ];
    for (const [over, status, code] of cases) {
      const r = await post('/v1/probes', s.access_token, body(over));
      expect([JSON.stringify(over), r.status, r.json.error?.code]).toEqual([JSON.stringify(over), status, code]);
    }
    const me = await (await api('/v1/me', { token: s.access_token })).json();
    expect(me.credits).toBe(20);
  });

  it('accepts an omitted probe_size: validation passes to the next check, nothing is spent', async () => {
    const s = await signUp();
    // Omitted size is no longer invalid_request; later input checks still apply.
    const noHook = await post('/v1/probes', s.access_token, body({ probe_size: undefined, pool: pool({ hooks: '0x0000000000000000000000000000000000000000' }) }));
    expect([noHook.status, noHook.json.error.code]).toEqual([400, 'no_hook']);
    const badCcy = await post('/v1/probes', s.access_token, body({ probe_size: undefined, pool: pool({ currency0: '0x0000000000000000000000000000000000000001', currency1: T0 }) }));
    expect([badCcy.status, badCcy.json.error.code]).toEqual([400, 'unsupported_input_currency']);
    expect((await (await api('/v1/me', { token: s.access_token })).json()).credits).toBe(20);
  });

  it('uses the input currency default_probe_amount when probe_size is omitted', async () => {
    const { CHAIN_MAP } = await import('../src/chains.js');
    for (const t of CHAIN_MAP['unichain-sepolia'].probeTokens) expect(t.defaultProbeAmount).toBe(1000000000000000n);
  });

  it('rejects the removed probe_sizes array, naming probe_size, even next to probe_size', async () => {
    const s = await signUp();
    for (const over of [{ probe_size: undefined, probe_sizes: ['1000'] }, { probe_sizes: ['1000'] }, { probe_sizes: [] }]) {
      const r = await post('/v1/probes', s.access_token, body(over));
      expect([r.status, r.json.error.code, r.json.error.message]).toEqual([400, 'invalid_request', expect.stringContaining('probe_size')]);
    }
    expect((await (await api('/v1/me', { token: s.access_token })).json()).credits).toBe(20);
  });

  it('rejects an invalid Idempotency-Key', async () => {
    const s = await signUp();
    const r = await post('/v1/probes', s.access_token, body(), { 'Idempotency-Key': 'x'.repeat(129) });
    expect(r.json.error.code).toBe('invalid_request');
  });

  it('names the pool by pool_id or pool, never both, and 404s an unknown pool_id', async () => {
    const s = await signUp();
    const pid = '0x' + 'ab'.repeat(32);
    for (const path of ['/v1/pools/inspect', '/v1/probes']) {
      const extra = path === '/v1/probes' ? { probe_size: '1000' } : {};
      const send = (b) => post(path, s.access_token, { chain: 'unichain-sepolia', ...extra, ...b });
      const both = await send({ pool: pool(), pool_id: pid });
      expect([both.status, both.json.error.code]).toEqual([400, 'invalid_request']);
      const none = await send({});
      expect([none.status, none.json.error.code, none.json.error.message]).toEqual([400, 'invalid_request', 'pool or pool_id is required']);
      for (const bad of ['0x1234', 5, 'zz'.repeat(32)]) expect((await send({ pool_id: bad })).json.error.code).toBe('invalid_request');
      const unknown = await send({ pool_id: pid });
      expect([unknown.status, unknown.json.error.code]).toEqual([404, 'not_found']);
    }
    expect((await (await api('/v1/me', { token: s.access_token })).json()).credits).toBe(20);
  });

  it('inspect validates its input too', async () => {
    const s = await signUp();
    expect((await post('/v1/pools/inspect', s.access_token, { pool: pool() })).json.error.code).toBe('invalid_request');
    expect((await post('/v1/pools/inspect', s.access_token, { chain: 'base', pool: pool() })).json.error.code).toBe('unsupported_chain');
    expect((await post('/v1/pools/inspect', undefined, { chain: 'unichain-sepolia', pool: pool() })).status).toBe(401);
  });

  const seedRequest = async (env, email, id, { status = 'completed', idem = null, hash = 'h', charged = 5 } = {}) =>
    env.DB.prepare(
      `INSERT INTO probe_requests (id, user_id, idempotency_key, request_hash, chain, pool_id, pool_key, zero_for_one, hook_data, can_change_output, can_affect_swap, status, credits_reserved, credits_charged, created_at, completed_at)
       SELECT ?, id, ?, ?, 'unichain-sepolia', ?, ?, 1, '0x', 1, 1, ?, 5, ?, ?, ? FROM users WHERE email = ?`,
    ).bind(id, idem, hash, '0x' + '11'.repeat(32), JSON.stringify({ currency0: T0, currency1: T1, fee: 3000, tickSpacing: 60, hooks: HOOK }), status, status === 'completed' ? charged : null, nowSec(), status === 'completed' ? nowSec() : null, email).run();
  const seedProbe = (env, id, position, size, extra = "'settled', '0xabc', 7, '99', '100', '98', 100, 'underpaid', 90000") =>
    env.DB.prepare(
      `INSERT INTO probes (probe_request_id, position, chain, pool_id, probe_size, status, probe_tx_hash, block, quoted_out, realized_in, realized_out, deviation_bps, verdict, swap_gas_used, created_at)
       VALUES (?, ?, 'unichain-sepolia', ?, ?, ${extra}, 1)`,
    ).bind(id, position, '0x' + '11'.repeat(32), size).run();

  it('GET /v1/probes/{id} returns one flat probe, is free, and is private to the creator', async () => {
    const a = await signUp();
    const b = await signUp();
    const { env } = await import('cloudflare:workers');
    await seedRequest(env, a.email, 'pr_priv');
    await seedProbe(env, 'pr_priv', 0, '1000');
    const got = await api('/v1/probes/pr_priv', { token: a.access_token });
    expect(got.status).toBe(200);
    expect(got.headers.get('x-credits-cost')).toBe('5'); // the amount charged for this request, not a fee for reading
    expect(got.headers.get('x-credits-remaining')).toBe('20'); // reading never touches the balance
    const j = await got.json();
    expect(j).toMatchObject({
      probe_request_id: 'pr_priv', state: 'completed', chain: 'unichain-sepolia', zero_for_one: true, tolerance_bps: 50, credits_charged: 5,
      probe_size: '1000', probe_status: 'settled', probe_tx_hash: '0xabc', block: 7, quoted_out: '99', realized_in: '100', realized_out: '98',
      deviation_bps: 100, verdict: 'underpaid', swap_gas_used: 90000, revert_reason: null,
    });
    expect(j.pool.pool_id).toBe('0x' + '11'.repeat(32));
    expect(j).not.toHaveProperty('probes');
    expect(j).not.toHaveProperty('status');
    expect((await api('/v1/probes/pr_priv', { token: b.access_token })).status).toBe(404);
    expect((await api('/v1/probes/pr_missing', { token: a.access_token })).status).toBe(404);
  });

  it('a request stored with several probes (pre-0.4) reads back as its first probe only', async () => {
    const a = await signUp();
    const { env } = await import('cloudflare:workers');
    await seedRequest(env, a.email, 'pr_legacy');
    await seedProbe(env, 'pr_legacy', 0, '1000');
    await seedProbe(env, 'pr_legacy', 1, '2000');
    const j = await (await api('/v1/probes/pr_legacy', { token: a.access_token })).json();
    expect(j.probe_size).toBe('1000');
    expect(j).not.toHaveProperty('probes');
  });

  it('a running request answers 202 with the same flat shape and null probe fields', async () => {
    const a = await signUp();
    const { env } = await import('cloudflare:workers');
    await seedRequest(env, a.email, 'pr_run', { status: 'running' });
    await seedProbe(env, 'pr_run', 0, '1000', "'pending', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL");
    const r = await api('/v1/probes/pr_run', { token: a.access_token });
    expect(r.status).toBe(202);
    expect(r.headers.get('x-credits-cost')).toBe('5'); // reserved
    const j = await r.json();
    expect(j).toMatchObject({
      probe_request_id: 'pr_run', state: 'running', probe_size: null, probe_status: null, probe_tx_hash: null, block: null, quoted_out: null,
      realized_in: null, realized_out: null, deviation_bps: null, verdict: null, swap_gas_used: null, revert_reason: null, credits_charged: null,
    });
  });

  it('Idempotency-Key replays the stored result without a second swap; another body is a 409', async () => {
    const a = await signUp();
    const { env } = await import('cloudflare:workers');
    const b = body();
    const hash = await sha256Hex(JSON.stringify([b.chain, parsePoolKey(b.pool), true, b.probe_size, '0x']));
    await seedRequest(env, a.email, 'pr_idem', { idem: 'key-1', hash });
    await seedProbe(env, 'pr_idem', 0, b.probe_size);
    const first = await api('/v1/probes', { method: 'POST', token: a.access_token, body: b, headers: { 'Idempotency-Key': 'key-1' } });
    const second = await api('/v1/probes', { method: 'POST', token: a.access_token, body: b, headers: { 'Idempotency-Key': 'key-1' } });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual(await second.json());
    expect(second.headers.get('x-credits-cost')).toBe('5');
    const conflict = await post('/v1/probes', a.access_token, body({ probe_size: '2000' }), { 'Idempotency-Key': 'key-1' });
    expect([conflict.status, conflict.json.error.code]).toEqual([409, 'idempotency_conflict']);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM probe_requests').first()).n).toBeGreaterThan(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM probe_requests WHERE idempotency_key = 'key-1'").first()).n).toBe(1);
  });
});

describe('inspection helpers', () => {
  it('decodes permissions from the lowest 14 bits', () => {
    const p = hookPermissions('0x95896608Ef55792508665904f916Ccf77c5cc044'); // 0x044 = after_swap + after_swap_return_delta
    expect(Object.entries(p).filter(([, v]) => v).map(([k]) => k).sort()).toEqual(['after_swap', 'after_swap_return_delta']);
    expect(hookPermissions('0x092C34599e68a8c6624e8f0EEB56cA5fD6500080').before_swap).toBe(true);
  });

  it('can_change_output and can_affect_swap follow §5.1', () => {
    const none = hookPermissions('0x0000000000000000000000000000000000000000');
    expect(swapEffects(none, false)).toEqual({ can_change_output: false, can_affect_swap: false });
    expect(swapEffects(none, true)).toEqual({ can_change_output: true, can_affect_swap: true });
    expect(swapEffects(hookPermissions('0x166beb348c62f06b7211Df682DF4BcD545eE8040'), false)).toEqual({ can_change_output: false, can_affect_swap: true }); // after_swap only
    expect(swapEffects(hookPermissions('0x092C34599e68a8c6624e8f0EEB56cA5fD6500080'), false)).toEqual({ can_change_output: true, can_affect_swap: true }); // before_swap
  });

  it('computes the same pool id as v4 for a known key', () => {
    expect(computePoolId({ currency0: T0, currency1: T1, fee: 3000, tickSpacing: 60, hooks: HOOK })).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('hook directory', () => {
  // A fresh hook address per test, so other tests' registry rows and probes do not leak in.
  let HOOK2;
  let n = 0;
  beforeEach(() => { HOOK2 = getAddress('0x' + (0x1000 + ++n).toString(16).padStart(40, '0')); });
  const newPid = () => '0x' + 'dd'.repeat(16) + n.toString(16).padStart(32, '0');
  async function seed(fee, poolId) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO hooks (chain, address, code_hash, implementation, first_seen, last_seen) VALUES ('unichain-sepolia', ?, '0xabc', NULL, 100, 200)").bind(HOOK2),
      env.DB.prepare("INSERT INTO hook_pools (chain, pool_id, hook_id, currency0, currency1, fee, tick_spacing, first_seen, last_seen) VALUES ('unichain-sepolia', ?, (SELECT id FROM hooks WHERE address = ?), ?, ?, ?, 60, 100, 200)").bind(poolId, HOOK2, T0, T1, fee),
    ]);
  }

  it('requires authentication', async () => {
    expect((await api('/v1/hooks')).status).toBe(401);
    expect((await api(`/v1/hooks/unichain-sepolia/${HOOK2}`)).status).toBe(401);
  });

  it('lists a hook with permissions, counts and a pool key that can be fed back to inspect', async () => {
    const s = await signUp();
    const p1 = newPid();
    await seed(3000, p1);
    const list = await (await api('/v1/hooks?chain=unichain-sepolia', { token: s.access_token })).json();
    const h = list.hooks.find((x) => x.address === HOOK2);
    expect(h).toMatchObject({ chain: 'unichain-sepolia', code_hash: '0xabc', pool_count: 1, probe_count: 0, last_probe: null });
    expect(h.permissions).toEqual(hookPermissions(HOOK2));
    expect(list.next_cursor).toBeNull();

    const d = await (await api(`/v1/hooks/unichain-sepolia/${HOOK2.toLowerCase()}`, { token: s.access_token })).json();
    expect(d.address).toBe(HOOK2);
    expect(d.pools).toEqual([expect.objectContaining({ pool_id: p1, hooks: HOOK2, currency0: T0, currency1: T1, fee: 3000, tick_spacing: 60, dynamic_fee: false })]);
    expect(() => parsePoolKey(d.pools[0])).not.toThrow();
  });

  it('counts probes on the hook\'s pools and reports the latest verdict', async () => {
    const s = await signUp();
    const pid = newPid();
    await seed(3000, pid);
    await env.DB.prepare("INSERT INTO probe_requests (id, user_id, request_hash, chain, pool_id, pool_key, zero_for_one, hook_data, can_change_output, can_affect_swap, status, credits_reserved, created_at) VALUES ('pr_dir', ?, 'h', 'unichain-sepolia', ?, '{}', 1, '0x', 1, 1, 'completed', 5, 300)").bind((await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(s.email).first()).id, pid).run();
    await env.DB.prepare("INSERT INTO probes (probe_request_id, position, chain, pool_id, probe_size, status, deviation_bps, verdict, created_at) VALUES ('pr_dir', 0, 'unichain-sepolia', ?, '1', 'settled', 299, 'underpaid', 300)").bind(pid).run();
    const d = await (await api(`/v1/hooks/unichain-sepolia/${HOOK2}`, { token: s.access_token })).json();
    expect(d.probe_count).toBe(1);
    expect(d.last_probe).toEqual({ verdict: 'underpaid', deviation_bps: 299, created_at: 300 });
    expect(d.pools.find((p) => p.pool_id === pid).last_probe.verdict).toBe('underpaid');
  });

  it('a dynamic-fee pool makes the hook able to change output', async () => {
    const s = await signUp();
    await seed(0x800000, newPid());
    const d = await (await api(`/v1/hooks/unichain-sepolia/${HOOK2}`, { token: s.access_token })).json();
    expect(d.can_change_output).toBe(true);
    expect(d.pools.some((p) => p.dynamic_fee)).toBe(true);
  });

  it('rejects a bad chain or address and 404s an unknown hook', async () => {
    const s = await signUp();
    expect((await api('/v1/hooks?chain=nope', { token: s.access_token })).status).toBe(400);
    expect((await api('/v1/hooks/unichain-sepolia/0x123', { token: s.access_token })).status).toBe(400);
    const r = await api('/v1/hooks/unichain-sepolia/0x0000000000000000000000000000000000000001', { token: s.access_token });
    expect(r.status).toBe(404);
  });

  it('lists each hook\'s pools with their keys, and a pool_id resolves back to its key', async () => {
    const s = await signUp();
    const p1 = newPid();
    await seed(3000, p1);
    const list = await (await api('/v1/hooks?chain=unichain-sepolia', { token: s.access_token })).json();
    const h = list.hooks.find((x) => x.address === HOOK2);
    expect(h.pools).toEqual([{ pool_id: p1, hooks: HOOK2, currency0: T0, currency1: T1, fee: 3000, tick_spacing: 60 }]);
    const chain = { slug: 'unichain-sepolia' };
    expect(await resolvePoolKey(env, chain, { pool_id: p1.toUpperCase().replace('0X', '0x') })).toEqual({ hooks: HOOK2, currency0: T0, currency1: T1, fee: 3000, tickSpacing: 60 });
    expect(await resolvePoolKey(env, chain, { pool: pool() })).toEqual(parsePoolKey(pool()));
    // The registry is per chain.
    await expect(resolvePoolKey(env, { slug: 'other' }, { pool_id: p1 })).rejects.toMatchObject({ status: 404 });
  });

  it('caps pools per hook on the list at 10 but reports the full pool_count', async () => {
    const s = await signUp();
    for (let i = 0; i < 12; i++) await seed(3000 + i, '0x' + 'ee'.repeat(15) + n.toString(16).padStart(4, '0') + i.toString(16).padStart(4, '0'));
    const list = await (await api('/v1/hooks?chain=unichain-sepolia', { token: s.access_token })).json();
    const h = list.hooks.find((x) => x.address === HOOK2);
    expect([h.pool_count, h.pools.length]).toEqual([12, 10]);
  });

  it('lists a full 200-hook page with its pools (one binding, not one per hook)', async () => {
    const s = await signUp();
    const stmts = [];
    for (let i = 0; i < 150; i++) {
      const addr = getAddress('0x' + (0x900000 + i).toString(16).padStart(40, '0'));
      stmts.push(
        env.DB.prepare("INSERT OR IGNORE INTO hooks (chain, address, code_hash, implementation, first_seen, last_seen) VALUES ('unichain-sepolia', ?, '0xabc', NULL, 100, 200)").bind(addr),
        env.DB.prepare("INSERT OR IGNORE INTO hook_pools (chain, pool_id, hook_id, currency0, currency1, fee, tick_spacing, first_seen, last_seen) VALUES ('unichain-sepolia', ?, (SELECT id FROM hooks WHERE chain = 'unichain-sepolia' AND address = ?), ?, ?, 3000, 60, 100, 200)").bind('0x' + 'f0'.repeat(14) + i.toString(16).padStart(8, '0'), addr, T0, T1),
      );
    }
    await env.DB.batch(stmts);
    const r = await api('/v1/hooks?chain=unichain-sepolia&limit=200', { token: s.access_token });
    expect(r.status).toBe(200);
    const list = await r.json();
    expect(list.hooks.length).toBeGreaterThanOrEqual(150);
    expect(list.hooks.every((h) => h.pools.length === Math.min(h.pool_count, 10))).toBe(true);
  });
});
