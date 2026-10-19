import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    // Same aliases as apps/dashboard/tsconfig.json, so dashboard logic is unit-testable here.
    alias: {
      '@core': path.join(root, 'src'),
      '@': path.join(root, 'apps', 'dashboard'),
    },
  },
  test: {
    include: [
      'tests/unit/**/*.test.ts',
      'tests/integration/**/*.test.ts',
      'apps/dashboard/tests/**/*.test.ts',
    ],
    environment: 'node',
    setupFiles: ['tests/setup/no-network.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Integration tests spawn processes and git worktrees; keep files isolated but bounded.
    pool: 'forks',
    maxWorkers: 4,
  },
});
