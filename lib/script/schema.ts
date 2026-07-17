import { LectureScript, Scene, QaItem } from '@/lib/types';

export interface MissingTopic {
  topic: string;
  sourceStart?: number;
  sourceEnd?: number;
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
    const sourceStart = num(raw.sourceStart ?? 0, `scene[${i}].sourceStart`);
    const sourceEnd = num(raw.sourceEnd ?? 0, `scene[${i}].sourceEnd`);
    if (sourceEnd < sourceStart)
      throw new Error(`Invalid script: scene[${i}] sourceEnd < sourceStart`);
    const scene: Scene = {
      slideNumber: Math.max(1, Math.round(num(raw.slideNumber ?? 1, `scene[${i}].slideNumber`))),
      narration: str(raw.narration, `scene[${i}].narration`),
      sourceStart,
      sourceEnd,
    };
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
    const item: MissingTopic = { topic: str(raw.topic, `missingTopics[${i}].topic`) };
    if (raw.sourceStart !== undefined) item.sourceStart = num(raw.sourceStart, `missingTopics[${i}].sourceStart`);
    if (raw.sourceEnd !== undefined) item.sourceEnd = num(raw.sourceEnd, `missingTopics[${i}].sourceEnd`);
    return item;
  });
}

/** v4 review scenes: originalSlide (validated against the deck) XOR generated slide spec. */
export function validateReviewScenes(data: unknown, pageCount: number): Scene[] {
  if (!Array.isArray(data)) throw new Error('Invalid script: scenes must be an array');
  return data.map((raw, i) => {
    if (!isObj(raw)) throw new Error(`Invalid script: scene ${i} is not an object`);
    const scene: Scene = { narration: str(raw.narration, `scene[${i}].narration`) };

    if (raw.originalSlide !== undefined && raw.originalSlide !== null) {
      const page = Math.round(num(raw.originalSlide, `scene[${i}].originalSlide`));
      if (page < 1 || page > pageCount) {
        throw new Error(`Invalid script: scene[${i}].originalSlide ${page} outside 1-${pageCount}`);
      }
      scene.originalSlide = page;
    }
    if (typeof raw.slideTitle === 'string' && raw.slideTitle.trim() !== '') scene.slideTitle = raw.slideTitle;
    if (Array.isArray(raw.slideBullets)) scene.slideBullets = raw.slideBullets.map((b) => String(b));
    if (scene.originalSlide === undefined && scene.slideTitle === undefined) {
      throw new Error(`Invalid script: scene[${i}] needs originalSlide or slideTitle`);
    }

    if (raw.sourceStart !== undefined && raw.sourceStart !== null) {
      scene.sourceStart = num(raw.sourceStart, `scene[${i}].sourceStart`);
      scene.sourceEnd = num(raw.sourceEnd ?? raw.sourceStart, `scene[${i}].sourceEnd`);
      if (scene.sourceEnd < scene.sourceStart) {
        throw new Error(`Invalid script: scene[${i}] sourceEnd < sourceStart`);
      }
    }
    return scene;
  });
}

export function validateReviewScript(data: unknown, pageCount: number): LectureScript {
  if (!isObj(data)) throw new Error('Invalid script: not an object');
  const scenes = validateReviewScenes(data.scenes ?? undefined, pageCount);
  if (scenes.length === 0) throw new Error('Invalid script: scenes must be non-empty');
  return { scenes, qa: validateQa(data.qa) };
}
