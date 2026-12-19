import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false, // the test files share one database
    testTimeout: 30_000, // a cold database can be slow on the first run
  },
});
