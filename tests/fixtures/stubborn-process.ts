import { spawn } from 'node:child_process';
import { existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const [root, mode = 'stay', role = 'leader'] = process.argv.slice(2);
process.on('SIGTERM', () => writeFileSync(join(root, role + '-term'), String(Date.now())));
setInterval(() => {}, 60_000);
if (role === 'leader') {
  const env = { ...process.env };
  if (mode === 'strip') delete env.LECTURE_GUARD_WITNESS;
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], root, mode, 'descendant'], {
    detached: mode === 'escape', stdio: 'ignore', env,
  });
  child.unref();
  if (mode === 'leader-exit' || mode === 'escape') {
    writeFileSync(join(root, role), String(process.pid));
    const ready = setInterval(() => {
      if (existsSync(join(root, 'descendant'))) { clearInterval(ready); process.exit(0); }
    }, 10);
  }
}
writeFileSync(join(root, role), String(process.pid));

if (role === 'leader' && process.env.RECOVERY_TEST_ROOT && process.env.LECTURE_GUARD_WITNESS) {
  const [guardId,processStartToken]=process.env.LECTURE_GUARD_WITNESS.split('/');
  appendFileSync(join(root,'guards.jsonl'),JSON.stringify({guardId,processStartToken,pid:process.ppid,pgid:process.ppid,
    payloadPid:process.pid,...JSON.parse(process.env.LC_TEST_RUN||'{}')})+'\n');
}
