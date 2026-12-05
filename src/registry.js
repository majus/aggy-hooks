/**
 * Remembers an initialized pool that has a hook (hook registry). Best effort: a D1 failure must never fail
 * the inspect or probe that triggered it. Only pools StateView reported as initialized get here, so the
 * registry holds real on-chain pools and nothing a caller made up.
 */
export async function recordPool(env, chain, key, inspected) {
  const hook = inspected.hook;
  if (!inspected.initialized || !hook?.code_hash) return;
  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO hooks (chain, address, code_hash, implementation, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (chain, address) DO UPDATE SET code_hash = excluded.code_hash, implementation = excluded.implementation, last_seen = excluded.last_seen`,
      ).bind(chain.slug, hook.address, hook.code_hash, hook.implementation, now, now),
      env.DB.prepare(
        `INSERT INTO hook_pools (chain, pool_id, hook_id, currency0, currency1, fee, tick_spacing, first_seen, last_seen)
         VALUES (?, ?, (SELECT id FROM hooks WHERE chain = ? AND address = ?), ?, ?, ?, ?, ?, ?)
         ON CONFLICT (chain, pool_id) DO UPDATE SET last_seen = excluded.last_seen`,
      ).bind(chain.slug, inspected.pool_id, chain.slug, hook.address, key.currency0, key.currency1, key.fee, key.tickSpacing, now, now),
    ]);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'registry_write_failed', error: String(err?.message ?? err) }));
  }
}

