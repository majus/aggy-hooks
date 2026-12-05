# Aggy Hooks

An agentic API that checks how a Uniswap v4 pool with a hook really settles swaps. A hook can tell a
quote from a real swap, so Aggy Hooks sends a tiny real swap through the pool from its own funds, in the
same transaction as a V4Quoter quote, and compares the two. Spec: [docs/Requirements.md](docs/Requirements.md).
No web UI; the API is described at `GET /openapi.json`.

## Layout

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
pnpm test:contracts       # Foundry (needs RPC_UNICHAIN_SEPOLIA in the environment for fork tests)
pnpm dev                  # wrangler dev; reads secrets from .dev.vars
```

Local secrets (gitignored): `.dev.vars` holds `RPC_UNICHAIN_SEPOLIA`, `JWT_SIGNING_KEY`, `TOKEN_PEPPER`,
`PROBE_WALLET_KEY`. `wallets.keys` holds the testnet deployer and probe wallet keys. `pnpm test:e2e` reads both.

## Deploy

1. `wrangler d1 create aggy-hooks`, then put the id in `wrangler.jsonc` (`d1_databases[0].database_id`).
2. `wrangler d1 migrations apply aggy-hooks --remote`
3. Secrets: `wrangler secret put` for `JWT_SIGNING_KEY` (32+ random bytes), `TOKEN_PEPPER` (32+ random bytes),
   `PROBE_WALLET_KEY`, `RPC_UNICHAIN_SEPOLIA`.
4. Onboard `aggy.site` in Cloudflare Email Service and verify the `no-reply@aggy.site` sender.
5. `wrangler deploy`, then route a hostname to the Worker.

Adjusting credits by hand (there is no admin API in v1): update `users.credits` and insert an `adjustment`
row into `ledger` in the same transaction.

## Operating notes

- The probe contract must hold the input currency and the probe wallet must hold gas; otherwise probes return
  `503 probe_wallet_unfunded`. Top up `AggyProbe` by minting test tokens to it (`MockToken.mint`).
- One `ProbeRunner` Durable Object per chain owns the probe wallet nonce. Jobs are persisted and processed
  from an alarm, so a run completes even if the client disconnects.
