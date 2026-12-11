import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/**/*.test.{ts,tsx}', 'packages/**/*.test.{ts,tsx}', 'dev/vendure-store/test/**/*.test.ts', 'deploy/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    passWithNoTests: true,
    // The shared agent host caps test workers at 2.
    maxWorkers: 2,
  },
});
