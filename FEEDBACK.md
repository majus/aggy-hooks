# Uniswap Developer Feedback

## What worked well

- v4 is deployed on four testnets, so I built and tested everything on Unichain Sepolia without real funds.
- Flash accounting tells me exactly what a swap took in and paid out, with no router in between. The core of the probe
  is about 40 lines.
- Because hook permissions are encoded in the hook address, I can tell whether a hook can change swap output from the
  `PoolKey` alone, without an RPC call.
- StateView saved me from computing storage slots myself.
- The `v4-security-foundations` skill gave me a useful checklist for the probe contract.

## Docs gaps

- The quoter docs don't say whether a quote runs the hook's `beforeSwap` and `afterSwap`, or that the hook sees the
  quoter as `sender`. I had to read `V4Quoter` and `BaseV4Quoter` to confirm both.
- There's no page on decoding hook failures. A hook revert arrives wrapped in `CustomRevert.WrappedError`, and an
  out-of-gas hook looks the same as a deliberate revert. I now infer out-of-gas from gas used
  ([`verdict.js#L21-L25`](src/probes/verdict.js#L21-L25)).
- The docs don't warn that `quoteExactInputSingle` runs the hook, so its gas has no upper bound. When the quote and the
  swap share a transaction, the gas limit has to cover both ([`runner.js#L157-L163`](src/probes/runner.js#L157-L163)).
- I wrote my own off-chain code to compute a `PoolId` and decode hook permissions
  ([`inspect.js#L10-L40`](src/inspect.js#L10-L40)). A reference implementation in the docs would prevent subtle mistakes.
- `BaseHook` and `HookMiner` have moved. Older examples and the `v4-security-foundations` skill's hook template import
  paths that no longer exist in v4-periphery `c6e4754d`, so I wrote my own hook base and salt miner
  ([`DeployFixtures.s.sol#L86-L103`](contracts/script/DeployFixtures.s.sol#L86-L103)). The docs should say where they
  live now and include a standard Foundry script that deploys a hook and a pool on a testnet.
- I copied v4 addresses by hand into two places. A versioned JSON file of addresses per chain would remove that step.

## Testnet and mainnet differences

PoolModifyLiquidityTest and PoolSwapTest exist only on testnets, so my liquidity script won't run on mainnet as it is.
I skipped PoolSwapTest and swap through PoolManager directly, which is the path the probe would use on mainnet.
I'd like the docs to recommend a production way for a contract or agent to make small swaps, with the gas and safety
trade-offs, so testnet code matches mainnet.

## Quoter and hooks

V4Quoter can't predict a hook that behaves differently for the quoter than for a real swap. My test hook that charges
by sender quotes clean and takes 3% on the real swap, and my probe measured a 299 bps gap. I'd like to know whether
Uniswap plans a quote that flags hooks able to change output.

## Hook safety and discovery

The Uniswap API routes only through reviewed hooks, but that list isn't public. Publishing it as an API or a JSON file
would let other integrators and agents use the same signal. There's also no way to find pools by hook address short of
scanning `Initialize` events. My API first required the full `PoolKey` for that reason. It now has a hook directory
(`GET /v1/hooks`), but it only knows pools that someone has inspected or probed, because I haven't built a chain-wide
`Initialize` indexer. A first-party index of pools by hook address would make that unnecessary.

## Testnet liquidity

There were no public test pools with hooks, so I deployed my own: test tokens, eight hooks and nine pools from one
Foundry script ([`DeployFixtures.s.sol`](contracts/script/DeployFixtures.s.sol)). Every integrator rebuilds the same
setup. Seeded test pools with a few reference hooks, plus a faucet for their tokens, would save that work.

## For AI agents

Agents would benefit from a Trading API that works on testnets, simulation results that list which hooks ran and how
much gas they used, and decoded hook revert reasons in API responses.

## Bugs

I used v4-core `bea7f6d1`, v4-periphery `c6e4754d`, forge 1.8.6, solc 0.8.26 and viem in a Cloudflare Worker. Nothing
blocked me for long.

| # | Error | Cause | Cost |
|---|---|---|---|
| 1 | `ls: cannot access 'lib/v4-periphery/src/utils/'` | `BaseHook` and `HookMiner` moved | I wrote my own |
| 2 | `[FAIL: assertion failed: 0x71240c4e… != 0xdc0d4282…]` | A gas-heavy hook also breaks the quote, so the probe failed at the quote, not the swap | 1 rerun |
| 3 | `[FAIL: assertion failed: 228 != 0]` | An out-of-gas hook returns a 228-byte `WrappedError`, not empty data | 1 rerun |
| 4 | `[FAIL: assertion failed: 1880674 < 1960000]` | An out-of-gas hook swap used about 94% of its gas cap, not 98% | 1 rerun |

A documented way to tell an out-of-gas hook from a hook revert would have avoided bugs 2 to 4.

## Top three requests

1. A quote that flags hooks able to change output.
2. A public list of reviewed hooks and a first-party way to find pools by hook address.
3. Testnet support in the Trading API, plus seeded test pools with reference hooks.
