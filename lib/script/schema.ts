import { LectureScript, Scene, QaItem } from '@/lib/types';

export interface MissingTopic {
  topic: string;
  sourceStart?: number;
  sourceEnd?: number;
}

export interface OutlineSection {
  title: string;
  deckPages: [number, number];
  priority: number;
  wordAllocation: number;
}

export interface Outline {
  sections: OutlineSection[];
  /** The agent's self-chosen total narration word count (pre-clamp). */
  totalWords: number;
  /** One-sentence justification for the chosen length. */
  rationale: string;
}

/** Structural checks only — allocation-sum vs budget is the caller's warning, not a failure. */
export function validateOutline(data: unknown, pageCount: number): Outline {
  if (!isObj(data) || !Array.isArray(data.sections) || data.sections.length === 0) {
    throw new Error('Invalid outline: sections must be a non-empty array');
  }
  const sections = data.sections.map((raw, i): OutlineSection => {
    if (!isObj(raw)) throw new Error(`Invalid outline: section ${i} is not an object`);
    const title = str(raw.title, `sections[${i}].title`);
    const pagesRaw = raw.deckPages;
    if (!Array.isArray(pagesRaw) || pagesRaw.length !== 2) {
      throw new Error(`Invalid outline: sections[${i}].deckPages must be [first, last]`);
    }
    const first = Math.round(num(pagesRaw[0], `sections[${i}].deckPages[0]`));
    const last = Math.round(num(pagesRaw[1], `sections[${i}].deckPages[1]`));
    if (first < 1 || last > pageCount || last < first) {
      throw new Error(`Invalid outline: sections[${i}].deckPages [${first}, ${last}] outside 1-${pageCount}`);
    }
    const wordAllocation = Math.round(num(raw.wordAllocation, `sections[${i}].wordAllocation`));
    if (wordAllocation < 0) throw new Error(`Invalid outline: sections[${i}].wordAllocation must be >= 0`);
    return { title, deckPages: [first, last], priority: num(raw.priority ?? 2, `sections[${i}].priority`), wordAllocation };
  });
  const totalWords = Math.round(num(data.totalWords, 'totalWords'));
  if (totalWords <= 0) throw new Error('Invalid outline: totalWords must be > 0');
  const rationale = str(data.rationale, 'rationale');
  return { sections, totalWords, rationale };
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
    scene.sectionTitle = str(raw.sectionTitle, `scene[${i}].sectionTitle`);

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
  // v5 arc: contiguous sections; roadmap (first) and checklist (last) are generated slides.
  const seen = new Set<string>();
  let prev: string | null = null;
  for (const [i, s] of scenes.entries()) {
    const t = s.sectionTitle!;
    if (t !== prev) {
      if (seen.has(t)) throw new Error(`Invalid script: section "${t}" is not contiguous (scene ${i})`);
      seen.add(t);
      prev = t;
    }
  }
  if (!scenes[0].slideTitle) throw new Error('Invalid script: first scene must be a generated roadmap slide');
  if (!scenes[scenes.length - 1].slideTitle) {
    throw new Error('Invalid script: last scene must be a generated checklist slide');
  }
  return { scenes, qa: validateQa(data.qa) };
}
