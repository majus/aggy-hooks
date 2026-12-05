import { readFileSync, existsSync } from 'node:fs';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/** Parse a KEY=VALUE file (no quoting rules beyond trimming). Missing file -> {}. */
function readEnvFile(path) {
  if (!existsSync(path)) return {};
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => l.includes('=') && !l.startsWith('#'))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
  );
}

const e2e = process.env.RUN_E2E === '1';
const devVars = e2e ? readEnvFile('.dev.vars') : {};
const wallets = e2e ? readEnvFile('wallets.keys') : {};
const migrations = await readD1Migrations('./migrations');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          JWT_SIGNING_KEY: 'test-jwt-signing-key-0123456789abcdef0123456789abcdef',
          TOKEN_PEPPER: 'test-token-pepper-0123456789abcdef0123456789abcdef',
          // Unit tests never touch the chain; e2e tests (RUN_E2E=1) use the real testnet and wallet.
          ...(e2e ? { PROBE_SYNC_TIMEOUT_S: '2' } : {}),
          PROBE_WALLET_KEY: wallets.PROBE_WALLET_KEY ?? '0x' + '11'.repeat(32),
          RPC_UNICHAIN_SEPOLIA: devVars.RPC_UNICHAIN_SEPOLIA ?? 'http://127.0.0.1:1',
        },
      },
    }),
  ],
  test: {
    setupFiles: ['./test/apply-migrations.js'],
    include: e2e ? ['test/e2e/**/*.test.js'] : ['test/**/*.test.js'],
    exclude: e2e ? [] : ['test/e2e/**', 'node_modules/**'],
    testTimeout: e2e ? 120_000 : 10_000,
  },
});
