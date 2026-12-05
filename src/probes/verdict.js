/**
 * Deviation per unit of input, so a hook that takes less input than specified is judged fairly (§5.3):
 *   deviation_bps = (quoted_out * realized_in - realized_out * probe_size) * 10000 / (quoted_out * realized_in)
 * Positive means the probe received less than quoted. BigInt division truncates toward zero.
 * Returns null when it cannot be computed (no input consumed or no quote).
 */
export function deviationBps(quotedOut, realizedIn, realizedOut, probeSize) {
  const denom = quotedOut * realizedIn;
  if (denom === 0n) return null;
  return Number(((quotedOut * realizedIn - realizedOut * probeSize) * 10_000n) / denom);
}

/** as_quoted / underpaid / overpaid for a settled probe (§5.5). */
export function verdictFor(deviation, toleranceBps) {
  if (deviation === null) return null;
  if (Math.abs(deviation) <= toleranceBps) return 'as_quoted';
  return deviation > 0 ? 'underpaid' : 'overpaid';
}

/** §5.3 step 3: out_of_gas when the reverted swap used at least 90% of the gas it was given. */
export function revertReason(revertData, swapGasUsed, gasLimit, inputExceededSelector) {
  if (revertData.toLowerCase().startsWith(inputExceededSelector)) return 'input_exceeded';
  if (swapGasUsed >= (gasLimit * 9) / 10) return 'out_of_gas';
  return revertData;
}
