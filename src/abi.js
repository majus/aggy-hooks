import { parseAbi } from 'viem';

export const quoterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
]);

export const stateViewAbi = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);

export const probeAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function probe(PoolKey key, bool zeroForOne, uint128 amountIn, bytes hookData, uint256 swapGasLimit)',
  'event QuoteFailed()',
  'event Probed(uint256 quotedOut, uint256 realizedIn, uint256 realizedOut, uint256 swapGasUsed)',
  'event SwapReverted(uint256 quotedOut, bytes revertData, uint256 swapGasUsed)',
  'error InputExceeded(uint256 owed, uint256 max)',
]);

export const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
