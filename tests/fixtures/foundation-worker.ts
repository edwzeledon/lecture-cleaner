import { channel } from 'node:diagnostics_channel';
import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createCommandHost, createLauncherCommandHost } from '../../lib/processing/command-host';
import { runCommand } from '../../lib/processing/subprocess';
import { createOperationContext, runOperation } from '../../lib/processing/operation';

const [root, mode] = process.argv.slice(2);
if (mode === 'before-register') {
  channel('child_process').subscribe(event => {
    const child = (event as {process:ChildProcess}).process;
    child.once('spawn', () => {
      writeFileSync(path.join(root, 'before-register'), String(child.pid));
      process.kill(process.pid, 'SIGSTOP');
    });
  });
}
const host = mode.startsWith('ipc') ? createLauncherCommandHost() : createCommandHost({
  ...(mode === 'throwing' && { onCleanupUncertain() { throw new Error('private diagnostic'); } }),
  registerGuard(identity) {
    writeFileSync(path.join(root, 'registered'), JSON.stringify(identity));
    if (mode === 'unacked') return new Promise<void>(() => {});
    return Promise.resolve();
  },
  onWorkloadCleaned(_identity, evidence) {
    writeFileSync(path.join(root, 'cleaned'), JSON.stringify(evidence));
  },
});
const ctx = createOperationContext({ commandHost: host, emit() {}, limits: { shutdown: 700, 'scene-render': mode === 'ipc-timeout' ? 1200 : 60000 } });
void runOperation(ctx, 'scene-render', child =>
  runCommand('/bin/sh', ['-c','exec "$@" >/dev/null 2>&1','fixture',process.execPath,'--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'tests/fixtures/stubborn-process.ts',
    root, mode === 'throwing' || mode === 'default-fatal' ? 'strip' : 'stay'], child)
).catch(() => { writeFileSync(path.join(root, 'settled'), 'failed'); }).finally(() => {
  if (process.connected) process.disconnect();
});
