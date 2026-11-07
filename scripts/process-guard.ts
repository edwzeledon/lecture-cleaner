// Valid plain Node syntax keeps the guard independent of transpilers and their helper processes.
async function main() {
  const { spawn } = await import('node:child_process');

  const guardId = process.argv[2];
  let admitted = false;
  let stopping = false;
  let killAt = Infinity;
  let disarm = () => {};

  function cancel(graceMs = 5000) {
    if (!admitted) process.exit(0);
    const deadline = performance.now() + graceMs;
    if (deadline < killAt) {
      killAt = deadline;
      disarm();
      const escalation = setTimeout(() => process.kill(-process.pid, 'SIGKILL'), Math.max(0, Math.ceil(deadline - performance.now())));
      disarm = () => clearTimeout(escalation);
    }
    if (!stopping) {
      stopping = true;
      // The live session leader anchors this number for the duration of the syscall.
      process.kill(-process.pid, 'SIGTERM');
    }
  }
  function send(message = {}) {
    if (!process.connected || !process.send) { cancel(5000); return; }
    process.send({ protocol:1, guardId, ...message }, undefined, undefined, error => { if (error) cancel(5000); });
  }
  process.on('disconnect', () => cancel(5000));
  process.on('SIGTERM', () => cancel(5000));
  process.on('SIGINT', () => cancel(5000));
  process.on('message', raw => {
    if (!raw || typeof raw !== 'object') return;
    const msg = Object.assign({protocol:0, guardId:'', type:'', graceMs:5000, command:'', args:[''],
      cwd:process.cwd(), env:process.env, birth:''}, raw);
    if (msg?.protocol !== 1 || msg.guardId !== guardId) return;
    if (msg.type === 'guard-cancel') { cancel(Math.max(0, Math.min(5000, msg.graceMs ?? 5000))); return; }
    if (msg.type !== 'guard-start' || admitted || stopping) return;
    admitted = true;
    try {
      const child = spawn(msg.command, msg.args, {
        cwd: msg.cwd, env: { ...(msg.env ?? process.env), LECTURE_GUARD_WITNESS: guardId + '/' + msg.birth },
        stdio: ['ignore', 'inherit', 'inherit'], detached:false,
      });
      child.once('error', error => send({type:'guard-result', code:null, missing:'code' in error && error.code === 'ENOENT'}));
      child.once('exit', code => send({type:'guard-result',code}));
    } catch { send({type:'guard-result', code:null}); }
  });
  if (!process.connected) process.exit(0);
  send({type:'guard-ready'});

}
void main();
