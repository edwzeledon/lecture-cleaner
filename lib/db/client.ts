// lib/db/client.ts
// SQLite database client singleton

import Database from 'better-sqlite3';
import { initializeDatabase } from './schema';

let db: Database.Database | null = null;
type SqlParameters = Record<string, string | number | bigint | Buffer | null>;

/**
 * Get the database instance (singleton)
 */
export function getDatabase(): Database.Database {
  if (!db) {
    db = initializeDatabase();
  }
  return db;
}

/**
 * Close the database connection
 */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/**
 * Run a database transaction
 */
export function transaction<T>(fn: () => T): T {
  const database = getDatabase();
  return database.transaction(fn)();
}

/**
 * Execute a prepared statement with error handling
 */
export function safeRun(sql: string, params: SqlParameters = {}): Database.RunResult {
  const database = getDatabase();
  try {
    const stmt = database.prepare(sql);
    return stmt.run(params);
  } catch (error) {
    console.error('Database error:', error);
    throw error;
  }
}

/**
 * Execute a query and return all results
 */
export function safeAll<T>(sql: string, params: SqlParameters = {}): T[] {
  const database = getDatabase();
  try {
    const stmt = database.prepare(sql);
    return stmt.all(params) as T[];
  } catch (error) {
    console.error('Database error:', error);
    throw error;
  }
}

/**
 * Execute a query and return first result
 */
export function safeGet<T>(sql: string, params: SqlParameters = {}): T | undefined {
  const database = getDatabase();
  try {
    const stmt = database.prepare(sql);
    return stmt.get(params) as T | undefined;
  } catch (error) {
    console.error('Database error:', error);
    throw error;
  }
}
