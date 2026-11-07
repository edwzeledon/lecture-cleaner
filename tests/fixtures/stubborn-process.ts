import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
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
