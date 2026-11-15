import fs from 'node:fs';
import { LocalLauncherError } from './failures';
import path from 'node:path';
import { ConfigurationError } from '../processing/errors';
import { readLimits, type OperationLimits } from '../processing/operation-limits';

export interface LocalConfig {
  cwd: string; dbPath: string; jobsDir: string; outputsDir: string;
  host: string; port: number; redisUrl: string; managedRedis: boolean;
  limits: OperationLimits; env: NodeJS.ProcessEnv;
  /** Isolated process fixtures only; never used by ordinary local development. */
  testComposeProject?: string;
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
    throw new LocalLauncherError('invalid-port');
  }
  const configuredHost = env.HOST ?? '127.0.0.1';
  if (!['127.0.0.1','localhost','::1'].includes(configuredHost)) throw new ConfigurationError('HOST must be a local loopback address.');
  const host = configuredHost === 'localhost' ? '127.0.0.1' : configuredHost;
  const testPort = env.LECTURE_TEST_MANAGED_REDIS_PORT, testProject = env.LECTURE_TEST_COMPOSE_PROJECT;
  const testManaged = testPort !== undefined || testProject !== undefined;
  if (testManaged && (env.NODE_ENV !== 'test' || env.LECTURE_TEST_ADAPTER !== 'frozen' ||
      !testPort || !/^\d+$/.test(testPort) || Number(testPort) < 1 || Number(testPort) > 65535 || Number(testPort) === 6379 ||
      !testProject || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(testProject) || env.REDIS_URL !== undefined)) {
    throw new ConfigurationError('Invalid isolated managed Redis configuration.');
  }
  const defaultRedis = testManaged ? `redis://127.0.0.1:${Number(testPort)}/0` : 'redis://127.0.0.1:6379/0';
  let redis: URL;
  try { redis = new URL(env.REDIS_URL ?? defaultRedis); }
  catch { throw new ConfigurationError('REDIS_URL must be a valid Redis URL.'); }
  if (!['redis:','rediss:'].includes(redis.protocol) || !/^\/(\d+)?$/.test(redis.pathname || '/') ||
      redis.search || redis.hash || !redis.hostname || Number(redis.port || 6379) < 1) {
    throw new ConfigurationError('REDIS_URL must use redis:// or rediss:// with an integer database and no query.');
  }
  const managedRedis = testManaged || redis.protocol === 'redis:' && ['localhost','127.0.0.1'].includes(redis.hostname) &&
    Number(redis.port || 6379) === 6379 && Number(redis.pathname.slice(1)) === 0 && !redis.username && !redis.password;
  const resolve = (value: string) => canonical(path.resolve(cwd,value));
  const outputsDir = resolve(env.OUTPUTS_DIR ?? 'public/outputs');
  if (outputsDir !== resolve('public/outputs')) throw new LocalLauncherError('invalid-outputs');
  const dbPath = resolve(env.DB_PATH ?? 'data/lecture-cleaner.db');
  const jobsDir = resolve(env.JOBS_DATA_DIR ?? 'data/jobs');
  const redisUrl = managedRedis ? defaultRedis : redis.toString();
  const childEnv={...env};delete childEnv.LECTURE_LOCAL_WEB_BRIDGE;
  if(childEnv.HOST==='localhost')childEnv.HOST=host;
  return {cwd,dbPath,jobsDir,outputsDir,host,port,redisUrl,managedRedis,limits:readLimits(env),
    ...(testManaged ? {testComposeProject:testProject} : {}),
    env:{...childEnv,...(testManaged ? {REDIS_TEST_PORT:String(Number(testPort))} : {}),DB_PATH:dbPath,JOBS_DATA_DIR:jobsDir,OUTPUTS_DIR:outputsDir,REDIS_URL:redisUrl}};
}
