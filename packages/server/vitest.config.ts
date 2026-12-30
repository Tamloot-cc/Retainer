import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Local runs read DATABASE_URL from the repository's .env, like `pnpm dev`.
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile) && !process.env.CI) process.loadEnvFile(envFile);

// Tests import the MIT packages from source so they never run against a
// stale build.
const alias = {
  '@retainer/runner/gmail-contract': fileURLToPath(
    new URL('../runner/src/gmail-contract.ts', import.meta.url),
  ),
  '@retainer/runner/gmail': fileURLToPath(new URL('../runner/src/gmail.ts', import.meta.url)),
  '@retainer/extension/gmail-provider': fileURLToPath(
    new URL('../extension/src/gmail-provider.ts', import.meta.url),
  ),
  '@retainer/extension/model': fileURLToPath(new URL('../extension/src/model.ts', import.meta.url)),
  '@retainer/runner/tamloot-contract': fileURLToPath(
    new URL('../runner/src/tamloot-contract.ts', import.meta.url),
  ),
  '@retainer/runner/tamloot': fileURLToPath(new URL('../runner/src/tamloot.ts', import.meta.url)),
  '@retainer/runner/agent': fileURLToPath(new URL('../runner/src/agent.ts', import.meta.url)),
  '@retainer/runner/job': fileURLToPath(new URL('../runner/src/job.ts', import.meta.url)),
  '@retainer/runner/granola-contract': fileURLToPath(
    new URL('../runner/src/granola-contract.ts', import.meta.url),
  ),
  '@retainer/runner/granola': fileURLToPath(new URL('../runner/src/granola.ts', import.meta.url)),
  '@retainer/runner/enrichment-contract': fileURLToPath(
    new URL('../runner/src/enrichment-contract.ts', import.meta.url),
  ),
  '@retainer/runner/enrichment': fileURLToPath(
    new URL('../runner/src/enrichment.ts', import.meta.url),
  ),
  '@retainer/runner/treg-contract': fileURLToPath(
    new URL('../runner/src/treg-contract.ts', import.meta.url),
  ),
  '@retainer/runner/treg': fileURLToPath(new URL('../runner/src/treg.ts', import.meta.url)),
  '@retainer/runner/resend-inbox-contract': fileURLToPath(
    new URL('../runner/src/resend-inbox-contract.ts', import.meta.url),
  ),
  '@retainer/runner/resend-inbox': fileURLToPath(
    new URL('../runner/src/resend-inbox.ts', import.meta.url),
  ),
  '@retainer/extension/whatsapp-provider': fileURLToPath(
    new URL('../extension/src/whatsapp-provider.ts', import.meta.url),
  ),
  '@retainer/runner/whatsapp-contract': fileURLToPath(
    new URL('../runner/src/whatsapp-contract.ts', import.meta.url),
  ),
  '@retainer/runner/whatsapp': fileURLToPath(new URL('../runner/src/whatsapp.ts', import.meta.url)),
  '@retainer/runner/webhooks': fileURLToPath(new URL('../runner/src/webhooks.ts', import.meta.url)),
  '@retainer/extension': fileURLToPath(new URL('../extension/src/index.ts', import.meta.url)),
  '@retainer/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
  '@retainer/sdk': fileURLToPath(new URL('../sdk/src/index.ts', import.meta.url)),
  '@retainer/agent/rds-iam': fileURLToPath(new URL('../agent/src/rds-iam.ts', import.meta.url)),
  '@retainer/agent/runtime': fileURLToPath(new URL('../agent/src/runtime.ts', import.meta.url)),
  '@retainer/agent': fileURLToPath(new URL('../agent/src/index.ts', import.meta.url)),
};

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          globalSetup: ['test/global-setup.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
