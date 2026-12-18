import Database from 'better-sqlite3';
import { appendFileSync } from 'fs';

/** Test-only wrapper around SQLite statement calls, including transaction BEGIN/COMMIT. */
export function observeSqliteBusy(logPath: string): void {
  const db = new Database(':memory:');
  type Method = (this: unknown, ...args: unknown[]) => unknown;
  const prototype = Object.getPrototypeOf(db.prepare('SELECT 1')) as Record<string, Method>;
  for (const name of ['run', 'get', 'all', 'iterate']) {
    const original = prototype[name];
    prototype[name] = function (this: unknown, ...args: unknown[]) {
      try { return Reflect.apply(original, this, args); }
      catch (error) {
        if ((error as { code?: string })?.code?.startsWith('SQLITE_BUSY')) appendFileSync(logPath, `${name}\n`);
        throw error;
      }
    };
  }
  db.close();
}
