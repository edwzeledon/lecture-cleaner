import { LectureScript, Scene, QaItem, QuizQuestion, AnalogyProposal } from '@/lib/types';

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

    // v11: analogy scenes carry a kind marker and an image-generation prompt;
    // both must round-trip through persisted script.json on resume.
    if (raw.kind === 'analogy') scene.kind = 'analogy';
    if (typeof raw.imagePrompt === 'string' && raw.imagePrompt.trim() !== '') scene.imagePrompt = raw.imagePrompt;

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

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/**
 * Active-recall quiz questions. SALVAGING semantics, unlike the load-bearing
 * validators above: the quiz is an optional enhancement layered on top of an
 * already-valid script, so individual questions that fail validation are
 * silently dropped rather than aborting the whole batch. Only an unusable
 * top level throws — the caller catches that and degrades to a warning.
 */
export function validateQuiz(data: unknown, script: LectureScript): QuizQuestion[] {
  if (!isObj(data) || !Array.isArray(data.questions)) {
    throw new Error('Invalid quiz: questions must be an array');
  }

  const roadmapTitle = script.scenes[0]?.sectionTitle;
  const checklistTitle = script.scenes[script.scenes.length - 1]?.sectionTitle;

  const survivors: QuizQuestion[] = [];
  for (const raw of data.questions) {
    const q = sanitizeQuizQuestion(raw, script, roadmapTitle, checklistTitle);
    if (q) survivors.push(q);
  }

  // Cap 2 questions per sectionTitle, keeping the first 2 in input order.
  const perSection = new Map<string, number>();
  const capped: QuizQuestion[] = [];
  for (const q of survivors) {
    const count = perSection.get(q.sectionTitle) ?? 0;
    if (count >= 2) continue;
    perSection.set(q.sectionTitle, count + 1);
    capped.push(q);
  }

  // Stable sort by sceneIndex ascending.
  return capped
    .map((q, i) => ({ q, i }))
    .sort((a, b) => a.q.sceneIndex - b.q.sceneIndex || a.i - b.i)
    .map(({ q }) => q);
}

function sanitizeQuizQuestion(
  raw: unknown,
  script: LectureScript,
  roadmapTitle: string | undefined,
  checklistTitle: string | undefined
): QuizQuestion | null {
  if (!isObj(raw)) return null;
  if (!isNonEmptyString(raw.question)) return null;
  if (!isNonEmptyString(raw.explanation)) return null;
  if (!isNonEmptyString(raw.sectionTitle)) return null;
  if (!Array.isArray(raw.choices) || raw.choices.length !== 4 || !raw.choices.every(isNonEmptyString)) {
    return null;
  }
  if (!isIntInRange(raw.correctIndex, 0, 3)) return null;
  if (!isIntInRange(raw.sceneIndex, 0, script.scenes.length - 1)) return null;

  const sceneIndex = raw.sceneIndex;
  const sectionTitle = raw.sectionTitle;
  if (sectionTitle !== script.scenes[sceneIndex].sectionTitle) return null;
  if (sectionTitle === roadmapTitle || sectionTitle === checklistTitle) return null;

  return {
    sectionTitle,
    sceneIndex,
    question: raw.question,
    choices: raw.choices.slice(),
    correctIndex: raw.correctIndex,
    explanation: raw.explanation,
  };
}

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Analogy scenes: one everyday-life metaphor per body section. SALVAGING
 * semantics, same as validateQuiz — the analogy call is an optional
 * enhancement layered on top of an already-valid script, so individual items
 * that fail validation are silently dropped rather than aborting the whole
 * batch. Only an unusable top level throws — the caller catches that and
 * degrades to a warning. Validator bounds are deliberately looser than the
 * prompt's (25-120 words vs the prompt's 40-90) to salvage near-misses, and
 * `bullets` beyond the prompt's requested 1-2 lines are truncated rather
 * than rejected (real responses often emit one bullet per metaphor element).
 */
export function validateAnalogies(raw: unknown, script: LectureScript): AnalogyProposal[] {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid analogies: response must be an array');
  }

  const roadmapTitle = script.scenes[0]?.sectionTitle;
  const checklistTitle = script.scenes[script.scenes.length - 1]?.sectionTitle;
  const bodyTitles = [...new Set(script.scenes.map((s) => s.sectionTitle!))].filter(
    (t) => t !== roadmapTitle && t !== checklistTitle
  );
  const bodySet = new Set(bodyTitles);

  const survivors: AnalogyProposal[] = [];
  for (const item of raw) {
    const a = sanitizeAnalogy(item, bodySet);
    if (a) survivors.push(a);
  }

  // Cap 1 analogy per section, keeping the first valid item in input order.
  const seen = new Set<string>();
  const capped: AnalogyProposal[] = [];
  for (const a of survivors) {
    if (seen.has(a.sectionTitle)) continue;
    seen.add(a.sectionTitle);
    capped.push(a);
  }

  // Return in script section order, not response order.
  const order = new Map(bodyTitles.map((t, i) => [t, i]));
  return capped.sort((x, y) => order.get(x.sectionTitle)! - order.get(y.sectionTitle)!);
}

function sanitizeAnalogy(raw: unknown, bodySet: Set<string>): AnalogyProposal | null {
  if (!isObj(raw)) return null;
  if (!isNonEmptyString(raw.sectionTitle) || !bodySet.has(raw.sectionTitle)) return null;
  if (!isNonEmptyString(raw.title)) return null;
  if (!isNonEmptyString(raw.narration)) return null;
  const words = wordCount(raw.narration);
  if (words < 25 || words > 120) return null;
  if (!isNonEmptyString(raw.imagePrompt)) return null;
  if (!Array.isArray(raw.bullets)) return null;

  // Salvage, don't hard-drop: real responses often emit one bullet per
  // metaphor element (3+) despite the prompt asking for at most 2. Filter to
  // valid bullets, then truncate to the first 2, rather than rejecting the
  // whole item — only an item with zero valid bullets is unusable.
  const validBullets = raw.bullets.filter(
    (b): b is string => typeof b === 'string' && b.trim() !== '' && b.trim().length <= 80
  );
  if (validBullets.length === 0) return null;
  const bullets = validBullets.slice(0, 2);

  return {
    sectionTitle: raw.sectionTitle,
    title: raw.title,
    narration: raw.narration,
    bullets,
    imagePrompt: raw.imagePrompt,
  };
}
