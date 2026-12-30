import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts', 'src/**/*.e2e-spec.ts'],
    env: { LOG_LEVEL: 'silent' },
    testTimeout: 30000,
    hookTimeout: 30000
  }
});