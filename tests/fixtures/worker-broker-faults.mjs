// Loaded only by the integration harness via the child's fixed --import argument.
import bull from 'bullmq';
import Database from 'better-sqlite3';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const file = name => path.join(process.env.RECOVERY_TEST_ROOT, name);
const mode = readFileSync(file('broker-fault'), 'utf8');
const { Queue, Worker } = bull;
const originalClose = Queue.prototype.close;
Queue.prototype.close = async function () {
  writeFileSync(file('producer-closing'), '');
  if (mode === 'init') {
    while (!existsSync(file('release-close'))) await delay(10);
  }
  await originalClose.call(this);
  writeFileSync(file('producer-closed'), '');
};
if (mode === 'init') {
  Queue.prototype.waitUntilReady = async function () { throw Error('private-init-failure'); };
} else if (mode === 'run') {
  const closeDb = Database.prototype.close;
  Database.prototype.close = function () {
    const result = closeDb.call(this);
    writeFileSync(file('database-closed'), '');
    return result;
  };
  Worker.prototype.run = async function () {
    this.emit('error', Error('private-transient-event'));
    writeFileSync(file('transient-event'), '');
    while (!existsSync(file('reject-run'))) await delay(10);
    throw Error('private-intake-failure');
  };
} else if (mode === 'read') {
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function (sql) {
    if (existsSync(file('break-authority-read')) && /select[\s\S]+from\s+jobs\b/i.test(sql)) {
      throw Error('private-settlement-read');
    }
    return prepare.call(this, sql);
  };
}
