import { defineConfig } from 'vitest/config';
import path from 'path';
export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname) } },
  test: { include: ['tests/worker-recovery.integration.test.ts'], fileParallelism: false, testTimeout: 600_000, hookTimeout: 90_000 },
});
