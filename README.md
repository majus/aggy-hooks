# Aggy Hooks

Aggy Hooks is an agentic API that checks how a Uniswap v4 pool with a hook actually settles swaps. It is built for AI agents and other programs: there is no web UI, only a JSON API.

A hook is a contract attached to a v4 pool that can run code during a swap and change the fee or the amount the swapper receives. A quote cannot show this, because some hooks behave differently when a swap really executes. Aggy Hooks makes a tiny real swap through the pool with its own funds and reports what was quoted versus what actually arrived.

A caller sends a chain, a pool (identified by its hook or pool key) and one or more probe sizes. For each size the API returns the probe transaction, the quoted output, the realized output and the deviation between them.

## Features

- Hook settlement probe: a real micro-swap per probe size, with quoted versus realized output.
- Multi-chain: every Uniswap v4 network can be enabled, mainnets and testnets. The initial deployment uses Unichain Sepolia with test tokens, so probes and scenario tests move no real funds.
- Accounts: sign-up and sign-in by email one-time code.
- Access: `Authorization: Bearer <token>`, using a session token or an API key.
- Credits: each new account gets a small free credit allowance; each probe size has a fixed cost.

## Stack

JavaScript on Cloudflare Workers, with D1 for storage and Cloudflare Email Service for one-time codes. On-chain reads and probe swaps use `viem`.

## Development

```sh
npm install
npm test                          # Vitest inside the Workers runtime (Miniflare)
npm run db:migrate:local && npm run dev
```

## API reference

All requests and responses are JSON over HTTPS. A machine-readable OpenAPI 3.1 description is public at `/openapi.json`.

### Authentication

```sh
# 1. Ask for a code (6 digits, valid 10 minutes)
curl -X POST https://hooks.aggy.site/v1/auth/otp -H 'content-type: application/json' \
  -d '{"email":"you@example.com"}'

# 2. Verify it. The first successful verification creates the account with free credits.
curl -X POST https://hooks.aggy.site/v1/auth/verify -H 'content-type: application/json' \
  -d '{"email":"you@example.com","code":"123456"}'

# 3. Export an API key (session token required; shown once)
curl -X POST https://hooks.aggy.site/v1/api-key -H "Authorization: Bearer $SESSION"
```

### Probe

```sh
curl -X POST https://hooks.aggy.site/v1/probes -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"chain":"unichain-sepolia","pool":{"hooks":"0x..."},"probe_sizes":["1000000000000000"]}'
```

## Specification

See [docs/Requirements.md](docs/Requirements.md).
