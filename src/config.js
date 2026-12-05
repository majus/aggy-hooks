const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

/** Reads the §2.1 configuration variables from the Worker env, with the documented defaults. */
export function loadConfig(env) {
  return {
    freeCredits: int(env.FREE_CREDITS, 20),
    probeCredits: int(env.PROBE_CREDITS, 5),
    supportedChains: (env.SUPPORTED_CHAINS ?? 'unichain-sepolia')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    maxProbeSizes: int(env.MAX_PROBE_SIZES, 5),
    toleranceBps: int(env.DEVIATION_TOLERANCE_BPS, 50),
    probeGasLimit: int(env.PROBE_GAS_LIMIT, 2_000_000),
    syncTimeoutS: int(env.PROBE_SYNC_TIMEOUT_S, 25),
    idempotencyTtlH: int(env.IDEMPOTENCY_TTL_H, 24),
    emailFrom: env.EMAIL_FROM ?? 'no-reply@aggy.site',
  };
}
