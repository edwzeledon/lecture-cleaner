import fs from 'node:fs';
import path from 'node:path';
import { ConfigurationError } from '../processing/errors';
import { readLimits, type OperationLimits } from '../processing/operation-limits';

export interface LocalConfig {
  cwd: string; dbPath: string; jobsDir: string; outputsDir: string;
  host: string; port: number; redisUrl: string; managedRedis: boolean;
  limits: OperationLimits; env: NodeJS.ProcessEnv;
}
/** Resolve existing ancestors first, including symlinks whose final leaf is absent. */
function canonical(file: string): string {
  try { return fs.realpathSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ConfigurationError('Storage path is inaccessible.');
    const parent = path.dirname(file);
    if (parent === file) throw new ConfigurationError('Storage path is inaccessible.');
    return path.join(canonical(parent),path.basename(file));
  }
}
export function resolveLocalConfig(cwd: string, env: NodeJS.ProcessEnv): LocalConfig {
  cwd = canonical(path.resolve(cwd));
  const portText = env.PORT ?? '3000', port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigurationError('PORT must be an integer from 1 to 65535.');
  }
  const host = env.HOST ?? '127.0.0.1';
  if (!['127.0.0.1','localhost','::1'].includes(host)) throw new ConfigurationError('HOST must be a local loopback address.');
  let redis: URL;
  try { redis = new URL(env.REDIS_URL ?? 'redis://127.0.0.1:6379/0'); }
  catch { throw new ConfigurationError('REDIS_URL must be a valid Redis URL.'); }
  if (!['redis:','rediss:'].includes(redis.protocol) || !/^\/(\d+)?$/.test(redis.pathname || '/') ||
      redis.search || redis.hash || !redis.hostname || Number(redis.port || 6379) < 1) {
    throw new ConfigurationError('REDIS_URL must use redis:// or rediss:// with an integer database and no query.');
  }
  const managedRedis = redis.protocol === 'redis:' && ['localhost','127.0.0.1'].includes(redis.hostname) &&
    Number(redis.port || 6379) === 6379 && Number(redis.pathname.slice(1)) === 0 && !redis.username && !redis.password;
  const resolve = (value: string) => canonical(path.resolve(cwd,value));
  const outputsDir = resolve(env.OUTPUTS_DIR ?? 'public/outputs');
  if (outputsDir !== resolve('public/outputs')) throw new ConfigurationError('Local OUTPUTS_DIR must equal the canonical project public/outputs root.');
  const dbPath = resolve(env.DB_PATH ?? 'data/lecture-cleaner.db');
  const jobsDir = resolve(env.JOBS_DATA_DIR ?? 'data/jobs');
  const redisUrl = managedRedis ? 'redis://127.0.0.1:6379/0' : redis.toString();
  const childEnv={...env};delete childEnv.LECTURE_LOCAL_WEB_BRIDGE;
  return {cwd,dbPath,jobsDir,outputsDir,host,port,redisUrl,managedRedis,limits:readLimits(env),
    env:{...childEnv,DB_PATH:dbPath,JOBS_DATA_DIR:jobsDir,OUTPUTS_DIR:outputsDir,REDIS_URL:redisUrl}};
}
