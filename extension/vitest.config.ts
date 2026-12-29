import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    environmentOptions: { happyDOM: { url: 'https://gemini.google.com/app' } },
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.ts']
  }
});
