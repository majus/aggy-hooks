# Uniswap Developer Feedback

Feedback from building [Aggy Hooks](README.md): a service that sends a V4Quoter quote and a tiny real swap through a
Uniswap v4 hooked pool in the same transaction and reports how far the realized output is from the quote. Built on
Unichain Sepolia with `v4-core`, `v4-periphery` (V4Quoter, StateView, PoolModifyLiquidityTest), Foundry and viem.

## What worked well

- **Flash accounting is a clean model for a probe.** `unlock` -> `swap` -> read `BalanceDelta` -> `settle`/`take`
  made it easy to measure exactly what a swap consumed and paid out, without routers in between
  ([`AggyProbe.unlockCallback`](contracts/src/AggyProbe.sol#L105-L135)).
- **Hook permissions in the address** make free, read-only inspection possible: from a `PoolKey` alone we can say
  which callbacks a hook can run and whether it can change swap output ([`src/inspect.js`](src/inspect.js#L9-L30)).
- **Testnet deployment on Unichain Sepolia** has the full periphery (PoolManager, V4Quoter, StateView, test
  routers), so fork tests and live e2e tests run against the real contracts.
- **`StateView`** saves writing `extsload` slot math off-chain.

## Friction and suggestions

1. **V4Quoter runs the hook, and that is not obvious.** We first assumed a quote ignores hook fees. It does not:
   any fee or rebate that is the same for every caller is already in the quote. Only sender-aware or
   state-dependent behaviour diverges. The quoter docs could state plainly what a quote does and does not include
   for hooked pools, and that a hook can detect the quoter (`sender == quoter`) and act differently.
2. **Hook reverts are wrapped.** A revert inside a hook surfaces as `WrappedError(target, selector, reason, details)`,
   so out-of-gas and a deliberate revert look alike. We had to infer out-of-gas from gas used (>= 90% of the cap).
   A short "decoding hook failures" page with the error layout and an example decoder would help.
3. **Quoting inside a transaction costs gas you cannot cap separately.** `quoteExactInputSingle` works by
   revert-and-decode and runs the hook; when the quote and the swap share a transaction, the gas estimate has to
   leave headroom for both. A note on quoter gas cost and on calling it on-chain (it is not `view`) would help.
4. **Mining hook addresses is required but scattered.** Each fixture hook needed a CREATE2 salt whose address carries
   its permission bits. `HookMiner` exists, but a canonical Foundry script for "deploy hook + initialize pool + add
   liquidity on testnet" in the docs would save time ([our version](contracts/script/DeployFixtures.s.sol)).
5. **PoolKey sharp edges.** `currency0 < currency1` and the `PoolId` encoding (`keccak256(abi.encode(key))`) need to
   match exactly off-chain. A reference JS/viem `computePoolId` and `hookPermissions` helper in the SDK docs would
   prevent mismatches.
6. **Addresses per chain.** We copied v4 addresses into two places (Foundry deployments and the Worker chain map).
   A machine-readable address registry (JSON per chain, versioned) would make that less error-prone.
7. **Exact-input sign convention.** `amountSpecified < 0` means exact input. It is documented, but an explicit
   `exactInput` example next to `SwapParams` would have saved a round of debugging deltas.

## AI-assisted development

We used the Uniswap AI skills (`v4-security-foundations`, `swap-integration`, `viem-integration`, pinned in
[`skills-lock.json`](skills-lock.json)). The v4 security checklist was useful for reviewing the probe contract
(only-PoolManager callback, owner-only probe, delta checks). The skills could cover quoter behaviour with hooks
(point 1) and hook error decoding (point 2), which is where we spent the most time.
