import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

it('joins a producer close interleaved with the real pinned TCP-connect callback without a late unhandled initialization error', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/producer-startup-close.ts'], { encoding: 'utf8', timeout: 10_000 });
  expect(result.status,result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({ intercepted: 1, closeJoined: true });
});

it.each(['redis','rediss'])('closes %s during reconnect delay without a new socket attempt and preserves the original startup error',scheme=>{
  const result=spawnSync(process.execPath,['--import','tsx','tests/fixtures/producer-refused-close.ts',scheme],{encoding:'utf8',timeout:10_000});
  expect(result.status,result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({netAttempts:scheme==='redis'?1:0,tlsAttempts:scheme==='rediss'?1:0,closeJoined:true,originalErrorPreserved:true});
});
