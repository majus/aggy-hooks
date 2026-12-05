# Aggy Hooks

Cloudflare Worker (Hono, JS, pnpm) + Durable Object + D1, and Foundry contracts in `contracts/`. Spec: `docs/Requirements.md` (the code is truth where they differ). API reference: `README.md`.

## Commands
- `pnpm test` - unit tests in Miniflare, no network
- `pnpm test:e2e` - live fixture suite on Unichain Sepolia; spends testnet gas, reads `.dev.vars` + `wallets.keys`
- `cd contracts && set -a && . ../.dev.vars && set +a && forge test` - fork tests need `RPC_UNICHAIN_SEPOLIA` exported
- Wrangler has 3 Cloudflare accounts: `account_id` is pinned in `wrangler.jsonc`; export `CLOUDFLARE_ACCOUNT_ID=a0e63da3570536b6a78b35ae030ec9e9` for `d1`/`secret` commands

## Secrets
- Gitignored: `.dev.vars`, `wallets.keys`, `*.keys`. Never print or commit keys; the RPC URL embeds an API key.
- Deploy secrets with `wrangler deploy --secrets-file <file>` (delete the file after)

## Gotchas
- Tests use `@cloudflare/vitest-plugin` (not the deprecated `vitest-pool-workers`); import `env, exports` from `cloudflare:workers`
- Test helper `api()` gives each call its own `CF-Connecting-IP`; otherwise per-IP rate limits (5/10 per 60 s) trip
- OTP codes are hashed, so tests seed rows with `seedOtp()` instead of reading email
- Credit SQL relies on `changes() > 0` guards inside D1 batches (`src/probes/credits.js`); keep statement order
- Pool keys need `currency0 < currency1`; addresses lower-case or correctly checksummed (viem rejects bad mixed-case)
- Hook addresses must carry their permission bits: mine CREATE2 salts (`contracts/script/DeployFixtures.s.sol`)
- `forge-std`, `v4-core`, `v4-periphery` are submodules; run `git submodule update --init --recursive`
- `tsc` over the JS gave 176 mostly-noise errors; `checkJs` was dropped, so there is no type check

## Domain facts (verified, easy to get wrong)
- V4Quoter runs the hook too: fees/rebates identical for every caller are in the quote -> `as_quoted`. Only sender-aware or state-dependent hooks deviate.
- `input_exceeded` cannot be produced by a real hook on exact input; it is a guard tested with a mock PoolManager.
- Hook failures are wrapped (`WrappedError`), so `out_of_gas` = reverted and swap gas used >= 90% of `PROBE_GAS_LIMIT`
- The quote in `AggyProbe.probe` runs outside the swap gas cap: tx gas limit = estimate + margin
- Deployed addresses: `contracts/deployments/unichain-sepolia.json`; chain map is `src/chains.js` (keep both in sync)
- Prod: `https://hooks.aggy.site`; adjust credits by hand with an `adjustment` ledger row (no admin API)
