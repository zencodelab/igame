import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The integration tests share one Postgres database, so files run one at a time.
    fileParallelism: false,
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 30_000,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://fairline:fairline@localhost:54329/fairline_test',
      BLOCKED_COUNTRIES: 'XX',
    },
  },
});
