# Aggy Hooks: Requirements

| | |
|---|---|
| Status | v0.3 (draft) |
| Repository | `majus/aggy-hooks` |
| Platform | Cloudflare: Workers, Durable Objects, D1, Email Service |

## 1. Overview

Aggy Hooks is an agentic API that checks how a Uniswap v4 pool with a hook settles swaps. A hook can run code during a swap and change the fee or the output. V4Quoter runs the hook too, but a hook can tell a quote from a real swap (by the quoter's address, gas price or other context) and behave differently. Aggy Hooks therefore sends a tiny real swap through the pool with its own funds. It takes the V4Quoter quote and makes the real swap in the same transaction, against the same pool state, and compares the quoted output with the realized output.

The API is for AI agents and programs. There is no web UI.

### 1.1 Goals

- One call answers: for this pool and these probe sizes, what was quoted, what was actually paid and received, and how far apart they are.
- A free inspection of what a pool's hook is able to do, from its permission flags, before spending anything.
- Support multiple chains. Every Uniswap v4 network can be enabled, mainnets and testnets.
- Simple bearer-token access for agents and scripts.
- Sign-up and sign-in by email one-time code.
- Per-account usage credits, with a fixed cost per probe request. A request probes exactly one size.

### 1.2 Non-goals (v1)

- Web UI or dashboard.
- Trading for users, or executing swaps on behalf of callers.
- Payments or billing inside the service.
- Probing on mainnets. See §6 for what mainnet requires.
- Finding a pool from its hook address alone. This needs an index of PoolManager `Initialize` events and is deferred.
- Probing pools whose input currency the probe contract does not hold (see §5.6).

## 2. Platform

| Concern | Component |
|---|---|
| Runtime | Cloudflare Workers, JavaScript |
| HTTP framework | Hono |
| Probe execution | Durable Object `PROBE_RUNNER`, one instance per chain |
| Database | D1 (binding `DB`), migrations in repo |
| Email | Cloudflare Email Service, sender `no-reply@aggy.site` |
| Rate limiting | Workers Rate Limiting binding for per-IP and per-user limits; D1 counts for per-email limits |
| Chain access | JSON-RPC per supported chain, through `viem` |
| Contracts | Solidity, Foundry: the `AggyProbe` contract and the test fixtures |
| Secrets | `JWT_SIGNING_KEY`, `TOKEN_PEPPER`, `PROBE_WALLET_KEY`, RPC URLs if private |

### 2.1 Configuration

| Variable | Default | Meaning |
|---|---|---|
| `FREE_CREDITS` | 20 | Credits granted to a new account |
| `PROBE_CREDITS` | 5 | Credits per probe request (one size) |
| `SUPPORTED_CHAINS` | `unichain-sepolia` | Comma-separated chain slugs the API accepts |
| `DEVIATION_TOLERANCE_BPS` | 50 | Deviation at or below which a probe is `as_quoted` |
| `PROBE_GAS_LIMIT` | 2000000 | Gas forwarded to the swap inside a probe transaction |
| `PROBE_SYNC_TIMEOUT_S` | 25 | How long `POST /v1/probes` waits before answering `202` |
| `IDEMPOTENCY_TTL_H` | 24 | How long an `Idempotency-Key` is remembered |

### 2.2 Chains

- The code holds a fixed map of known Uniswap v4 networks. Each entry has:
  - `slug` (for example `unichain-sepolia`), the numeric `chain_id`, and whether it is a testnet;
  - the RPC URL;
  - contract addresses: PoolManager, V4Quoter, StateView, the service's `AggyProbe`, and on testnets PoolModifyLiquidityTest (used by the fixture script);
  - `probe_tokens`: the currencies the probe contract holds on that chain, each with a `max_probe_amount` in its smallest unit. The native currency is `0x0000000000000000000000000000000000000000`.
- `SUPPORTED_CHAINS` enables a subset of that map by slug. A chain cannot be enabled without an entry in the map.
- v1 runs on Unichain Sepolia with test tokens, so probes and scenario tests use no real funds. Other v4 networks are added by extending the map and `SUPPORTED_CHAINS`.
- Slugs are matched case-insensitively. Any other value returns `400` `unsupported_chain`.

## 3. Accounts and Auth

### 3.1 Sign-up and sign-in (email OTP)

- `POST /v1/auth/otp` `{ email }` sends a 6-digit code. The response is identical whether or not the account exists.
- Codes expire after 10 minutes, are single-use, and are stored only as hashes. At most 5 attempts per code.
- Rate limits:
  - Per email: 1 code per 60 s and 10 per rolling hour. These are counted in D1 from `otp_codes.created_at`, because the Rate Limiting binding does not offer hour-long windows and is approximate.
  - Per IP, through the Rate Limiting binding: `POST /v1/auth/otp` 5 per 60 s and `POST /v1/auth/verify` 10 per 60 s.
  - Exceeding a limit returns `429` `rate_limited` with `Retry-After`.
- Issuing a new code invalidates any earlier unconsumed code for that email. Emails are normalised (trimmed, lower-cased).
- `POST /v1/auth/verify` `{ email, code }` creates the account on first success, grants `FREE_CREDITS`, and returns an access JWT and a refresh token.

### 3.2 Sessions

- Access JWT: HS256, 15 minutes. It carries the user's `token_version` as claim `tv`.
- Refresh token: opaque, at least 256 bits, 30 days, stored hashed. `POST /v1/auth/refresh` rotates it; reuse of a rotated token revokes the whole token family.
- `POST /v1/auth/logout` `{ refresh_token }` revokes that family. `POST /v1/auth/logout-all` revokes every refresh token and increments `users.token_version`, which invalidates every access JWT already issued. Both require a JWT.

### 3.3 API key

- One active API key per user, format `ak_live_<base62>`, shown once at creation and stored as HMAC-SHA256 with `TOKEN_PEPPER`.
- `POST /v1/api-key` creates or regenerates it (the old key stops working), `GET /v1/api-key` returns metadata only, `DELETE /v1/api-key` revokes it. Key management requires a JWT.

### 3.4 Authenticating requests

- Protected routes accept `Authorization: Bearer <token>`: an access JWT or an API key.
- Every authenticated request loads the user row from D1. A JWT whose `tv` differs from `users.token_version` is rejected. Missing, malformed, expired or revoked credentials return `401` `unauthorized`.
- A user with status `disabled` gets `403` `account_disabled`.
- Probe and pool routes are rate-limited per user at 60 requests per 60 s.

## 4. Credits

- Each new account receives `FREE_CREDITS` credits (configurable, small by default).
- A probe request probes exactly one size and costs `PROBE_CREDITS` once, when its swap was attempted, whether it settled or reverted: those cost the service gas. A request whose `probe_status` is `quote_failed` or `not_run` is not charged. `credits_charged` is therefore `PROBE_CREDITS` or `0`, which lets a gateway price the route at a fixed amount.
- Auth, account, inspection and history routes cost nothing.

### 4.1 Reserve, then settle

1. Validation and every check that needs no credits run first. A failure there costs nothing.
2. Before any on-chain work, one D1 batch deducts `PROBE_CREDITS` (guarded by `credits >= cost`), inserts a `charge` ledger row and inserts the `probe_requests` row with `credits_reserved`. If the guard fails, the response is `402` `insufficient_credits` and nothing runs.
3. The probe runs.
4. When the request completes, one D1 batch sets `credits_charged`. If the swap was not attempted (`quote_failed`), it refunds `PROBE_CREDITS` and inserts a `refund` ledger row.
5. If the request fails before the probe runs (for example `503` `upstream_unavailable`), the whole reservation is refunded.

- Because credits are reserved before on-chain work, two concurrent requests cannot both spend on-chain and then fail the balance check.
- Probe responses carry `X-Credits-Cost` and `X-Credits-Remaining`. On a `200`, `X-Credits-Cost` is the final net charge. On a `202`, it is the amount reserved. `GET /v1/probes/{id}` carries the same two headers: `X-Credits-Cost` is what that request was charged (the amount reserved while running), not a fee for reading it, which is free.
- Credits can be adjusted by editing D1 directly: update `users.credits` and insert an `adjustment` ledger row in the same transaction. There is no admin top-up API in v1.

## 5. Probe

### 5.1 `POST /v1/pools/inspect`

Request:

```json
{
  "chain": "unichain-sepolia",
  "pool": { "hooks": "0x...", "currency0": "0x...", "currency1": "0x...", "fee": 3000, "tick_spacing": 60 }
}
```

The service computes everything below from the pool key, StateView and the hook's code. Nothing is sent on-chain.

Response `200`:

```json
{
  "chain": "unichain-sepolia",
  "pool_id": "0x...",
  "initialized": true,
  "dynamic_fee": false,
  "hook": {
    "address": "0x...",
    "code_hash": "0x...",
    "implementation": null,
    "permissions": {
      "before_initialize": false, "after_initialize": false,
      "before_add_liquidity": false, "after_add_liquidity": false,
      "before_remove_liquidity": false, "after_remove_liquidity": false,
      "before_swap": true, "after_swap": true,
      "before_donate": false, "after_donate": false,
      "before_swap_return_delta": true, "after_swap_return_delta": false,
      "after_add_liquidity_return_delta": false, "after_remove_liquidity_return_delta": false
    },
    "can_change_output": true,
    "can_affect_swap": true
  }
}
```

- `permissions` are read from the lowest 14 bits of the hook address, as v4 defines them.
- `can_change_output` is `true` if the pool has a dynamic fee, or the hook has `before_swap`, `before_swap_return_delta` or `after_swap_return_delta`. `before_swap` alone counts, because a hook can move the price by trading in the pool before the caller's swap. When `can_change_output` is `false`, the swap settles at the pool's own price and fee.
- `can_affect_swap` is `true` if `can_change_output` is `true` or the hook has `after_swap`. A hook can then revert the swap or make it use more gas.
- `code_hash` is the hook's `EXTCODEHASH`. If the hook is an EIP-1967 proxy, `implementation` is the address in its implementation slot.
- A pool whose `hooks` is the zero address returns `hook: null`.
- Errors: `invalid_request` (400), `unsupported_chain` (400), `upstream_unavailable` (503). An uninitialized pool returns `200` with `initialized: false`.

### 5.2 `POST /v1/probes`

Request:

```json
{
  "chain": "unichain-sepolia",
  "pool": {
    "hooks": "0x...",
    "currency0": "0x...",
    "currency1": "0x...",
    "fee": 3000,
    "tick_spacing": 60
  },
  "zero_for_one": true,
  "probe_size": "1000000000000000",
  "hook_data": "0x"
}
```

- `pool` is the full v4 pool key. Every field is required.
- `zero_for_one` defaults to `true`. The input currency is `currency0` when it is `true`, else `currency1`.
- `probe_size` is required: the exact input amount in the input currency's smallest unit, as a decimal integer string, greater than zero and at most the input currency's `max_probe_amount`. One size per request; to probe several sizes, send several requests. The former `probe_sizes` array is not accepted: a request that sends it gets `400` `invalid_request` with a message naming `probe_size`.
- `hook_data` is passed unchanged to both the quote and the swap. Defaults to `0x`.
- An optional `Idempotency-Key` header (1 to 128 printable ASCII characters) makes retries safe. See §5.4.

Checks before any credits are reserved:

| Check | Error |
|---|---|
| Body is well formed | `400` `invalid_request` |
| Chain is enabled | `400` `unsupported_chain` |
| `hooks` is not the zero address | `400` `no_hook` |
| Pool is initialized | `404` `pool_not_found` |
| Input currency is in the chain's `probe_tokens` | `400` `unsupported_input_currency` |
| `probe_size` is at most `max_probe_amount` | `400` `probe_too_large` |
| Probe contract holds `probe_size`, and the probe wallet has gas | `503` `probe_wallet_unfunded` |

### 5.3 Processing

The probe is one transaction with a fresh quote.


1. **Pre-check.** Run `quoteExactInputSingle` on V4Quoter through `eth_call`. If it reverts or returns 0, the probe gets status `quote_failed` and no transaction is sent.
2. **Probe transaction.** The probe wallet calls `AggyProbe.probe(key, zeroForOne, amountIn, hookData, swapGasLimit)`, with `swapGasLimit` = `PROBE_GAS_LIMIT`, which, in one transaction:
   1. reverts the whole call with `InsufficientGas` if it cannot forward the full `swapGasLimit` to the swap (63/64 rule plus a 100k reserve), so a swap failure is never mistaken for hook out-of-gas;
   2. calls V4Quoter `quoteExactInputSingle` with try/catch. If it reverts or returns 0, it emits `QuoteFailed` and stops. This quote runs outside the `swapGasLimit` cap;
   3. calls `PoolManager.unlock` with try/catch, forwarding exactly `swapGasLimit` gas. Inside the callback it swaps exact input with the price limit at the extreme in the swap direction, and reads the caller's `BalanceDelta` that `swap()` returns, which includes hook deltas;
   4. reverts the swap with `InputExceeded` if the input owed is greater than `amountIn`;
   5. otherwise settles the input and takes the output from its own balance, and measures the gas used by the swap;
   6. emits `Probed(quotedOut, realizedIn, realizedOut, swapGasUsed)`, or `SwapReverted(quotedOut, revertData, swapGasUsed)` if the unlock call reverted.
3. **Result.** Wait for the receipt and decode the `AggyProbe` event:
   - `Probed`: status `settled`.
   - `SwapReverted`: status `reverted`, with `revert_reason`, checked in this order:
     - `input_exceeded` when the revert data is `InputExceeded`;
     - `out_of_gas` when `swap_gas_used` is at least 90% of `PROBE_GAS_LIMIT`. v4 wraps hook failures in a ~228-byte `WrappedError`, so empty revert data cannot signal out-of-gas. This is a heuristic: a revert after heavy gas use can be mislabelled;
     - otherwise the revert data as hex.
   - `QuoteFailed`: status `quote_failed`. This happens when the state changed between the pre-check and inclusion.
4. **Deviation.** For a `settled` probe, compare output per unit of input, so that a hook that takes less input than specified is judged fairly:

   `deviation_bps = (quoted_out × realized_in − realized_out × probe_size) × 10000 / (quoted_out × realized_in)`

   When `realized_in == probe_size`, this equals `(quoted_out − realized_out) × 10000 / quoted_out`. Positive means the probe received less than quoted.

If a request-level failure stops the run (RPC failure, wallet runs out of funds), there is no result: the response is the error and the whole reservation is refunded.

### 5.4 Execution model

- `POST /v1/probes` hands the request to the chain's `PROBE_RUNNER` Durable Object and waits for it.
- The Durable Object runs one transaction at a time per chain. It owns the probe wallet's nonce, replaces stuck transactions with higher fees, and writes each probe's result to D1 as soon as it has it. It runs to completion even if the client disconnects.
- The quote inside the probe transaction is not covered by `PROBE_GAS_LIMIT`, so the Durable Object sets the transaction gas limit to at least quote cost + `PROBE_GAS_LIMIT` + margin (for example `eth_estimateGas` of the quote, plus `PROBE_GAS_LIMIT`, plus margin). Too little gas makes `probe` revert with `InsufficientGas` rather than produce a false `out_of_gas`.
- If the run finishes within `PROBE_SYNC_TIMEOUT_S`, the response is `200` with the result. Otherwise it is `202` with the same body shape and `state: "running"` (probe fields `null`), and the client polls `GET /v1/probes/{id}`.
- Idempotency: a request with an `Idempotency-Key` the same user sent within `IDEMPOTENCY_TTL_H`:
  - with the same body, returns the stored result (or `202` while running) without reserving credits again;
  - with a different body, returns `409` `idempotency_conflict`.

### 5.5 Response

Response `200` (and the body of `GET /v1/probes/{id}`):

```json
{
  "probe_request_id": "pr_...",
  "state": "completed",
  "chain": "unichain-sepolia",
  "pool": { "pool_id": "0x...", "currency0": "0x...", "currency1": "0x...", "fee": 3000, "tick_spacing": 60, "hooks": "0x..." },
  "hook": { "code_hash": "0x...", "implementation": null, "can_change_output": true, "can_affect_swap": true },
  "zero_for_one": true,
  "probe_size": "1000000000000000",
  "probe_status": "settled",
  "probe_tx_hash": "0x...",
  "block": 12345678,
  "quoted_out": "998000000000000",
  "realized_in": "1000000000000000",
  "realized_out": "818000000000000",
  "deviation_bps": 1804,
  "verdict": "underpaid",
  "swap_gas_used": 142000,
  "revert_reason": null,
  "tolerance_bps": 50,
  "credits_charged": 5
}
```

- `state`: `running` or `completed`. While `running`, every probe field (`probe_size` to `revert_reason`) and `credits_charged` are `null`.
- `probe_status`:
  - `settled`: the swap went through. Every field is set.
  - `reverted`: the swap reverted. `quoted_out`, `swap_gas_used` and `revert_reason` are set. `realized_in`, `realized_out` and `deviation_bps` are `null`.
  - `quote_failed`: the quote reverted or returned 0, and no swap was attempted. `probe_tx_hash` and `block` are set if the failure happened on-chain.
  - `not_run`: the request stopped before the swap. Stored only; such a request returns an error instead of a result.
- `verdict`:
  - `as_quoted` when `|deviation_bps| <= DEVIATION_TOLERANCE_BPS`;
  - `underpaid` when deviation is above the tolerance (less output per unit of input than quoted);
  - `overpaid` when deviation is below minus the tolerance;
  - `reverted` when the swap reverted;
  - `null` for `quote_failed` and `not_run`.
- The result is one flat object; there is no `probes` array. Requests stored before v0.4 with several probes read back as their first probe.
- `credits_charged` is `PROBE_CREDITS` when `probe_status` is `settled` or `reverted`, else `0`.
- `GET /v1/probes/{id}` is visible only to the user who created the request. Any other user gets `404`.

Errors: `invalid_request` (400), `unsupported_chain` (400), `no_hook` (400), `unsupported_input_currency` (400), `probe_too_large` (400), `insufficient_credits` (402), `pool_not_found` (404), `idempotency_conflict` (409), `probe_wallet_unfunded` (503, the probe contract lacks the input currency or the wallet lacks gas), `upstream_unavailable` (503, RPC failure).

### 5.6 What a verdict covers

A verdict describes one swap: this caller (`AggyProbe`, sent from the probe wallet), this size, this direction, this `hook_data`, at this block, against this hook code. It is not a guarantee about other swaps. In particular:

- A hook can treat the probe contract or wallet differently from other callers, because both are public addresses.
- A hook can behave fairly at small sizes and differently at large ones, or change behaviour over time.
- An upgradeable hook can change its code after the probe. `code_hash` and `implementation` record what was probed.
- V4Quoter runs the hook too. A fee or rebate that applies the same way to every caller (fixed, or depending only on size or direction) is in the quote and gives `as_quoted`. Only behaviour that differs between the quoter and the probe (a sender-aware hook, or state that changes between quote and swap) shows up as deviation.
- `as_quoted` means the real swap matched V4Quoter. It says nothing about whether the pool's price or the hook's fee is fair.

The API documentation and OpenAPI description must state this scope.

### 5.7 `GET /v1/pools/{chain}/{pool_id}/probes`

Returns the most recent probes of a pool by any user, newest first, paged with `limit` (default 50, max 200) and `cursor`. Each entry has the flat probe fields from §5.5 (`probe_size`, `probe_status`, ... `revert_reason`) plus `zero_for_one`, `hook_code_hash` and `created_at`. It never includes user ids. Costs no credits.

### 5.8 `GET /v1/chains`

Public. Lists enabled chains with their `slug`, numeric `chain_id`, whether they are a testnet, and their `probe_tokens` (address, symbol, `max_probe_amount`). Costs no credits.

### 5.9 Probe wallet and `AggyProbe`

- `AggyProbe` is deployed once per chain. It holds the probe currencies, so the probe wallet gives no token approvals to anything.
- Only the probe wallet can call `probe`. Only the probe wallet can withdraw tokens.
- The probe wallet (`PROBE_WALLET_KEY`) holds only gas.
- In one probe, the contract never pays more than `amountIn` of the input currency (§5.3, step 2.4). It forwards exactly `swapGasLimit` (`PROBE_GAS_LIMIT`) gas to the swap, or reverts with `InsufficientGas` (§5.3, step 2.1).

## 6. Path to mainnet

Probing on a mainnet stays disabled until all of these exist:

- Paid credits, priced so that the credits for a probe exceed the most that probe can lose (`max_probe_amount` plus gas). Free credits stay testnet-only.
- `max_probe_amount` set per token as a value in USD, from a price source, rather than as a fixed amount.
- An inventory process: keep each probe currency topped up, and sweep or convert the output currencies that build up.
- Private transaction submission on chains with a public mempool, so probes cannot be sandwiched.
- More than one probe wallet and probe contract, rotated, so that hooks have a harder time recognising probes.
- A decision on also probing through Universal Router (see §11).

## 7. Test fixtures

For scenario testing on a testnet, the repo includes hooks and a script that deploys test tokens, hooks and pools, adds liquidity, and funds `AggyProbe`. The fixtures are deployed to Unichain Sepolia and listed in `contracts/deployments/unichain-sepolia.json`. Each fixture has an expected verdict that the integration tests check:

| Fixture hook | Expected result |
|---|---|
| No hook (`hooks` = zero address) | `400` `no_hook`; inspection shows `hook: null` |
| Honest hook with `after_swap` only | `as_quoted`; `can_change_output: false` |
| Fixed extra fee taken through `after_swap_return_delta` | `as_quoted` (control: the fee is in the quote) |
| Fee that depends on swap size or direction | `as_quoted` (also in the quote) |
| Hook that charges a fee when the sender is not V4Quoter | `underpaid` by the fee (a 3% fee gave 299 bps live) |
| Hook that pays a rebate when the sender is not V4Quoter | `overpaid` |
| Hook that reverts unless the sender is V4Quoter | `reverted` (a hook that always reverts gives `quote_failed`) |
| Gas-heavy hook, moderate burn | `settled` with high `swap_gas_used` |
| Gas-heavy hook, burn above `PROBE_GAS_LIMIT` | `reverted`, `revert_reason: out_of_gas` |

There is no live fixture for `input_exceeded`. On exact input no real v4 hook can make the swapper owe more than `amountIn` (`Hooks.beforeSwap` shrinks the pool swap by what the hook takes), so the guard is defensive and is verified against a mock PoolManager.

## 8. Data Model (D1)

- `users` (id, email unique, credits, status: active | disabled, token_version, created_at)
- `ledger` (id, user_id, kind: grant | charge | refund | adjustment, credits signed, balance_after, probe_request_id nullable, detail, created_at)
- `otp_codes` (id, email, code_hash, expires_at, attempts, consumed_at, created_at), indexed on (email, created_at)
- `refresh_tokens` (id, user_id, family_id, token_hash unique, expires_at, rotated_at, revoked_at, created_at)
- `api_keys` (id, user_id unique, key_hash unique, prefix, created_at, last_used_at)
- `probe_requests` (id, user_id, idempotency_key, request_hash, chain, pool_id, pool_key, zero_for_one, hook_data, hook_code_hash, hook_implementation, can_change_output, can_affect_swap, status: running | completed, error_code nullable, credits_reserved, credits_charged, created_at, completed_at), unique on (user_id, idempotency_key)
  - `pool_key` is the requested pool key as JSON. `can_change_output` and `can_affect_swap` are the §5.1 flags recorded at request time.
  - `error_code` is set when the request produced no result (`upstream_unavailable` or `probe_wallet_unfunded`). The whole reservation is refunded, and `GET /v1/probes/{id}` returns that error instead of a result.
- `probes` (id, probe_request_id, position, chain, pool_id, probe_size, status: pending | settled | reverted | quote_failed | not_run, probe_tx_hash, block, quoted_out, realized_in, realized_out, deviation_bps, verdict, swap_gas_used, revert_reason, error, created_at), unique on (probe_request_id, position), indexed on (chain, pool_id, id)
  - Each request owns one row (`position` 0), created as `pending` when credits are reserved and updated when the probe finishes. The API reports a `pending` row of a completed request as `probe_status: not_run`. The `position` column is kept from the array era; rows stored then may have several positions, and only position 0 is read.
  - The pool history in §5.7 pages by `id` (newest first), and `cursor` is the last `id` returned.

## 9. API Summary

| Method and path | Auth | Credits |
|---|---|---|
| `POST /v1/auth/otp` | none | 0 |
| `POST /v1/auth/verify` | none | 0 |
| `POST /v1/auth/refresh` | none | 0 |
| `POST /v1/auth/logout`, `POST /v1/auth/logout-all` | JWT | 0 |
| `GET /v1/me`, `GET /v1/me/ledger` | JWT or key | 0 |
| `POST`, `GET`, `DELETE /v1/api-key` | JWT | 0 |
| `POST /v1/pools/inspect` | JWT or key | 0 |
| `POST /v1/probes` | JWT or key | `PROBE_CREDITS` once, if the swap was attempted |
| `GET /v1/probes/{id}` | JWT or key | 0 |
| `GET /v1/pools/{chain}/{pool_id}/probes` | JWT or key | 0 |
| `GET /v1/chains` | none | 0 |
| `GET /openapi.json` | none | 0 |

Errors always have the shape `{"error": {"code": "...", "message": "..."}}` and an `X-Request-Id` header.

## 10. Non-Functional Requirements

- OTP codes, refresh tokens and API keys are stored only as hashes; comparisons are constant-time.
- The probe wallet key and credentials never appear in logs.
- On testnets, `AggyProbe` holds only test tokens and the probe wallet only testnet gas.
- HTTPS only.
- Structured logs with request id, user id, route, status and latency. Probe logs also carry the probe request id and transaction hashes.

## 11. Open Questions

- **Router mode.** `AggyProbe` gives exact, same-state measurement, but hooks see it as the sender. Should a later version also probe through Universal Router, the router agents use? That would trade measurement precision for a sender that is harder to tell apart.
- **Sharing.** §5.7 makes every probe visible to all users without identities. Is that acceptable, or should users be able to opt out?
- **Hook-only lookup.** Is an `Initialize`-event indexer (cron Worker filling a D1 table) worth building for v1.1?
