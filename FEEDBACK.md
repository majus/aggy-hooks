# Uniswap Developer Feedback

## 1. What we built and which Uniswap pieces we used

[Aggy Hooks](README.md) is an API for AI agents that checks how a v4 pool with a hook really settles swaps. In one
transaction it asks V4Quoter for a quote, then sends a tiny real swap through the same pool at the same state, and
reports how far the realized output is from the quote. Live at https://hooks.aggy.site, on Unichain Sepolia.

| Uniswap piece | How we use it | Code |
|---|---|---|
| `PoolManager` (`unlock`, `swap`, `sync`/`settle`, `take`) | The real swap, with flash accounting | [`AggyProbe.sol#L99-L145`](contracts/src/AggyProbe.sol#L99-L145) |
| `V4Quoter.quoteExactInputSingle` | The quote, in the same transaction as the swap | [`AggyProbe.sol#L73-L81`](contracts/src/AggyProbe.sol#L73-L81) |
| `StateView.getSlot0` | Free pool inspection (initialized, LP fee, dynamic fee) | [`src/inspect.js#L51`](src/inspect.js#L51) |
| `PoolModifyLiquidityTest` | Liquidity for our testnet fixture pools | [`DeployFixtures.s.sol#L105-L112`](contracts/script/DeployFixtures.s.sol#L105-L112) |
| Hook permission flags, `PoolKey`/`PoolId` | Hook inspection, nine fixture hooks | [`src/inspect.js#L9-L39`](src/inspect.js#L9-L39), [`FixtureHooks.sol`](contracts/src/fixtures/FixtureHooks.sol) |
| `v4-core`, `v4-periphery` (git submodules), Uniswap AI skills | Contracts, Foundry fork tests, agent tooling | [`contracts/`](contracts/), [`skills-lock.json`](skills-lock.json) |

We do not use `PoolSwapTest`: the probe contract implements `IUnlockCallback` and swaps directly through PoolManager,
which is also the path it would use on mainnet.

## 2. What worked well

- **v4 is deployed on four testnets** (Sepolia, Base Sepolia, Arbitrum Sepolia, Unichain Sepolia). We built and ran
  everything on Unichain Sepolia without real funds: Foundry fork tests and a live end-to-end suite run against the
  real PoolManager, V4Quoter and StateView.
- **Flash accounting makes measurement exact.** `unlock` -> `swap` -> `BalanceDelta` -> `settle`/`take` tells us
  exactly what a swap consumed and paid out, with no router in between. The core of the probe is about 40 lines.
- **Permissions encoded in the hook address** let us classify a hook (can it change output? can it affect the swap?)
  from the `PoolKey` alone, with no RPC call. This powers our free `inspect` endpoint.
- **`StateView`** saved us writing `extsload` slot math off-chain.
- **The `v4-security-foundations` skill** gave a usable checklist for the probe contract: callback only from
  PoolManager, owner-only entry point, checks on delta signs.

## 3. Docs gaps (things we had to read source code for)

- **What V4Quoter includes for hooked pools.** We had to read `V4Quoter` / `BaseV4Quoter` to confirm the quote runs
  the hook's `beforeSwap`/`afterSwap` (so fees that are the same for every caller are in the quote) and that the hook
  sees the quoter as `sender`. The quoter docs should state both.
- **Decoding hook failures.** A hook revert reaches the caller wrapped in `CustomRevert.WrappedError(target, selector,
  reason, details)`. Out-of-gas inside a hook and a deliberate revert look alike from outside; we infer out-of-gas
  from gas used (>= 90% of the cap, [`verdict.js#L21-L25`](src/probes/verdict.js#L21-L25)). There is no docs page on
  the error layout or how to decode it.
- **Calling the quoter on-chain.** `quoteExactInputSingle` is not `view` (it reverts internally and decodes the
  result) and runs the hook, so its gas is unbounded by anything the pool controls. When the quote and swap share a
  transaction, the gas limit needs headroom for both ([`runner.js#L157-L163`](src/probes/runner.js#L157-L163)).
- **Off-chain `PoolId` and permission helpers.** We wrote our own viem `computePoolId` and `hookPermissions`
  ([`src/inspect.js`](src/inspect.js#L9-L39)). A reference implementation in the docs would prevent subtle mismatches
  (sort order `currency0 < currency1`, `abi.encode` of the full key, bit positions).
- **Hook address mining end to end.** `HookMiner` exists, but there is no canonical "deploy hook with CREATE2 ->
  initialize pool -> add liquidity" Foundry script for testnets. We wrote one
  ([`DeployFixtures.s.sol#L86-L103`](contracts/script/DeployFixtures.s.sol#L86-L103)).
- **Machine-readable addresses.** We copied v4 addresses by hand into two places (Foundry deployments JSON and the
  Worker chain map). A versioned JSON registry per chain would remove that step.

## 4. Testnet versus mainnet differences

- `PoolModifyLiquidityTest` and `PoolSwapTest` exist only on testnets. We used `PoolModifyLiquidityTest` to seed our
  pools; on mainnet liquidity goes through `PositionManager`, so our deploy script does not carry over as is.
- For swaps we avoided the test routers on purpose and call PoolManager directly. Request: **document a recommended
  production path for small programmatic swaps** from a contract or agent (direct `unlock` callback vs Universal
  Router `V4_SWAP`), with gas and safety trade-offs, so testnet code matches what runs on mainnet.

## 5. Quoter versus hooks

V4Quoter cannot predict what a hook does during a real swap when the hook behaves differently for the quoter (by
`sender`, `tx.origin`, gas price, or state changed between quote and swap). Our fixture `sender-aware-fee` hook quotes
clean and takes 3% on the real swap; the live probe measured a 299 bps gap. That gap is why this project exists.

Questions for Uniswap:
- Is **hook-aware quoting** planned, e.g. a quote that flags when the quote ran hook code which could change the
  output (`beforeSwapReturnDelta`, `afterSwapReturnDelta`, dynamic fee)?
- Could the quoter or routing layer **expose a standard "this hook can change output" signal** in quote responses?

## 6. Hook safety and discovery

- There is no official registry or risk signal for hooks. 0x's September 2026 analysis of 84,163 hooks across six
  chains labeled 54.2% malicious and 26.4% likely malicious, with the worst gaps in hooks that change behaviour between
  quote simulation and settlement. Hayden Adams replied that the Uniswap API only routes through reviewed hooks.
  Request: **publish that reviewed list** (addresses, code hashes, review date) as an API or JSON, so integrators
  and agents outside the Uniswap API can use the same signal.
- There is no simple way to **look up pools by hook address**. Pools are only discoverable from `Initialize` events,
  so our API requires the full `PoolKey`. Request: an index or API from hook address (and token pair) to pool keys.

## 7. Testnet liquidity

There were no seeded pools with hooks we could test against, so we deployed our own: two ERC-20 test tokens, nine
fixture hooks (CREATE2 salts mined for each permission set), nine pools initialized at 1:1, and liquidity through
`PoolModifyLiquidityTest`, all from one Foundry script
([`DeployFixtures.s.sol`](contracts/script/DeployFixtures.s.sol)). TODO(denis): time this took.

Request: **seeded public test pools on testnets**, including a few reference hooks (fixed fee, dynamic fee, a
sender-aware hook), plus a faucet for the test tokens they use.

## 8. Agent and API angle

What would make v4 easier for AI agents:
- **A Trading API that works on testnets**, so agents can be built and tested without real funds.
- **Structured simulation results**: quote plus which hooks ran, which permissions they hold, and gas used, as JSON
  rather than a bare `amountOut`.
- **Clearer revert reasons from hooks**: a decoded `WrappedError` (hook address, callback, inner reason) in API and
  simulation responses.
- **Hook metadata by address** (section 6), so an agent can decide whether to route through a pool before quoting.

## 9. Bugs and blockers

TODO(denis): exact errors, revert messages, versions and time lost. Candidates from the build:
- viem rejected v4 addresses written with wrong mixed-case checksums.
- Probe transactions needed a gas limit above `estimateGas` because the quote runs outside the swap's gas cap.
- Hook reverts arriving as `WrappedError`, which made out-of-gas hard to tell from a revert (section 3).

## 10. Top three requests

1. **Hook-aware quoting or an output-changing-hook flag** in V4Quoter and the Trading API (section 5).
2. **A public hook registry / risk signal and a pools-by-hook index** (section 6).
3. **Testnet support in the Trading API, plus seeded test pools with reference hooks** (sections 7 and 8).
