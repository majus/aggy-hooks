const err = (description) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});
const json = (schema) => ({ 'application/json': { schema } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const secured = [{ bearer: [] }];

export const SCOPE_NOTE =
  'A verdict describes ONE swap: this caller (AggyProbe, sent from the probe wallet), this size, this direction, this hook_data, ' +
  'at this block, against this hook code. It is not a guarantee about other swaps. A hook can treat the probe contract or wallet ' +
  'differently from other callers because both are public addresses; it can behave fairly at small sizes and differently at large ' +
  'ones, or change over time; an upgradeable hook can change its code after the probe (code_hash and implementation record what was ' +
  'probed). V4Quoter runs the hook too, so a fee or rebate that applies identically to every caller is in the quote and gives ' +
  '`as_quoted`. `as_quoted` means the real swap matched V4Quoter; it says nothing about whether the pool price or the hook fee is fair.';

export const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'Aggy Hooks API',
    version: '0.5.0',
    description:
      'Checks how a Uniswap v4 pool with a hook settles swaps. A tiny real swap is sent through the pool, in the same transaction ' +
      'as a V4Quoter quote, and the quoted output is compared with the realized output.\n\n' + SCOPE_NOTE,
  },
  servers: [{ url: 'https://hooks.aggy.site' }],
  security: secured,
  paths: {
    '/v1/auth/otp': {
      post: {
        summary: 'Send a 6-digit sign-in code by email', security: [],
        requestBody: { required: true, content: json({ type: 'object', required: ['email'], properties: { email: { type: 'string', format: 'email' } } }) },
        responses: { 200: { description: 'Always the same response', content: json({ type: 'object', properties: { ok: { type: 'boolean' } } }) }, 400: err('invalid_request'), 429: err('rate_limited (Retry-After)') },
      },
    },
    '/v1/auth/verify': {
      post: {
        summary: 'Exchange a code for tokens; creates the account on first success and grants free credits', security: [],
        requestBody: { required: true, content: json({ type: 'object', required: ['email', 'code'], properties: { email: { type: 'string' }, code: { type: 'string', pattern: '^[0-9]{6}$' } } }) },
        responses: { 200: { description: 'Session', content: json(ref('Session')) }, 401: err('invalid_code'), 403: err('account_disabled'), 429: err('rate_limited') },
      },
    },
    '/v1/auth/refresh': {
      post: {
        summary: 'Rotate a refresh token. Reusing a rotated token revokes the whole family.', security: [],
        requestBody: { required: true, content: json({ type: 'object', required: ['refresh_token'], properties: { refresh_token: { type: 'string' } } }) },
        responses: { 200: { description: 'Session', content: json(ref('Session')) }, 401: err('unauthorized') },
      },
    },
    '/v1/auth/logout': {
      post: { summary: 'Revoke one refresh-token family (JWT only)', requestBody: { required: true, content: json({ type: 'object', required: ['refresh_token'], properties: { refresh_token: { type: 'string' } } }) }, responses: { 200: { description: 'ok' }, 401: err('unauthorized') } },
    },
    '/v1/auth/logout-all': {
      post: { summary: 'Revoke every refresh token and invalidate every access JWT (JWT only)', responses: { 200: { description: 'ok' }, 401: err('unauthorized') } },
    },
    '/v1/me': { get: { summary: 'Account and credit balance', responses: { 200: { description: 'Account' }, 401: err('unauthorized'), 403: err('account_disabled') } } },
    '/v1/me/ledger': {
      get: {
        summary: 'Credit ledger, newest first',
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } }, { name: 'cursor', in: 'query', schema: { type: 'string' } }],
        responses: { 200: { description: 'Entries and next_cursor' } },
      },
    },
    '/v1/api-key': {
      post: { summary: 'Create or regenerate the API key (shown once; JWT only)', responses: { 201: { description: 'api_key' } } },
      get: { summary: 'API key metadata (JWT only)', responses: { 200: { description: 'prefix, created_at, last_used_at' }, 404: err('no_api_key') } },
      delete: { summary: 'Revoke the API key (JWT only)', responses: { 200: { description: 'ok' } } },
    },
    '/v1/chains': {
      get: { summary: 'Enabled chains and the currencies the probe contract holds', security: [], responses: { 200: { description: 'chains' } } },
    },
    '/v1/pools/inspect': {
      post: {
        summary: 'Free: what the pool\'s hook is able to do, from its permission flags and code',
        description: 'Name the pool by `pool_id` (looked up in the hook directory) or by the full `pool` key; send exactly one. A pool_id the directory has not seen answers 404 not_found: send the full key once, which also adds the pool to the directory.',
        requestBody: { required: true, content: json(ref('PoolRef')) },
        responses: { 200: { description: 'Inspection', content: json(ref('Inspection')) }, 400: err('invalid_request | unsupported_chain'), 404: err('not_found (unknown pool_id)'), 503: err('upstream_unavailable') },
      },
    },
    '/v1/probes': {
      post: {
        summary: 'Probe a pool at one size: quote and swap for real in one transaction',
        description: 'One request probes exactly one size (probe_size). Costs PROBE_CREDITS (5) once if the swap was attempted (probe_status settled or reverted), otherwise 0; the price is fixed per request. X-Credits-Cost carries the charge. Answers 202 if the run takes longer than PROBE_SYNC_TIMEOUT_S; poll GET /v1/probes/{id}.\n\n' + SCOPE_NOTE,
        parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 128 } }],
        requestBody: { required: true, content: json(ref('ProbeRequest')) },
        responses: {
          200: { description: 'Result (headers X-Credits-Cost, X-Credits-Remaining)', content: json(ref('ProbeResult')) },
          202: { description: 'Still running: ProbeResult with state running and null probe fields (header X-Credits-Cost = amount reserved)', content: json(ref('ProbeResult')) },
          400: err('invalid_request | unsupported_chain | no_hook | unsupported_input_currency | probe_too_large'),
          402: err('insufficient_credits'), 404: err('pool_not_found (pool not initialized) | not_found (unknown pool_id)'), 409: err('idempotency_conflict'),
          503: err('probe_wallet_unfunded | upstream_unavailable'),
        },
      },
    },
    '/v1/probes/{id}': {
      get: { summary: 'A probe request (only its creator can see it). Costs no credits; headers X-Credits-Cost and X-Credits-Remaining once finished.', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Result', content: json(ref('ProbeResult')) }, 202: { description: 'Still running (same shape, state running)', content: json(ref('ProbeResult')) }, 404: err('not_found') } },
    },
    '/v1/pools/{chain}/{pool_id}/probes': {
      get: {
        summary: 'Most recent probes of a pool by any user (no user ids), newest first. Costs no credits.',
        parameters: [
          { name: 'chain', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'pool_id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
          { name: 'cursor', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'probes and next_cursor' } },
      },
    },
    '/v1/hooks': {
      get: {
        summary: 'Hook directory: hooks seen on initialized pools (by inspect or a probe), newest first. Free. Each hook lists its newest pools (pool_id plus pool key, at most 10; pool_count is the total), so a pool_id or key can be sent straight to /v1/pools/inspect and /v1/probes. GET /v1/hooks/{chain}/{address} pages through all of its pools.',
        parameters: [
          { name: 'chain', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
          { name: 'cursor', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'hooks (Hook) and next_cursor', content: json({ type: 'object', properties: { hooks: { type: 'array', items: ref('Hook') }, next_cursor: { type: ['string', 'null'] } } }) }, 400: err('unsupported_chain') },
      },
    },
    '/v1/hooks/{chain}/{address}': {
      get: {
        summary: 'One hook with its known pools. Each pool carries hooks, currency0, currency1, fee and tick_spacing, so it can be sent as `pool`, or just its `pool_id`, to /v1/pools/inspect and /v1/probes. Free.',
        parameters: [
          { name: 'chain', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'address', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', description: 'Most pools to return, newest first', schema: { type: 'integer', default: 50, maximum: 200 } },
        ],
        responses: { 200: { description: 'Hook plus pools', content: json(ref('Hook')) }, 400: err('invalid_request | unsupported_chain'), 404: err('not_found') },
      },
    },
  },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'Access JWT or API key (ak_live_...)' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
      Session: { type: 'object', properties: { access_token: { type: 'string' }, refresh_token: { type: 'string' }, token_type: { type: 'string' }, expires_in: { type: 'integer' } } },
      PoolKey: {
        type: 'object', required: ['hooks', 'currency0', 'currency1', 'fee', 'tick_spacing'],
        properties: { hooks: { type: 'string' }, currency0: { type: 'string' }, currency1: { type: 'string' }, fee: { type: 'integer' }, tick_spacing: { type: 'integer' } },
      },
      PoolRef: {
        type: 'object', required: ['chain'],
        description: 'Name the pool with exactly one of pool_id and pool.',
        properties: {
          chain: { type: 'string' },
          pool_id: { type: 'string', description: '32-byte hex pool id, from the hook directory. 404 not_found if the directory has not seen it.' },
          pool: ref('PoolKey'),
        },
        oneOf: [{ required: ['pool_id'] }, { required: ['pool'] }],
      },
      Inspection: {
        type: 'object',
        properties: {
          chain: { type: 'string' }, pool_id: { type: 'string' }, initialized: { type: 'boolean' }, dynamic_fee: { type: 'boolean' },
          hook: { type: ['object', 'null'], description: 'null when hooks is the zero address' },
        },
      },
      Hook: {
        type: 'object',
        description: 'A hook seen on at least one initialized pool. The directory only knows pools that inspect or a probe has touched; it is not an index of the chain.',
        properties: {
          chain: { type: 'string' }, address: { type: 'string' }, code_hash: { type: ['string', 'null'] }, implementation: { type: ['string', 'null'] },
          permissions: { type: 'object' }, can_change_output: { type: 'boolean' }, can_affect_swap: { type: 'boolean' },
          pool_count: { type: 'integer' }, probe_count: { type: 'integer' },
          last_probe: { type: ['object', 'null'], properties: { verdict: { type: ['string', 'null'] }, deviation_bps: { type: ['integer', 'null'] }, created_at: { type: 'integer' } } },
          first_seen: { type: 'integer' }, last_seen: { type: 'integer' },
          pools: { type: 'array', description: 'Newest pools: pool_id plus pool key (hooks, currency0, currency1, fee, tick_spacing). On the list route at most 10 per hook, on the single-hook route up to `limit`; the single-hook route adds dynamic_fee, probe_count, last_probe, first_seen and last_seen', items: { type: 'object' } },
        },
      },
      ProbeRequest: {
        type: 'object', required: ['chain'],
        description: 'Name the pool with exactly one of pool_id (a pool in the hook directory) and pool (the full key).',
        oneOf: [{ required: ['pool_id'] }, { required: ['pool'] }],
        properties: {
          chain: { type: 'string' }, pool_id: { type: 'string' }, pool: ref('PoolKey'), zero_for_one: { type: 'boolean', default: true },
          probe_size: { type: 'string', pattern: '^[0-9]+$', description: 'Exact input in the input currency\'s smallest unit: a decimal integer string, above 0 and at most the currency\'s max_probe_amount. Optional: when omitted, the input currency\'s default_probe_amount is used (1000000000000000 for the Unichain Sepolia test tokens); the response returns the size used in probe_size. One size per request; the former probe_sizes array is rejected with 400 invalid_request.', example: '1000000000000000' },
          hook_data: { type: 'string', default: '0x' },
        },
        example: {
          chain: 'unichain-sepolia',
          pool: { hooks: '0x95896608Ef55792508665904f916Ccf77c5cc044', currency0: '0x201d8edcc2771ab0b09966d23ae973eebb541ef0', currency1: '0xc3e3820a727b746dbed2b34ac2cac138a9dc41d7', fee: 3000, tick_spacing: 60 },
          zero_for_one: true, probe_size: '1000000000000000',
        },
      },
      ProbeResult: {
        type: 'object',
        description: 'One flat probe. While state is running, every probe field and credits_charged are null.',
        properties: {
          probe_request_id: { type: 'string' }, state: { enum: ['running', 'completed'] }, chain: { type: 'string' }, pool: { type: 'object' }, hook: { type: 'object' },
          zero_for_one: { type: 'boolean' }, tolerance_bps: { type: 'integer' },
          credits_charged: { type: ['integer', 'null'], description: 'PROBE_CREDITS if the swap was attempted (settled or reverted), else 0; null while running' },
          probe_size: { type: ['string', 'null'] },
          probe_status: { enum: ['settled', 'reverted', 'quote_failed', 'not_run', null] },
          probe_tx_hash: { type: ['string', 'null'] }, block: { type: ['integer', 'null'] },
          quoted_out: { type: ['string', 'null'] }, realized_in: { type: ['string', 'null'] }, realized_out: { type: ['string', 'null'] },
          deviation_bps: { type: ['integer', 'null'], description: 'positive: received less than quoted' },
          verdict: { enum: ['as_quoted', 'underpaid', 'overpaid', 'reverted', null] },
          swap_gas_used: { type: ['integer', 'null'] }, revert_reason: { type: ['string', 'null'], description: 'input_exceeded | out_of_gas | revert data hex' },
        },
        example: {
          probe_request_id: 'pr_C5QWLCpo6NFMHW1T1BQTa8', state: 'completed', chain: 'unichain-sepolia',
          pool: { pool_id: '0x...', currency0: '0x201d8edcc2771ab0b09966d23ae973eebb541ef0', currency1: '0xc3e3820a727b746dbed2b34ac2cac138a9dc41d7', fee: 3000, tick_spacing: 60, hooks: '0x95896608Ef55792508665904f916Ccf77c5cc044' },
          hook: { code_hash: '0x...', implementation: null, can_change_output: true, can_affect_swap: true },
          zero_for_one: true, probe_size: '1000000000000000', probe_status: 'settled', probe_tx_hash: '0x...', block: 69612257,
          quoted_out: '996999105392504', realized_in: '1000000000000000', realized_out: '967089132230729', deviation_bps: 299,
          verdict: 'underpaid', swap_gas_used: 92961, revert_reason: null, tolerance_bps: 50, credits_charged: 5,
        },
      },
    },
  },
};
