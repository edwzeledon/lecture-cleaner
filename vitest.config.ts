import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(__dirname) },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/worker-recovery.integration.test.ts', 'tests/worker-orchestrator.integration.test.ts', 'tests/worker-competing.integration.test.ts', 'tests/runtime-foundation.integration.test.ts', 'tests/worker-shutdown.integration.test.ts', 'tests/local-recovery.integration.test.ts', '**/node_modules/**'],
    fileParallelism: false, // tests share one SQLite file
    globalSetup: './tests/global-setup.ts',
    testTimeout: 120_000, // TTS + ffmpeg integration tests are slow
    env: {
      DB_PATH: '.test-artifacts/test.db',
      JOBS_DATA_DIR: '.test-artifacts/jobs',
      OUTPUTS_DIR: '.test-artifacts/outputs',
    },
  },
});
