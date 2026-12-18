import { ConfigurationError } from './errors';

const defaults = {
  model: 300000, image: 300000, tts: 180000, pdf: 600000, 'slide-render': 120000,
  'scene-render': 900000, probe: 30000, decode: 1800000, integrity: 1800000, stitch: 1800000,
  chapters: 1800000, 'final-validation': 1800000, publication: 1800000, 'db-completion': 30000,
  dependency: 30000, startup: 120000, shutdown: 30000,
};

export type OperationName = keyof typeof defaults;
export type OperationLimits = Record<OperationName, number>;

const prefix = 'LECTURE_TIMEOUT_';
const names = new Map(Object.keys(defaults).map(name => [
  prefix + name.toUpperCase().replaceAll('-', '_') + '_MS', name as OperationName,
]));

function validate(ms: number): number {
  if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647) {
    throw new ConfigurationError('Operation limits must be whole milliseconds between 1 and 2147483647.');
  }
  return ms;
}

export function readLimits(env: NodeJS.ProcessEnv = process.env, overrides: Partial<OperationLimits> = {}): OperationLimits {
  const result = { ...defaults };
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(prefix)) continue;
    const name = names.get(key);
    if (!name) throw new ConfigurationError('Unknown operation timeout setting.');
    result[name] = validate(value !== undefined && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(defaults, name)) throw new ConfigurationError('Unknown operation timeout override.');
    result[name as OperationName] = validate(value);
  }
  return result;
}
