import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@anything-agy/protocol': path.resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@anything-agy/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@anything-agy/hermes-adapter': path.resolve(__dirname, 'packages/hermes-adapter/src/index.ts'),
      '@anything-agy/server': path.resolve(__dirname, 'apps/server/src/app.ts'),
    },
  },
  test: {
    environment: 'node',
  },
});
