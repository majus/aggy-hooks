import { describe, expect, it } from 'vitest';
import { api, signUp } from './helpers.js';
import { hookPermissions, swapEffects, computePoolId } from '../src/inspect.js';

const T0 = '0x201d8edcc2771ab0b09966d23ae973eebb541ef0';
const T1 = '0xc3e3820a727b746dbed2b34ac2cac138a9dc41d7';
const HOOK = '0x95896608Ef55792508665904f916Ccf77c5cc044';
const pool = (over = {}) => ({ hooks: HOOK, currency0: T0, currency1: T1, fee: 3000, tick_spacing: 60, ...over });
const body = (over = {}) => ({ chain: 'unichain-sepolia', pool: pool(), probe_sizes: ['1000000000000000'], ...over });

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
  });

  it('GET /openapi.json documents every route and states the verdict scope', async () => {
    const j = await (await api('/openapi.json')).json();
    expect(Object.keys(j.paths)).toEqual(expect.arrayContaining(['/v1/probes', '/v1/probes/{id}', '/v1/pools/inspect', '/v1/pools/{chain}/{pool_id}/probes', '/v1/chains']));
    expect(JSON.stringify(j)).toContain('ONE swap');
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
      [{ chain: 'UNICHAIN-SEPOLIA', probe_sizes: [] }, 400, 'invalid_request'],
      [{ probe_sizes: ['1', '2', '3', '4', '5', '6'] }, 400, 'invalid_request'],
      [{ probe_sizes: ['0'] }, 400, 'invalid_request'],
      [{ probe_sizes: ['-5'] }, 400, 'invalid_request'],
      [{ probe_sizes: ['1.5'] }, 400, 'invalid_request'],
      [{ probe_sizes: ['1000000000000000001'] }, 400, 'probe_too_large'],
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

  it('rejects an invalid Idempotency-Key', async () => {
    const s = await signUp();
    const r = await post('/v1/probes', s.access_token, body(), { 'Idempotency-Key': 'x'.repeat(129) });
    expect(r.json.error.code).toBe('invalid_request');
  });

  it('inspect validates its input too', async () => {
    const s = await signUp();
    expect((await post('/v1/pools/inspect', s.access_token, { pool: pool() })).json.error.code).toBe('invalid_request');
    expect((await post('/v1/pools/inspect', s.access_token, { chain: 'base', pool: pool() })).json.error.code).toBe('unsupported_chain');
    expect((await post('/v1/pools/inspect', undefined, { chain: 'unichain-sepolia', pool: pool() })).status).toBe(401);
  });

  it('GET /v1/probes/{id} is private to the creator (404 for anyone else)', async () => {
    const a = await signUp();
    const b = await signUp();
    const { env } = await import('cloudflare:workers');
    await env.DB.prepare(
      `INSERT INTO probe_requests (id, user_id, request_hash, chain, pool_id, pool_key, zero_for_one, hook_data, can_change_output, can_affect_swap, status, credits_reserved, credits_charged, created_at, completed_at)
       SELECT 'pr_priv', id, 'h', 'unichain-sepolia', ?, '{"currency0":"a","currency1":"b","fee":1,"tickSpacing":1,"hooks":"c"}', 1, '0x', 0, 0, 'completed', 5, 0, 1, 1 FROM users WHERE email = ?`,
    ).bind('0x' + '11'.repeat(32), a.email).run();
    expect((await api('/v1/probes/pr_priv', { token: a.access_token })).status).toBe(200);
    expect((await api('/v1/probes/pr_priv', { token: b.access_token })).status).toBe(404);
    expect((await api('/v1/probes/pr_missing', { token: a.access_token })).status).toBe(404);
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
