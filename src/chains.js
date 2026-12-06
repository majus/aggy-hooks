import { getAddress } from 'viem';

const addr = (a) => getAddress(a);

/**
 * Fixed map of known Uniswap v4 networks. SUPPORTED_CHAINS enables a subset by slug.
 * The native currency is 0x0000000000000000000000000000000000000000.
 */
export const CHAIN_MAP = {
  'unichain-sepolia': {
    slug: 'unichain-sepolia',
    chainId: 1301,
    testnet: true,
    name: 'Unichain Sepolia',
    rpcEnv: 'RPC_UNICHAIN_SEPOLIA', // secret holding the RPC URL
    nativeSymbol: 'ETH',
    // Wallet must hold at least this much native currency (wei) to be considered funded.
    minWalletBalance: 100_000_000_000_000n, // 0.0001 ETH
    contracts: {
      poolManager: addr('0x00b036b58a818b1bc34d502d3fe730db729e62ac'),
      v4Quoter: addr('0x572b9cdbcd8c2b8f3fe849b9d250f35284455d7f'),
      stateView: addr('0xc199f1072a74d4e905aba1a84d9a45e2546b6222'),
      poolModifyLiquidityTest: addr('0x5fa728c0a5cfd51bee4b060773f50554c0c8a7ab'),
      aggyProbe: addr('0xde0edc7ca6191e53e9c7c360df917c2a7b7dc01f'),
    },
    probeTokens: [
      { address: addr('0x201d8edcc2771ab0b09966d23ae973eebb541ef0'), symbol: 'tUSD', maxProbeAmount: 10n ** 18n, defaultProbeAmount: 1_000_000_000_000_000n },
      { address: addr('0xc3e3820a727b746dbed2b34ac2cac138a9dc41d7'), symbol: 'tETH', maxProbeAmount: 10n ** 18n, defaultProbeAmount: 1_000_000_000_000_000n },
    ],
  },
};

/** Chains enabled by config, keyed by slug. Slugs match case-insensitively. */
export function enabledChains(cfg) {
  const out = {};
  for (const slug of cfg.supportedChains) {
    if (CHAIN_MAP[slug]) out[slug] = CHAIN_MAP[slug];
  }
  return out;
}

/** @returns the chain entry for a user-supplied slug, or null when unknown or not enabled. */
export function resolveChain(cfg, slug) {
  if (typeof slug !== 'string') return null;
  return enabledChains(cfg)[slug.trim().toLowerCase()] ?? null;
}

export function publicChain(chain) {
  return {
    slug: chain.slug,
    chain_id: chain.chainId,
    testnet: chain.testnet,
    probe_tokens: chain.probeTokens.map((t) => ({
      address: t.address,
      symbol: t.symbol,
      max_probe_amount: t.maxProbeAmount.toString(),
      default_probe_amount: t.defaultProbeAmount.toString(),
    })),
  };
}
