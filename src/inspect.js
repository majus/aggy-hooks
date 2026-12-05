import { encodeAbiParameters, keccak256, getAddress, zeroAddress } from 'viem';
import { stateViewAbi } from './abi.js';
import { publicClient, rpc } from './chain-client.js';
import { recordPool } from './registry.js';

export const DYNAMIC_FEE_FLAG = 0x800000;
// EIP-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1
const EIP1967_IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

/** Hook permission bits: the lowest 14 bits of the hook address, as Uniswap v4 defines them. */
const PERMISSION_BITS = [
  ['before_initialize', 13], ['after_initialize', 12],
  ['before_add_liquidity', 11], ['after_add_liquidity', 10],
  ['before_remove_liquidity', 9], ['after_remove_liquidity', 8],
  ['before_swap', 7], ['after_swap', 6],
  ['before_donate', 5], ['after_donate', 4],
  ['before_swap_return_delta', 3], ['after_swap_return_delta', 2],
  ['after_add_liquidity_return_delta', 1], ['after_remove_liquidity_return_delta', 0],
];

export function hookPermissions(hookAddress) {
  const bits = BigInt(hookAddress) & 0x3fffn;
  return Object.fromEntries(PERMISSION_BITS.map(([name, bit]) => [name, ((bits >> BigInt(bit)) & 1n) === 1n]));
}

/** can_change_output / can_affect_swap as defined in §5.1. */
export function swapEffects(permissions, dynamicFee) {
  const canChangeOutput =
    dynamicFee || permissions.before_swap || permissions.before_swap_return_delta || permissions.after_swap_return_delta;
  return { can_change_output: canChangeOutput, can_affect_swap: canChangeOutput || permissions.after_swap };
}

export function computePoolId(key) {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

/**
 * Computes everything §5.1 returns from the pool key, StateView and the hook's code.
 * Sends nothing on-chain. Throws 503 upstream_unavailable on RPC failure.
 */
export async function inspectPool(env, chain, key) {
  const client = publicClient(env, chain);
  const poolId = computePoolId(key);
  const dynamicFee = key.fee === DYNAMIC_FEE_FLAG;

  const [slot0] = await Promise.all([
    rpc(() => client.readContract({ address: chain.contracts.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [poolId] })),
  ]);
  const initialized = slot0[0] !== 0n;

  let hook = null;
  if (key.hooks !== zeroAddress) {
    const permissions = hookPermissions(key.hooks);
    const [code, implSlot] = await Promise.all([
      rpc(() => client.getCode({ address: key.hooks })),
      rpc(() => client.getStorageAt({ address: key.hooks, slot: EIP1967_IMPL_SLOT })),
    ]);
    const hasCode = code && code !== '0x';
    const implementation = implSlot && BigInt(implSlot) !== 0n ? getAddress('0x' + implSlot.slice(-40)) : null;
    hook = {
      address: key.hooks,
      code_hash: hasCode ? keccak256(code) : null,
      implementation,
      permissions,
      ...swapEffects(permissions, dynamicFee),
    };
  }
  const result = { chain: chain.slug, pool_id: poolId, initialized, dynamic_fee: dynamicFee, hook };
  await recordPool(env, chain, key, result);
  return result;
}
