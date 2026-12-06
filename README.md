# Aggy Hooks

An agentic API that checks how a Uniswap v4 pool with a hook really settles swaps.

A hook can run code during a swap and change the fee or the output. V4Quoter runs the hook too, but a hook can
tell a quote from a real swap (by the sender, gas price or other context) and behave differently. Aggy Hooks
therefore sends a tiny real swap through the pool from its own funds, in the **same transaction** as a V4Quoter
quote and against the **same pool state**, and reports how far the quoted output is from the realized output.

For AI agents and programs; there is no web UI. Spec: [docs/Requirements.md](docs/Requirements.md).
Machine-readable description: `GET /openapi.json`.

- Base URL: `https://hooks.aggy.site`
- Chains: Unichain Sepolia (testnet, test tokens only). See [`GET /v1/chains`](#get-v1chains).
- Developer feedback on building with Uniswap v4: [FEEDBACK.md](FEEDBACK.md). License: [MIT](LICENSE).

## Uniswap v4 integration (where to look)

All on Unichain Sepolia (chain 1301). Addresses: [`contracts/deployments/unichain-sepolia.json`](contracts/deployments/unichain-sepolia.json)
and [`src/chains.js#L19-L25`](src/chains.js#L19-L25).

| Contract | Address |
|---|---|
| `AggyProbe` (ours) | [`0xDE0Edc7cA6191E53E9C7C360dF917c2A7B7DC01f`](https://sepolia.uniscan.xyz/address/0xDE0Edc7cA6191E53E9C7C360dF917c2A7B7DC01f) |
| v4 `PoolManager` | `0x00b036b58a818b1bc34d502d3fe730db729e62ac` |
| v4 `V4Quoter` | `0x572b9cdbcd8c2b8f3fe849b9d250f35284455d7f` |
| v4 `StateView` | `0xc199f1072a74d4e905aba1a84d9a45e2546b6222` |

**On-chain: [`contracts/src/AggyProbe.sol`](contracts/src/AggyProbe.sol)** - quote and real swap in one transaction.

- [`probe()` L64-L96](contracts/src/AggyProbe.sol#L64-L96): calls `IV4Quoter.quoteExactInputSingle` (L73-L81), then runs
  the real swap in a gas-capped `try` self-call so a hook revert or out-of-gas is recorded, not fatal.
- [`executeSwap()` L99-L103](contracts/src/AggyProbe.sol#L99-L103): `IPoolManager.unlock`.
- [`unlockCallback()` L105-L135](contracts/src/AggyProbe.sol#L105-L135): `IPoolManager.swap` with exact input
  (negative `amountSpecified`), reads the `BalanceDelta`, then `take`s the output.
- [`_settle()` L137-L145](contracts/src/AggyProbe.sol#L137-L145): flash-accounting settlement (`sync` + transfer +
  `settle`, or `settle{value}` for native ETH).

**Test hooks: [`contracts/src/fixtures/FixtureHooks.sol`](contracts/src/fixtures/FixtureHooks.sol)** - real v4 hooks
covering each verdict: honest, fixed/size-direction fee, sender-aware fee and rebate (`afterSwap` with
`AFTER_SWAP_RETURNS_DELTA_FLAG`, [L129-L177](contracts/src/fixtures/FixtureHooks.sol#L129-L177)), reverting and
gas-burning `beforeSwap` hooks.

**Deployment: [`contracts/script/DeployFixtures.s.sol`](contracts/script/DeployFixtures.s.sol)** - mines CREATE2 salts
so each hook address carries its permission bits ([L86-L103](contracts/script/DeployFixtures.s.sol#L86-L103)), then
`PoolManager.initialize` and adds liquidity through `PoolModifyLiquidityTest` ([L105-L112](contracts/script/DeployFixtures.s.sol#L105-L112)).

**Tests: [`contracts/test/AggyProbe.fork.t.sol`](contracts/test/AggyProbe.fork.t.sol)** - Foundry fork tests against
the live Unichain Sepolia v4 deployment, one per verdict.

**Off-chain (Cloudflare Worker, viem):**

- [`src/inspect.js#L9-L39`](src/inspect.js#L9-L39): decodes hook permissions from the low 14 address bits and computes
  the `PoolId` from the `PoolKey`; [L51](src/inspect.js#L51) reads `StateView.getSlot0`.
- [`src/probes/runner.js#L135`](src/probes/runner.js#L135): pre-flight `V4Quoter` simulation;
  [L157-L163](src/probes/runner.js#L157-L163) sends `AggyProbe.probe`; [L221-L240](src/probes/runner.js#L221-L240)
  decodes the `Probed` / `SwapReverted` / `QuoteFailed` event.
- [`src/probes/verdict.js`](src/probes/verdict.js): deviation of realized vs quoted output, per unit of input.
- [`src/abi.js`](src/abi.js): the v4 ABIs used.

## What a verdict covers

A verdict describes **one swap**: this caller (`AggyProbe`, sent from the probe wallet), this size, this
direction, this `hook_data`, at this block, against this hook code. It is not a guarantee about other swaps.

- A hook can treat the probe contract or wallet differently from other callers; both are public addresses.
- A hook can behave fairly at small sizes and differently at large ones, or change behaviour over time.
- An upgradeable hook can change its code after the probe. `code_hash` and `implementation` record what was probed.
- V4Quoter runs the hook too. A fee or rebate that applies identically to every caller (fixed, or depending only
  on size or direction) is **in the quote**, so it gives `as_quoted`. Only behaviour that differs between the
  quoter and the probe, or state that changes between quote and swap, shows up as deviation.
- `as_quoted` means the real swap matched V4Quoter. It says nothing about whether the pool's price or the hook's
  fee is fair.

## Quick start

```sh
H=https://hooks.aggy.site

# 1. Ask for a sign-in code (sent by email), then exchange it. The account is created on first success.
curl -s $H/v1/auth/otp -H 'content-type: application/json' -d '{"email":"you@example.com"}'
curl -s $H/v1/auth/verify -H 'content-type: application/json' -d '{"email":"you@example.com","code":"123456"}'
#   -> {"access_token":"...","refresh_token":"...","token_type":"Bearer","expires_in":900}

# 2. Create an API key (shown once). Key management needs the access token.
curl -s -X POST $H/v1/api-key -H "authorization: Bearer $ACCESS_TOKEN"
#   -> {"api_key":"ak_live_...","prefix":"ak_live_XXXXXXXX","created_at":...}

# 3. Inspect a pool for free, then probe it.
curl -s $H/v1/pools/inspect -H "authorization: Bearer $API_KEY" -H 'content-type: application/json' -d @pool.json
curl -s $H/v1/probes        -H "authorization: Bearer $API_KEY" -H 'content-type: application/json' -d @probe.json
```

`probe.json`:

```json
{
  "chain": "unichain-sepolia",
  "pool": {
    "hooks": "0xf0eaaf198093fFa93792970C1e25724B24404044",
    "currency0": "0x201D8eDCC2771AB0B09966D23Ae973eEbB541eF0",
    "currency1": "0xC3e3820a727b746DBeD2B34Ac2Cac138a9Dc41d7",
    "fee": 3000,
    "tick_spacing": 60
  },
  "zero_for_one": true,
  "probe_size": "1000000000000000"
}
```

## API reference

### Conventions

- JSON in, JSON out. Send `content-type: application/json` on `POST`.
- Authenticated routes take `Authorization: Bearer <token>`: an **access JWT** (15 minutes) or an **API key**
  (`ak_live_...`). Key management (`/v1/api-key`) and logout accept a JWT only.
- Amounts (`probe_size`, `quoted_out`, `realized_in`, `realized_out`) are **decimal strings** in the currency's
  smallest unit. Addresses are 20-byte hex, lower-case or correctly checksummed. Timestamps are unix seconds.
- Every response has an `X-Request-Id` header. Errors always look like this:

```json
{ "error": { "code": "insufficient_credits", "message": "Not enough credits for this request" } }
```

- Rate limits return `429` `rate_limited` with a `Retry-After` header (seconds).

### Errors

| HTTP | `code` | When |
|---|---|---|
| 400 | `invalid_request` | Malformed body, field or header |
| 400 | `unsupported_chain` | Chain unknown or not enabled (slugs match case-insensitively) |
| 400 | `no_hook` | Pool's `hooks` is the zero address; there is nothing to probe |
| 400 | `unsupported_input_currency` | The probe contract does not hold the input currency |
| 400 | `probe_too_large` | `probe_size` is above the currency's `max_probe_amount` |
| 401 | `unauthorized` | Missing, malformed, expired or revoked credentials |
| 401 | `invalid_code` | Sign-in code wrong, expired, already used, or out of attempts |
| 402 | `insufficient_credits` | Balance is below the cost of the request. Nothing ran. |
| 403 | `account_disabled` | The account is disabled |
| 404 | `pool_not_found` | Pool is not initialized (`POST /v1/probes`) |
| 404 | `not_found` | Unknown route, a probe request that is not yours, or a `pool_id` not in the hook directory |
| 404 | `no_api_key` | `GET /v1/api-key` with no active key |
| 409 | `idempotency_conflict` | `Idempotency-Key` reused with a different request |
| 429 | `rate_limited` | A rate limit was hit |
| 503 | `probe_wallet_unfunded` | The probe contract lacks the input currency, or the probe wallet lacks gas |
| 503 | `upstream_unavailable` | Chain RPC failed |
| 500 | `internal_error` | Unexpected failure |

### Rate limits

| Scope | Limit |
|---|---|
| `POST /v1/auth/otp` | 5 per 60 s per IP; per email 1 per 60 s and 10 per rolling hour |
| `POST /v1/auth/verify` | 10 per 60 s per IP; 5 attempts per code |
| `/v1/pools/*` and `/v1/probes*` | 60 per 60 s per user |

### Authentication

#### `POST /v1/auth/otp`

Sends a 6-digit code to the email. The response is identical whether or not the account exists. Codes last 10
minutes, are single use, and a new code invalidates the earlier one.

```json
{ "email": "you@example.com" }
```

→ `200` `{ "ok": true, "message": "If the address is valid, a code has been sent." }`

#### `POST /v1/auth/verify`

```json
{ "email": "you@example.com", "code": "123456" }
```

→ `200` `{ "access_token", "refresh_token", "token_type": "Bearer", "expires_in": 900 }`.
The first success creates the account and grants the free credits (20 by default).

#### `POST /v1/auth/refresh`

`{ "refresh_token": "..." }` → `200`, a new session in the same shape. The refresh token (30 days) is rotated:
**using an old one again revokes the whole session family**.

#### `POST /v1/auth/logout` (JWT)

`{ "refresh_token": "..." }` → `200` `{ "ok": true }`. Revokes that token's family.

#### `POST /v1/auth/logout-all` (JWT)

→ `200` `{ "ok": true }`. Revokes every refresh token and invalidates every access JWT already issued.

### Account

#### `GET /v1/me`

→ `{ "id", "email", "credits", "status": "active", "created_at" }`

#### `GET /v1/me/ledger?limit=50&cursor=...`

Newest first, `limit` up to 200.

```json
{
  "entries": [
    { "id": 7, "kind": "charge", "credits": -5, "balance_after": 15, "probe_request_id": "pr_...", "detail": "reserve for 1 probe(s)", "created_at": 1796464700 }
  ],
  "next_cursor": null
}
```

`kind` is `grant`, `charge`, `refund` or `adjustment`. Pass `next_cursor` back as `cursor` for the next page.

#### API key (JWT only)

One active key per user, stored only as a hash.

| Request | Result |
|---|---|
| `POST /v1/api-key` | `201` `{ "api_key": "ak_live_...", "prefix", "created_at" }`. Shown once. Replaces any earlier key. |
| `GET /v1/api-key` | `{ "prefix", "created_at", "last_used_at" }`, or `404` `no_api_key` |
| `DELETE /v1/api-key` | `{ "ok": true }`; the key stops working |

### Chains

#### `GET /v1/chains`

Public. Lists enabled chains and the currencies the probe contract holds.

```json
{ "chains": [ { "slug": "unichain-sepolia", "chain_id": 1301, "testnet": true,
    "probe_tokens": [ { "address": "0x201D...", "symbol": "tUSD", "max_probe_amount": "1000000000000000000", "default_probe_amount": "1000000000000000" } ] } ] }
```

### Pool inspection (free)

#### `POST /v1/pools/inspect`

Reads everything from the pool key, StateView and the hook's code. Sends nothing on-chain. Costs no credits.

Request: `{ "chain": "unichain-sepolia", "pool_id": "0x..." }` or `{ "chain": "unichain-sepolia", "pool": <pool key> }`.
Send exactly one (both is `400 invalid_request`). A `pool_id` is looked up in the [hook directory](#hook-directory-free) by chain;
one the directory has not seen is `404 not_found`, because an id is a hash and cannot be turned back into a key. Send the full
`pool` once and the pool is remembered. The **pool key** has all fields required:

| Field | Meaning |
|---|---|
| `hooks` | Hook address (the lowest 14 address bits are its permission flags) |
| `currency0`, `currency1` | Token addresses; `currency0` must be strictly lower than `currency1`. Zero address is the native currency. |
| `fee` | Integer 0 to 16777215 (`8388608` = dynamic fee) |
| `tick_spacing` | Integer 1 to 32767 |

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
    "permissions": { "before_swap": true, "after_swap": true, "before_swap_return_delta": false, "after_swap_return_delta": true, "...": false },
    "can_change_output": true,
    "can_affect_swap": true
  }
}
```

- `permissions` has all 14 v4 flags.
- `can_change_output` is `true` if the pool has a dynamic fee, or the hook has `before_swap`,
  `before_swap_return_delta` or `after_swap_return_delta`. When `false`, the swap settles at the pool's own price and fee.
- `can_affect_swap` is `true` if `can_change_output` is `true` or the hook has `after_swap` (it can then revert the swap or use more gas).
- `code_hash` is the hook's code hash. For an EIP-1967 proxy, `implementation` is the address in its implementation slot.
- `hooks` = zero address gives `hook: null`. An uninitialized pool gives `200` with `initialized: false`.

### Probes

#### `POST /v1/probes`

Runs one probe at one size: a fresh quote and a real swap in one transaction. One request probes exactly one size, so
the price is fixed per request (`PROBE_CREDITS`, 5). To probe several sizes, send several requests.

Request:

| Field | Required | Meaning |
|---|---|---|
| `chain` | yes | Chain slug |
| `pool_id` or `pool` | exactly one | `pool_id` of a pool in the hook directory (`404 not_found` if unknown), or the full pool key (see above). `hooks` must not be the zero address. |
| `probe_size` | no | Exact input in the input currency's smallest unit, as a decimal integer string, above 0 and at most its `max_probe_amount`. When omitted, the currency's `default_probe_amount` is used (`1000000000000000` for the Unichain Sepolia test tokens); the response returns the size used in `probe_size`. The former `probe_sizes` array is rejected with `400 invalid_request`. |
| `zero_for_one` | no | Default `true`. The input currency is `currency0` when `true`, else `currency1`. It must be in the chain's `probe_tokens`. |
| `hook_data` | no | `0x`-prefixed bytes, passed unchanged to both the quote and the swap. Default `0x`. |

Header `Idempotency-Key` (1 to 128 printable ASCII characters) makes retries safe: within 24 hours, the same key
with the same body returns the stored result (or `202` while it runs) without a second swap or charge; with a different
body it returns `409`.

Nothing is charged for a request rejected by validation or pre-checks. Credits are **reserved before any
on-chain work** and settled afterwards (see [Credits](#credits)).

Response `200` (also the body of `GET /v1/probes/{id}` when complete):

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
  "block": 69612257,
  "quoted_out": "996999105392504",
  "realized_in": "1000000000000000",
  "realized_out": "967089132230729",
  "deviation_bps": 299,
  "verdict": "underpaid",
  "swap_gas_used": 92961,
  "revert_reason": null,
  "tolerance_bps": 50,
  "credits_charged": 5
}
```

If the run takes longer than 25 s the answer is `202` with the same body and `"state": "running"`: every probe
field (`probe_size` to `revert_reason`) and `credits_charged` are `null`. Poll `GET /v1/probes/{id}`. The run
continues even if you disconnect.

**Headers:** `X-Credits-Cost` (on `200`, the final net charge, 5 or 0; on `202`, the amount reserved) and
`X-Credits-Remaining`. `GET /v1/probes/{id}` sends the same two headers once it has an answer.

**`probe_status`**

| Status | Meaning |
|---|---|
| `settled` | The swap went through; every field is set |
| `reverted` | The swap reverted. `quoted_out`, `swap_gas_used` and `revert_reason` are set; `realized_in`, `realized_out` and `deviation_bps` are `null`. |
| `quote_failed` | The quote reverted or returned 0, so no swap was attempted. `probe_tx_hash` and `block` are set if it happened on-chain. |
| `not_run` | The request stopped (RPC failure, wallet out of funds) before the swap. Stored only: such a request returns an error instead of a result. |

**`verdict`**

| Verdict | When |
|---|---|
| `as_quoted` | `abs(deviation_bps)` is at most `tolerance_bps` (50 by default) |
| `underpaid` | Deviation is above the tolerance: less output per unit of input than quoted |
| `overpaid` | Deviation is below minus the tolerance |
| `reverted` | The swap reverted |
| `null` | `quote_failed` and `not_run` |

`deviation_bps = (quoted_out × realized_in − realized_out × probe_size) × 10000 / (quoted_out × realized_in)`.
It compares output per unit of input, so a hook that takes less input than specified is judged fairly. Positive
means the probe received less than quoted.

**`revert_reason`:** `input_exceeded` (the swap would have taken more than `probe_size`; a safety guard),
`out_of_gas` (the swap used at least 90% of the 2,000,000 gas it was given; a heuristic, a revert after heavy gas
use can be mislabelled), otherwise the revert data as hex.

If the probe has a result (`settled`, `reverted` or `quote_failed`) the response is `200`. Otherwise the response is the error (`503 upstream_unavailable` or `503 probe_wallet_unfunded`) and the whole
reservation is refunded.

#### `GET /v1/probes/{id}`

Returns the same flat body as above, `202` while running, or the stored error. Free. Requests stored before 0.4 with several probes read back as their first probe. Only the user who created the request
can see it; anyone else gets `404`.

#### `GET /v1/pools/{chain}/{pool_id}/probes?limit=50&cursor=...`

The most recent probes of a pool by **any** user, newest first (`limit` up to 200). It never includes user ids
and costs no credits. Probes that did not run are left out. Each entry is the flat probe (`probe_status`, not `status`) plus `zero_for_one`, `hook_code_hash` and `created_at`.

```json
{
  "probes": [
    { "probe_size": "1000000000000000", "probe_status": "settled", "probe_tx_hash": "0x...", "block": 69612257,
      "quoted_out": "...", "realized_in": "...", "realized_out": "...", "deviation_bps": 299, "verdict": "underpaid",
      "swap_gas_used": 92961, "revert_reason": null, "zero_for_one": true, "hook_code_hash": "0x...", "created_at": 1796464700 }
  ],
  "next_cursor": null
}
```

### Hook directory (free)

Every route above needs a pool key, so the directory is where you can find one. It lists hooks and their pools.
It only knows pools that `POST /v1/pools/inspect` or a probe has already touched (they must be initialized, and have a hook with code),
so it is not an index of the chain. It grows as people use the API. Both routes cost no credits.

#### `GET /v1/hooks?chain=&limit=50&cursor=...`

Hooks, newest first (`limit` up to 200). `chain` is optional. Each hook carries `pools`, its newest 10 as `pool_id` plus pool key
(`pool_count` is the total; `GET /v1/hooks/{chain}/{address}` lists them all).

```json
{
  "hooks": [
    { "chain": "unichain-sepolia", "address": "0x...", "code_hash": "0x...", "implementation": null,
      "permissions": { "before_swap": true, "...": false }, "can_change_output": true, "can_affect_swap": true,
      "pool_count": 1, "probe_count": 3,
      "pools": [ { "pool_id": "0x...", "hooks": "0x...", "currency0": "0x...", "currency1": "0x...", "fee": 3000, "tick_spacing": 60 } ],
      "last_probe": { "verdict": "underpaid", "deviation_bps": 299, "created_at": 1796464700 },
      "first_seen": 1796460000, "last_seen": 1796464700 }
  ],
  "next_cursor": null
}
```

`can_change_output` is also true when any known pool of the hook has a dynamic fee. `last_probe` is the newest probe on any of the hook's pools, by any user.

#### `GET /v1/hooks/{chain}/{address}?limit=50`

The same fields, plus `pools` (newest first). Each pool has the pool key under the names the other routes use, so you can pass it on unchanged:

```json
{ "pool_id": "0x...", "hooks": "0x...", "currency0": "0x...", "currency1": "0x...", "fee": 3000, "tick_spacing": 60,
  "dynamic_fee": false, "probe_count": 3, "last_probe": null, "first_seen": 1796460000, "last_seen": 1796464700 }
```

Send `{ "chain": ..., "pool_id": ... }`, or `{ "chain": ..., "pool": { "hooks", "currency0", "currency1", "fee", "tick_spacing" } }`, to `/v1/pools/inspect` or `/v1/probes`.
`404 not_found` if no pool with this hook has been seen on that chain.

### Credits

- A new account gets `FREE_CREDITS` (20). A probe request costs `PROBE_CREDITS` (5), once.
- It is charged when the swap was attempted, whether it settled or reverted (those cost the service gas), so
  `credits_charged` is 5 or 0. `quote_failed` is not charged.
- The 5 credits are reserved before anything runs, so two parallel requests cannot spend
  the same credits. When the request completes, an uncharged reservation is refunded. Both appear in `/v1/me/ledger`.
- Auth, account, inspection, history, hook directory and chain routes cost nothing.
- There is no billing or top-up API in v1; credits are adjusted by hand (see Operating notes).

## Test fixtures

Unichain Sepolia has fixture pools (token pair `tUSD`/`tETH`, fee 3000, tick spacing 60) whose hooks behave in
known ways. Addresses are in [`contracts/deployments/unichain-sepolia.json`](contracts/deployments/unichain-sepolia.json).

| Fixture hook | Expected result |
|---|---|
| `honest` (after_swap only) | `as_quoted`; `can_change_output: false` |
| `fixed-fee` (fee through after_swap return delta) | `as_quoted`: the fee is in the quote too |
| `size-dir-fee` (fee by size and direction) | `as_quoted`, for the same reason |
| `sender-aware-fee` (charges 3% unless the caller is V4Quoter) | `underpaid`, about 300 bps |
| `sender-aware-rebate` (pays a rebate unless the caller is V4Quoter) | `overpaid` |
| `reverting` (reverts unless the caller is V4Quoter) | `reverted` |
| `gas-heavy` | `settled` with a high `swap_gas_used` |
| `gas-oog` (burns more than the gas limit) | `reverted`, `out_of_gas` |
| `no-hook` | `400` `no_hook` |

## Repository layout

| Path | What |
|---|---|
| `src/` | Cloudflare Worker (Hono), `ProbeRunner` Durable Object, credits, auth |
| `migrations/` | D1 schema |
| `contracts/` | `AggyProbe`, fixture hooks, Foundry tests, testnet deploy script and deployed addresses |
| `test/` | Unit tests (Miniflare). `test/e2e/` runs the real Worker against Unichain Sepolia |
| `docs/` | Requirements |

## Develop

```sh
pnpm install
pnpm test                 # unit tests, no network
pnpm test:e2e             # live fixture suite on Unichain Sepolia; spends testnet gas
pnpm test:contracts       # Foundry (fork tests need RPC_UNICHAIN_SEPOLIA in the environment)
pnpm dev                  # wrangler dev; reads secrets from .dev.vars
```

Local secrets (gitignored): `.dev.vars` holds `RPC_UNICHAIN_SEPOLIA`, `JWT_SIGNING_KEY`, `TOKEN_PEPPER`,
`PROBE_WALLET_KEY`. `wallets.keys` holds the testnet deployer and probe wallet keys. `pnpm test:e2e` reads both.

## Deploy

1. `wrangler d1 create aggy-hooks`, then put the id in `wrangler.jsonc` (`d1_databases[0].database_id`).
2. `wrangler d1 migrations apply aggy-hooks --remote`
3. Secrets: `JWT_SIGNING_KEY` and `TOKEN_PEPPER` (32+ random bytes each), `PROBE_WALLET_KEY`, `RPC_UNICHAIN_SEPOLIA`.
   Set them with `wrangler secret put`, or pass `--secrets-file` to `wrangler deploy`.
4. Onboard `aggy.site` in Cloudflare Email Service and verify the `no-reply@aggy.site` sender.
5. `wrangler deploy`. The route (`hooks.aggy.site`, a custom domain) and account id are in `wrangler.jsonc`.

## Operating notes

- The probe contract must hold the input currency and the probe wallet must hold gas; otherwise probes return
  `503 probe_wallet_unfunded`. Top up `AggyProbe` by minting test tokens to it (`MockToken.mint`).
- One `ProbeRunner` Durable Object per chain owns the probe wallet nonce. Jobs are persisted and processed
  from an alarm, so a run completes even if the client disconnects.
- Adjusting credits by hand: in one transaction, insert an `adjustment` row into `ledger` (credits = the delta,
  `balance_after` = the new balance) and update `users.credits`.
- Configuration (Worker vars): `FREE_CREDITS`, `PROBE_CREDITS`, `SUPPORTED_CHAINS`,
  `DEVIATION_TOLERANCE_BPS`, `PROBE_GAS_LIMIT`, `PROBE_SYNC_TIMEOUT_S`, `IDEMPOTENCY_TTL_H`, `EMAIL_FROM`.
