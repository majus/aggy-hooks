import { createPublicClient, createWalletClient, defineChain, fallback, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { upstream } from './lib/errors.js';

const clients = new Map();

function viemChain(chain, rpcUrl) {
  return defineChain({
    id: chain.chainId,
    name: chain.name,
    nativeCurrency: { name: chain.nativeSymbol, symbol: chain.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

/** Read-only client for a chain. The RPC URL comes from a secret and is never logged. */
export function publicClient(env, chain) {
  const rpc = env[chain.rpcEnv];
  if (!rpc) throw upstream(`No RPC configured for ${chain.slug}`);
  const cacheKey = `${chain.slug}:${rpc}`;
  if (!clients.has(cacheKey)) {
    clients.set(
      cacheKey,
      createPublicClient({
        chain: viemChain(chain, rpc),
        transport: fallback([http(rpc, { retryCount: 2, retryDelay: 200, timeout: 10_000 })]),
      }),
    );
  }
  return clients.get(cacheKey);
}

/** Wallet client for the probe wallet. Only the ProbeRunner Durable Object uses this. */
export function probeWallet(env, chain) {
  const account = privateKeyToAccount(env.PROBE_WALLET_KEY);
  const rpc = env[chain.rpcEnv];
  return {
    account,
    client: createWalletClient({
      account,
      chain: viemChain(chain, rpc),
      transport: http(rpc, { retryCount: 2, retryDelay: 200, timeout: 15_000 }),
    }),
  };
}

/** Run a chain read; any failure becomes a 503 upstream_unavailable without leaking the RPC URL. */
export async function rpc(fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'rpc_failure', error: String(err?.shortMessage ?? err?.message ?? err).replace(/https?:\/\/\S+/g, '<url>') }));
    throw upstream();
  }
}
