import { defineConfig } from 'vitest/config';

// Opt-in: runs the real Claude Code CLI. Costs money. `npm run test:live`.
export default defineConfig({
  test: {
    include: ['tests/live/**/*.test.ts'],
    environment: 'node',
    testTimeout: 600_000,
    hookTimeout: 60_000,
    pool: 'forks',
    maxWorkers: 1,
  },
});
