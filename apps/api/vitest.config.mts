import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
export default defineConfig({
  resolve: { alias: { '@coaching/shared': resolve(import.meta.dirname, '../../packages/shared/src/index.ts') } },
  test: { include: ['test/**/*.spec.ts'], environment: 'node' },
});
