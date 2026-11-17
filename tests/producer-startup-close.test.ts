import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

it('joins a producer close interleaved with the real pinned TCP-connect callback without a late unhandled initialization error', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/producer-startup-close.ts'], { encoding: 'utf8', timeout: 10_000 });
  expect(result.status,result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({ intercepted: 1, closeJoined: true });
});
