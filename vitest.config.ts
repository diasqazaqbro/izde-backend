import { defineConfig } from 'vitest/config';

// Unit tests sit next to the code (*.spec.ts), the API tests in test/ (*.e2e-spec.ts).
// The API tests need the database from docker-compose.yml; they use <POSTGRES_DB>_test and reset it first.
export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.spec.ts', 'test/**/*.e2e-spec.ts'],
    env: { NODE_ENV: 'test' },
    globalSetup: './test/global-setup.ts',
    fileParallelism: false, // one database for all files
    hookTimeout: 30_000,
  },
});
