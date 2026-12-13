import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules/**', 'work/**', 'release/**', 'dist/**'],
    setupFiles: ['./tests/isolated-home.ts'],
    // USERPROFILE and native homedir() must describe the same private test home.
    pool: 'forks',
    maxWorkers: 2,
    // A single multi-file integration test can perform several native Windows ACL writes.
    testTimeout: process.platform === 'win32' ? 120_000 : 30_000,
  },
});
