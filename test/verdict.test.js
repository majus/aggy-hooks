import { describe, expect, it } from 'vitest';
import { deviationBps, revertReason, verdictFor } from '../src/probes/verdict.js';

describe('deviationBps', () => {
  it('matches the simple formula when realized_in == probe_size', () => {
    expect(deviationBps(1000n, 100n, 970n, 100n)).toBe(300);
    expect(deviationBps(1000n, 100n, 1000n, 100n)).toBe(0);
  });
  it('is negative when overpaid', () => {
    expect(deviationBps(1000n, 100n, 1020n, 100n)).toBe(-200);
  });
  it('judges per unit of input when the hook took less input than specified', () => {
    // swapped only half the input and got half the quote: not a deviation
    expect(deviationBps(1000n, 50n, 500n, 100n)).toBe(0);
  });
  it('returns null when nothing was consumed', () => {
    expect(deviationBps(1000n, 0n, 0n, 100n)).toBeNull();
  });
});

describe('verdictFor', () => {
  it('applies the tolerance on both sides', () => {
    expect(verdictFor(50, 50)).toBe('as_quoted');
    expect(verdictFor(-50, 50)).toBe('as_quoted');
    expect(verdictFor(51, 50)).toBe('underpaid');
    expect(verdictFor(-51, 50)).toBe('overpaid');
    expect(verdictFor(null, 50)).toBeNull();
  });
});

describe('revertReason', () => {
  const sel = '0xabcdef12';
  it('prefers input_exceeded, then out_of_gas, else the hex', () => {
    expect(revertReason('0xabcdef12' + '00'.repeat(64), 100, 2_000_000, sel)).toBe('input_exceeded');
    expect(revertReason('0xdeadbeef', 1_800_000, 2_000_000, sel)).toBe('out_of_gas');
    expect(revertReason('0xdeadbeef', 1_799_999, 2_000_000, sel)).toBe('0xdeadbeef');
  });
});
