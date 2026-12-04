# Aggy Hooks: Requirements

| | |
|---|---|
| Status | v0.1 (draft) |
| Repository | `majus/aggy-hooks` |
| Platform | Cloudflare: Workers, D1, Email Service |

## 1. Overview

Aggy Hooks is an agentic API that checks how a Uniswap v4 pool with a hook settles swaps. A hook can run code during a swap and change the fee or the output. Static checks and simulated quotes can miss hooks that behave differently on a real swap, so Aggy Hooks executes a tiny real swap through the pool with its own funds and compares the quoted output with the realized output.

The API is for AI agents and programs. There is no web UI.

### 1.1 Goals

- One call answers: for this pool and these probe sizes, what was quoted, what actually arrived, and how far apart are they.
- Support multiple chains. Every Uniswap v4 network can be enabled, mainnets and testnets.
- Simple bearer-token access for agents and scripts.
- Sign-up and sign-in by email one-time code.
- Per-account usage credits, with a fixed cost per probe size.

### 1.2 Non-goals (v1)

- Web UI or dashboard.
- Trading for users, or executing swaps on behalf of callers.
- Payments or billing inside the service.

## 2. Platform

| Concern | Component |
|---|---|
| Runtime | Cloudflare Workers, JavaScript |
| HTTP framework | Hono |
| Database | D1 (binding `DB`), migrations in repo |
| Email | Cloudflare Email Service, sender `no-reply@aggy.site` |
| Rate limiting | Workers Rate Limiting binding |
| Chain access | JSON-RPC per supported chain, through `viem` |
| Secrets | `JWT_SIGNING_KEY`, `TOKEN_PEPPER`, `PROBE_WALLET_KEY`, RPC URLs if private |

### 2.1 Configuration

| Variable | Default | Meaning |
|---|---|---|
| `FREE_CREDITS` | 20 | Credits granted to a new account |
| `PROBE_CREDITS` | 5 | Credits per probe size |
| `SUPPORTED_CHAINS` | `unichain-sepolia` | Comma-separated chain ids the API accepts |
| `MAX_PROBE_SIZES` | 5 | Most probe sizes in one request |
| `DEVIATION_TOLERANCE_BPS` | 50 | Deviation at or below which a probe is `as_quoted` |

### 2.2 Chains

- The code holds a fixed map of known Uniswap v4 networks to their chain id, RPC URL and contract addresses: PoolManager, V4Quoter, StateView, and on testnets PoolSwapTest and PoolModifyLiquidityTest.
- `SUPPORTED_CHAINS` enables a subset of that map. A chain cannot be enabled without an entry in the map.
- v1 runs on Unichain Sepolia with test tokens, so probes and scenario tests use no real funds. Other v4 networks (for example Ethereum, Base, Arbitrum and their Sepolia testnets, and Unichain) are added by extending the map and `SUPPORTED_CHAINS`.
- Chain ids are matched case-insensitively. Any other value returns `400` `unsupported_chain`.

## 3. Accounts and Auth

### 3.1 Sign-up and sign-in (email OTP)

- `POST /v1/auth/otp` `{ email }` sends a 6-digit code. The response is identical whether or not the account exists.
- Codes expire after 10 minutes, are single-use, and are stored only as hashes. At most 5 attempts per code.
- Rate limits: per email 1 code per 60 s and 10 per rolling hour; per IP, `POST /v1/auth/otp` 5 per 60 s and `POST /v1/auth/verify` 10 per 60 s. Exceeding a limit returns `429` `rate_limited` with `Retry-After`.
- Issuing a new code invalidates any earlier unconsumed code for that email. Emails are normalised (trimmed, lower-cased).
- `POST /v1/auth/verify` `{ email, code }` creates the account on first success, grants `FREE_CREDITS`, and returns an access JWT and a refresh token.

### 3.2 Sessions

- Access JWT: HS256, 15 minutes.
- Refresh token: opaque, at least 256 bits, 30 days, stored hashed. `POST /v1/auth/refresh` rotates it; reuse of a rotated token revokes the whole token family.
- `POST /v1/auth/logout` `{ refresh_token }` revokes that family; `POST /v1/auth/logout-all` revokes every session. Both require a JWT.

### 3.3 API key

- One active API key per user, format `ak_live_<base62>`, shown once at creation and stored as HMAC-SHA256 with `TOKEN_PEPPER`.
- `POST /v1/api-key` creates or regenerates it (the old key stops working), `GET /v1/api-key` returns metadata only, `DELETE /v1/api-key` revokes it. Key management requires a JWT.

### 3.4 Authenticating requests

- Protected routes accept `Authorization: Bearer <token>`: an access JWT or an API key. Missing, malformed, expired or revoked credentials return `401` `unauthorized`.
- A user with status `disabled` gets `403` `account_disabled`.
- Probe routes are rate-limited per user at 60 requests per 60 s.

## 4. Credits

- Each new account receives `FREE_CREDITS` credits (configurable, small by default).
- A probe request costs `PROBE_CREDITS` per requested probe size.
- Auth and account routes cost nothing.
- Only `2xx` responses are charged. Every probe response carries `X-Credits-Cost` and `X-Credits-Remaining`.
- Before any on-chain work, a request whose balance is below its cost is rejected with `403` `insufficient_credits`. After a successful result, one D1 batch deducts the cost (guarded by `credits >= cost`) and inserts the `charge` ledger row. If the guard fails, the response is `403` `insufficient_credits`.
- Credits can be adjusted by editing D1 directly: update `users.credits` and insert an `adjustment` ledger row in the same transaction. There is no admin top-up API in v1.

## 5. Probe

### 5.1 `POST /v1/probes`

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
  "probe_sizes": ["1000000000000000", "10000000000000000"]
}
```

- `pool` identifies one v4 pool by its pool key. If only `hooks` is given and exactly one initialized pool uses that hook, that pool is used; if several do, the response is `400` `ambiguous_pool` and lists them.
- `probe_sizes` are exact-input amounts in the input currency's smallest unit, 1 to `MAX_PROBE_SIZES` entries.
- `zero_for_one` defaults to `true`.

Processing, for each probe size:

1. Get `quoted_out` from V4Quoter for an exact-input swap of that size.
2. Send a real exact-input swap of that size from the service's probe wallet (through PoolSwapTest on testnets), and wait for the receipt.
3. Read `realized_out` from the swap's balance changes in the receipt.
4. Compute `deviation_bps = (quoted_out - realized_out) * 10000 / quoted_out`.

Response `200`:

```json
{
  "chain": "unichain-sepolia",
  "pool": { "pool_id": "0x...", "currency0": "0x...", "currency1": "0x...", "fee": 3000, "tick_spacing": 60, "hooks": "0x..." },
  "zero_for_one": true,
  "probes": [
    {
      "probe_size": "1000000000000000",
      "status": "settled",
      "probe_tx_hash": "0x...",
      "block": 12345678,
      "quoted_out": "998000000000000",
      "realized_out": "818000000000000",
      "deviation_bps": 1804,
      "verdict": "underpaid"
    }
  ],
  "tolerance_bps": 50
}
```

- `status`: `settled`, or `reverted` when the probe swap reverted (then `realized_out`, `deviation_bps` are `null`).
- `verdict`: `as_quoted` when `|deviation_bps| <= DEVIATION_TOLERANCE_BPS`, `underpaid` when the realized output is lower, `overpaid` when it is higher, `reverted` when the swap reverted.
- `probes` has one entry per requested probe size, in the same order.

Errors: `invalid_request` (400), `unsupported_chain` (400), `ambiguous_pool` (400), `pool_not_found` (404), `insufficient_credits` (403), `probe_wallet_unfunded` (503, the service wallet lacks test tokens or gas), `upstream_unavailable` (503, RPC failure).

### 5.2 `GET /v1/chains`

Lists enabled chains with their chain id and whether they are a testnet. Costs no credits.

## 6. Test fixtures

For scenario testing on a testnet, the repo includes hooks and a script that deploys test tokens, hooks and pools and adds liquidity:

- honest hook: settles as quoted
- fixed extra fee
- fee that depends on swap size or direction
- reverting hook
- hook that makes the swap slow or gas-heavy

## 7. Data Model (D1)

- `users` (id, email unique, credits, status: active | disabled, created_at)
- `ledger` (id, user_id, kind: grant | charge | adjustment, credits signed, balance_after, detail, created_at)
- `otp_codes` (id, email, code_hash, expires_at, attempts, consumed_at, created_at)
- `refresh_tokens` (id, user_id, family_id, token_hash unique, expires_at, rotated_at, revoked_at, created_at)
- `api_keys` (id, user_id unique, key_hash unique, prefix, created_at, last_used_at)
- `probes` (id, user_id, chain, pool_id, probe_size, status, probe_tx_hash, block, quoted_out, realized_out, deviation_bps, verdict, created_at)

## 8. API Summary

| Method and path | Auth | Credits |
|---|---|---|
| `POST /v1/auth/otp` | none | 0 |
| `POST /v1/auth/verify` | none | 0 |
| `POST /v1/auth/refresh` | none | 0 |
| `POST /v1/auth/logout`, `POST /v1/auth/logout-all` | JWT | 0 |
| `GET /v1/me`, `GET /v1/me/ledger` | JWT or key | 0 |
| `POST`, `GET`, `DELETE /v1/api-key` | JWT | 0 |
| `POST /v1/probes` | JWT or key | `PROBE_CREDITS` per probe size |
| `GET /v1/chains` | JWT or key | 0 |
| `GET /openapi.json` | none | 0 |

Errors always have the shape `{"error": {"code": "...", "message": "..."}}` and an `X-Request-Id` header.

## 9. Non-Functional Requirements

- OTP codes, refresh tokens and API keys are stored only as hashes; comparisons are constant-time.
- The probe wallet key and credentials never appear in logs.
- The probe wallet holds only test tokens and testnet gas in v1.
- HTTPS only.
- Structured logs with request id, user id, route, status and latency.
