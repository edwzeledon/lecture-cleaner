import { defineConfig } from 'vitest/config';
import path from 'path';
export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname) } },
  test: { include: ['tests/worker-recovery.integration.test.ts', 'tests/worker-orchestrator.integration.test.ts', 'tests/worker-competing.integration.test.ts', 'tests/runtime-foundation.integration.test.ts', 'tests/worker-shutdown.integration.test.ts', 'tests/local-recovery.integration.test.ts'], fileParallelism: false, testTimeout: 2_400_000, hookTimeout: 90_000 },
});
