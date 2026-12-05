# Aggy Hooks contracts

Foundry project. See the root [README](../README.md#uniswap-v4-integration-where-to-look) for line-level pointers.

- [`src/AggyProbe.sol`](src/AggyProbe.sol) - V4Quoter quote + real v4 swap in one transaction
- [`src/fixtures/FixtureHooks.sol`](src/fixtures/FixtureHooks.sol) - test hooks, one per verdict
- [`script/DeployFixtures.s.sol`](script/DeployFixtures.s.sol) - deploys AggyProbe, tokens, hooks (CREATE2-mined) and pools
- [`test/AggyProbe.fork.t.sol`](test/AggyProbe.fork.t.sol) - fork tests against Unichain Sepolia
- [`deployments/unichain-sepolia.json`](deployments/unichain-sepolia.json) - deployed addresses

```sh
git submodule update --init --recursive
set -a && . ../.dev.vars && set +a && forge test   # needs RPC_UNICHAIN_SEPOLIA
```
