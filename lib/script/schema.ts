import { LectureScript, Scene, QaItem } from '@/lib/types';

export interface MissingTopic {
  topic: string;
  sourceStart: number;
  sourceEnd: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function num(v: unknown, field: string): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || Number.isNaN(n)) throw new Error(`Invalid script: ${field} must be a number`);
  return n;
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`Invalid script: ${field} must be a non-empty string`);
  return v;
}

export function validateScenes(data: unknown): Scene[] {
  if (!Array.isArray(data)) throw new Error('Invalid script: scenes must be an array');
  return data.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`Invalid script: scene ${i} is not an object`);
    const scene: Scene = {
      slideNumber: Math.max(1, Math.round(num(raw.slideNumber ?? 1, `scene[${i}].slideNumber`))),
      narration: str(raw.narration, `scene[${i}].narration`),
      sourceStart: num(raw.sourceStart ?? 0, `scene[${i}].sourceStart`),
      sourceEnd: num(raw.sourceEnd ?? 0, `scene[${i}].sourceEnd`),
    };
    if (scene.sourceEnd < scene.sourceStart)
      throw new Error(`Invalid script: scene[${i}] sourceEnd < sourceStart`);
    if (typeof raw.slideTitle === 'string' && raw.slideTitle.trim() !== '') scene.slideTitle = raw.slideTitle;
    if (Array.isArray(raw.slideBullets)) scene.slideBullets = raw.slideBullets.map((b) => String(b));
    return scene;
  });
}

function validateQa(data: unknown): QaItem[] {
  if (data === undefined || data === null) return [];
  if (!Array.isArray(data)) throw new Error('Invalid script: qa must be an array');
  return data.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`Invalid script: qa[${i}] is not an object`);
    return {
      question: str(raw.question, `qa[${i}].question`),
      answer: str(raw.answer, `qa[${i}].answer`),
      timestamp: num(raw.timestamp ?? 0, `qa[${i}].timestamp`),
    };
  });
}

export function validateLectureScript(data: unknown): LectureScript {
  if (!isObj(data)) throw new Error('Invalid script: not an object');
  const scenes = validateScenes(data.scenes ?? undefined);
  if (scenes.length === 0) throw new Error('Invalid script: scenes must be non-empty');
  return { scenes, qa: validateQa(data.qa) };
}

export function validateCoverage(data: unknown): MissingTopic[] {
  if (!isObj(data) || !Array.isArray(data.missingTopics)) return [];
  return data.missingTopics.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`Invalid coverage: item ${i} is not an object`);
    return {
      topic: str(raw.topic, `missingTopics[${i}].topic`),
      sourceStart: num(raw.sourceStart ?? 0, `missingTopics[${i}].sourceStart`),
      sourceEnd: num(raw.sourceEnd ?? 0, `missingTopics[${i}].sourceEnd`),
    };
  });
}
