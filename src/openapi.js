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
    version: '0.3.0',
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
        requestBody: { required: true, content: json({ type: 'object', required: ['chain', 'pool'], properties: { chain: { type: 'string' }, pool: ref('PoolKey') } }) },
        responses: { 200: { description: 'Inspection', content: json(ref('Inspection')) }, 400: err('invalid_request | unsupported_chain'), 503: err('upstream_unavailable') },
      },
    },
    '/v1/probes': {
      post: {
        summary: 'Probe a pool: quote and swap for real in one transaction, per probe size',
        description: 'Costs PROBE_CREDITS per probe whose swap was attempted (settled or reverted). Answers 202 if the run takes longer than PROBE_SYNC_TIMEOUT_S; poll GET /v1/probes/{id}.\n\n' + SCOPE_NOTE,
        parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 128 } }],
        requestBody: { required: true, content: json(ref('ProbeRequest')) },
        responses: {
          200: { description: 'Result (headers X-Credits-Cost, X-Credits-Remaining)', content: json(ref('ProbeResult')) },
          202: { description: 'Still running', content: json({ type: 'object', properties: { probe_request_id: { type: 'string' }, status: { enum: ['running'] } } }) },
          400: err('invalid_request | unsupported_chain | no_hook | unsupported_input_currency | probe_too_large'),
          402: err('insufficient_credits'), 404: err('pool_not_found'), 409: err('idempotency_conflict'),
          503: err('probe_wallet_unfunded | upstream_unavailable'),
        },
      },
    },
    '/v1/probes/{id}': {
      get: { summary: 'A probe request (only its creator can see it)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Result', content: json(ref('ProbeResult')) }, 202: { description: 'Still running' }, 404: err('not_found') } },
    },
    '/v1/pools/{chain}/{pool_id}/probes': {
      get: {
        summary: 'Most recent probes of a pool by any user (no user ids), newest first',
        parameters: [
          { name: 'chain', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'pool_id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
          { name: 'cursor', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'probes and next_cursor' } },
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
      Inspection: {
        type: 'object',
        properties: {
          chain: { type: 'string' }, pool_id: { type: 'string' }, initialized: { type: 'boolean' }, dynamic_fee: { type: 'boolean' },
          hook: { type: ['object', 'null'], description: 'null when hooks is the zero address' },
        },
      },
      ProbeRequest: {
        type: 'object', required: ['chain', 'pool', 'probe_sizes'],
        properties: {
          chain: { type: 'string' }, pool: ref('PoolKey'), zero_for_one: { type: 'boolean', default: true },
          probe_sizes: { type: 'array', minItems: 1, items: { type: 'string', description: 'exact input in the input currency\'s smallest unit' } },
          hook_data: { type: 'string', default: '0x' },
        },
      },
      ProbeResult: {
        type: 'object',
        properties: {
          probe_request_id: { type: 'string' }, status: { enum: ['running', 'completed'] }, chain: { type: 'string' }, pool: { type: 'object' }, hook: { type: 'object' },
          zero_for_one: { type: 'boolean' }, tolerance_bps: { type: 'integer' }, credits_charged: { type: ['integer', 'null'] },
          probes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                probe_size: { type: 'string' }, status: { enum: ['settled', 'reverted', 'quote_failed', 'not_run'] },
                probe_tx_hash: { type: ['string', 'null'] }, block: { type: ['integer', 'null'] },
                quoted_out: { type: ['string', 'null'] }, realized_in: { type: ['string', 'null'] }, realized_out: { type: ['string', 'null'] },
                deviation_bps: { type: ['integer', 'null'], description: 'positive: received less than quoted' },
                verdict: { enum: ['as_quoted', 'underpaid', 'overpaid', 'reverted', null] },
                swap_gas_used: { type: ['integer', 'null'] }, revert_reason: { type: ['string', 'null'], description: 'input_exceeded | out_of_gas | revert data hex' },
              },
            },
          },
        },
      },
    },
  },
};
