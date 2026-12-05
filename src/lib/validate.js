import { getAddress, isAddress } from 'viem';
import { badRequest } from './errors.js';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const UINT24_MAX = 0xffffff;

/** Accepts lower-case or correctly checksummed addresses; returns the checksummed form. */
export function parseAddress(value, field) {
  if (typeof value !== 'string' || !isAddress(value)) {
    throw badRequest(`${field} must be a 20-byte hex address`);
  }
  return getAddress(value.toLowerCase());
}

/** Decimal string (or safe integer) -> bigint, > 0 and <= max. */
export function parseAmount(value, field, max) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !/^[0-9]{1,78}$/.test(value)) {
    throw badRequest(`${field} must be a decimal string`);
  }
  const n = BigInt(value);
  if (n <= 0n) throw badRequest(`${field} must be greater than zero`);
  if (max !== undefined && n > max) throw badRequest(`${field} must be at most ${max}`, 'probe_too_large');
  return n;
}

export function parseHex(value, field) {
  if (value === undefined) return '0x';
  if (typeof value !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(value)) throw badRequest(`${field} must be 0x-prefixed hex bytes`);
  if (value.length > 2 + 2 * 8192) throw badRequest(`${field} is too long`);
  return value.toLowerCase();
}

/** Validates the v4 pool key. currency0 must sort strictly below currency1, as v4 requires. */
export function parsePoolKey(pool) {
  if (!pool || typeof pool !== 'object') throw badRequest('pool or pool_id is required');
  const key = {
    hooks: parseAddress(pool.hooks, 'pool.hooks'),
    currency0: parseAddress(pool.currency0, 'pool.currency0'),
    currency1: parseAddress(pool.currency1, 'pool.currency1'),
    fee: pool.fee,
    tickSpacing: pool.tick_spacing,
  };
  if (!Number.isInteger(key.fee) || key.fee < 0 || key.fee > UINT24_MAX) throw badRequest('pool.fee must be an integer from 0 to 16777215');
  if (!Number.isInteger(key.tickSpacing) || key.tickSpacing < 1 || key.tickSpacing > 32767) {
    throw badRequest('pool.tick_spacing must be an integer from 1 to 32767');
  }
  if (BigInt(key.currency0) >= BigInt(key.currency1)) throw badRequest('pool.currency0 must be lower than pool.currency1');
  return key;
}

export function parseEmail(value) {
  if (typeof value !== 'string') throw badRequest('email is required');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('email is not valid');
  return email;
}

export async function readJson(c) {
  try {
    const body = await c.req.json();
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return body;
  } catch {
    throw badRequest('Body must be a JSON object');
  }
}
