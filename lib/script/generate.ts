import {
  AnalogyProposal, LectureContext, LectureScript, QuizQuestion, ReviewMode, Scene, TranscriptSegment,
} from '@/lib/types';
import { isInterruption } from '@/lib/processing/errors';
import { writeDiagnostic, safeDiagnostic } from '@/lib/processing/diagnostics';
import { createOperationContext, runOperation, throwIfInterrupted, type OperationContext } from '@/lib/processing/operation';
import { GeminiClient, JsonGenerator } from '@/lib/gemini';
import {
  buildOutlinePrompt, buildReviewScriptPrompt, buildAuditPrompt, buildRepairScenesPrompt, buildQuizPrompt,
  buildAnalogyPrompt, BUDGET_RANGE,
} from '@/lib/gemini/prompts';
import { estimateMinutes } from '@/lib/duration';
import {
  validateOutline, validateReviewScript, validateReviewScenes, validateCoverage, validateQuiz, validateAnalogies,
  Outline,
} from './schema';

async function requestDocument(generator: JsonGenerator, prompt: string, pdf: Buffer, context?: OperationContext) {
  const root = context ?? createOperationContext();
  try {
    // The SDK adapter owns one deadline across upload, polling and backoff.
    // Injected generators receive the same per-request boundary.
    const result = generator instanceof GeminiClient
      ? await generator.generateJsonWithDocument(prompt, pdf, root)
      : await runOperation(root, 'model', child => generator.generateJsonWithDocument(prompt, pdf, child));
    throwIfInterrupted(root);
    return result;
  } finally { if (!context) await root.scope.close(); }
}

function optionalFailure(error: unknown, context?: OperationContext): void {
  if (context) throwIfInterrupted(context);
  if (isInterruption(error)) throw error;
  writeDiagnostic('pipeline', safeDiagnostic(error));
}

export function formatTranscript(segments: TranscriptSegment[]): string {
  return segments
    .map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.speaker}: ${s.text}`)
    .join('\n');
}

// Fraction of the SHORTER source range that must overlap for two scenes to be
// considered the same span of the lecture.
const OVERLAP_THRESHOLD = 0.5;
// Jaccard token similarity above which two narrations are treated as duplicates.
const SIMILARITY_THRESHOLD = 0.6;

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
  );
}

/**
 * Fraction of the shorter source range covered by the intersection of the two
 * [sourceStart, sourceEnd] ranges. Zero when they don't overlap or either has
 * zero duration.
 */
function rangeOverlapFraction(a: Scene, b: Scene): number {
  if (
    a.sourceStart === undefined || a.sourceEnd === undefined ||
    b.sourceStart === undefined || b.sourceEnd === undefined
  ) {
    return 0; // no range on either side → only text similarity can match
  }
  const overlap = Math.min(a.sourceEnd, b.sourceEnd) - Math.max(a.sourceStart, b.sourceStart);
  if (overlap <= 0) return 0;
  const shorter = Math.min(a.sourceEnd - a.sourceStart, b.sourceEnd - b.sourceStart);
  if (shorter <= 0) return 0;
  return overlap / shorter;
}

/** Jaccard similarity of the two narrations' lowercased word sets. */
function narrationSimilarity(a: Scene, b: Scene): number {
  const setA = tokenSet(a.narration);
  const setB = tokenSet(b.narration);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const t of setA) if (setB.has(t)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isDuplicate(candidate: Scene, other: Scene): boolean {
  return (
    (candidate.originalSlide !== undefined && candidate.originalSlide === other.originalSlide) ||
    rangeOverlapFraction(candidate, other) > OVERLAP_THRESHOLD ||
    narrationSimilarity(candidate, other) > SIMILARITY_THRESHOLD
  );
}

/**
 * Drop repair scenes that duplicate an existing scene or an already-accepted
 * repair scene. Duplicate = both scenes share the same `originalSlide` (same
 * deck page already covered) OR source-range overlap > 50% of the shorter
 * range OR narration Jaccard similarity > 0.6. Genuinely-new scenes are kept,
 * preserving the conservative-content principle (only remove restatements,
 * never new teaching content).
 */
export function filterDuplicateScenes(existing: Scene[], additional: Scene[]): Scene[] {
  const accepted: Scene[] = [];
  for (const candidate of additional) {
    const dup =
      existing.some((s) => isDuplicate(candidate, s)) ||
      accepted.some((s) => isDuplicate(candidate, s));
    if (!dup) accepted.push(candidate);
  }
  return accepted;
}

// ---- v4 slides-first review generation ------------------------------------

export interface ReviewScriptInputs {
  context: LectureContext;
  deckPdf: Buffer;
  pageCount: number;
  segments: TranscriptSegment[] | null; // null/empty → slides-only job
  notesText: string | null;
  mode: ReviewMode;
}

export interface ReviewScriptResult {
  script: LectureScript;
  warnings: string[];
  /** Clamped word target the review was written against. */
  targetWords: number;
  /** The outline's one-sentence justification for the chosen length. */
  targetRationale: string;
  /** Active-recall questions, or null when quiz generation degraded (see warnings). */
  quiz: QuizQuestion[] | null;
}

export function countNarrationWords(scenes: Scene[]): number {
  return scenes.reduce((sum, s) => sum + s.narration.split(/\s+/).filter(Boolean).length, 0);
}

/** Insert repair scenes at the end of their section, ordered by originalSlide (missing → last). */
export function insertRepairScenes(scenes: Scene[], repairs: Scene[]): Scene[] {
  const result = [...scenes];
  const bySection = new Map<string, Scene[]>();
  for (const r of repairs) {
    const group = bySection.get(r.sectionTitle!) ?? [];
    group.push(r);
    bySection.set(r.sectionTitle!, group);
  }
  for (const [section, group] of bySection) {
    group.sort((a, b) => (a.originalSlide ?? Infinity) - (b.originalSlide ?? Infinity));
    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i].sectionTitle === section) {
        result.splice(i + 1, 0, ...group);
        break;
      }
    }
  }
  return result;
}

/**
 * Splice each analogy in as the opening scene of its target section (i.e.
 * immediately before the first scene whose sectionTitle matches). A proposal
 * whose section isn't found is skipped silently — validateAnalogies already
 * filtered these; this is belt-and-braces. Pure; exported for tests.
 */
export function insertAnalogyScenes(scenes: Scene[], analogies: AnalogyProposal[]): Scene[] {
  const result = [...scenes];
  for (const proposal of analogies) {
    const idx = result.findIndex((s) => s.sectionTitle === proposal.sectionTitle);
    if (idx === -1) continue;
    result.splice(idx, 0, {
      kind: 'analogy',
      slideTitle: proposal.title,
      slideBullets: proposal.bullets,
      narration: proposal.narration,
      sectionTitle: proposal.sectionTitle,
      imagePrompt: proposal.imagePrompt,
    });
  }
  return result;
}

/** Overshoot up to this factor of the target ships as-is (inside wpm measurement noise). */
export const TRIM_TOLERANCE = 1.1;

/** Advisory threshold for individual scene narration length. */
export const SCENE_WORDS_ADVISORY = 110;

/**
 * Scene-level priority trim: within the tolerance band the script ships
 * unchanged; past it, scenes are dropped from the lowest-priority outline
 * sections (tail-first) until the total fits the target. Never dropped: the
 * roadmap (first) and checklist (last) scenes, scenes in `protectedScenes`
 * (audit repairs, matched by object identity), and the last surviving scene
 * of any section — the roadmap slide advertises every section, so a section
 * may shrink but never vanish. May return a partial trim still over target;
 * the caller warns.
 */
export function trimToTarget(
  scenes: Scene[],
  outline: Outline,
  target: number,
  protectedScenes: Set<Scene> = new Set()
): { scenes: Scene[]; dropped: Scene[] } {
  if (countNarrationWords(scenes) <= target * TRIM_TOLERANCE) return { scenes: [...scenes], dropped: [] };

  const priorityOf = new Map(outline.sections.map((s) => [s.title, s.priority]));
  const kept = [...scenes];
  const dropped: Scene[] = [];

  // Recomputed each round: lowest priority first, then tail→head.
  // O(n²) per round, O(n³) worst case — immaterial at n≈30.
  const nextCandidate = () =>
    kept
      .map((s, i) => ({ s, i, p: priorityOf.get(s.sectionTitle!) }))
      .filter(
        ({ s, i, p }) =>
          p !== undefined &&
          i !== 0 &&
          i !== kept.length - 1 &&
          !protectedScenes.has(s) &&
          kept.filter((o) => o.sectionTitle === s.sectionTitle).length > 1
      )
      .sort((a, b) => b.p! - a.p! || b.i - a.i)[0];

  while (countNarrationWords(kept) > target) {
    const next = nextCandidate();
    if (!next) break;
    kept.splice(next.i, 1);
    dropped.push(next.s);
  }
  return { scenes: kept, dropped };
}

/**
 * Outline-first review generation: the outline call plans the topic sections
 * AND chooses the total length for this specific deck (clamped to the mode's
 * guard range), a second call writes the arc-structured script following it,
 * an audit pass repairs exam-critical omissions, and a post-repair trim drops
 * low-priority scenes when the script runs more than 10% over the target —
 * repairs, the roadmap/checklist, and each section's last scene are never
 * dropped. A final call writes active-recall quiz questions against the
 * finished scene order. Length handling and the quiz are advisory: they warn,
 * they never fail the job.
 */
export async function generateFinalReviewScript(
  generator: JsonGenerator,
  inputs: ReviewScriptInputs, context?: OperationContext,
): Promise<Omit<ReviewScriptResult, 'quiz'>> {
  const warnings: string[] = [];
  const range = BUDGET_RANGE[inputs.mode];
  const transcriptText =
    inputs.segments && inputs.segments.length > 0 ? formatTranscript(inputs.segments) : null;

  // 1. Outline (load-bearing: invalid → stage fails). It chooses the length.
  const outlineRaw = await requestDocument(generator,
    buildOutlinePrompt(inputs.context, inputs.pageCount, transcriptText, inputs.notesText, inputs.mode),
    inputs.deckPdf, context
  );
  const outline = validateOutline(outlineRaw, inputs.pageCount);
  const target = Math.min(range.max, Math.max(range.min, outline.totalWords));
  if (target !== outline.totalWords) {
    warnings.push(
      `Outline proposed ${outline.totalWords} words — clamped to ${target} (${inputs.mode} range ${range.min}-${range.max}).`
    );
  }
  const allocated = outline.sections.reduce((sum, s) => sum + s.wordAllocation, 0);
  if (target === outline.totalWords && allocated > target * 1.25) {
    warnings.push(`Outline allocates ${allocated} words (target ${target}).`);
  }
  // When clamped, hand the script prompt an internally consistent outline:
  // clamped total, allocations rescaled from what the model ACTUALLY allocated
  // (robust even when its allocations don't sum to its own totalWords).
  const promptOutline: Outline =
    target === outline.totalWords
      ? outline
      : {
          ...outline,
          totalWords: target,
          sections: outline.sections.map((s) => ({
            ...s,
            wordAllocation:
              allocated > 0 ? Math.round((s.wordAllocation * target) / allocated) : s.wordAllocation,
          })),
        };

  // 2. Script following the outline (load-bearing: invalid → stage fails).
  const raw = await requestDocument(generator,
    buildReviewScriptPrompt(inputs.context, inputs.pageCount, transcriptText, inputs.notesText, promptOutline, target),
    inputs.deckPdf, context
  );
  let script = validateReviewScript(raw, inputs.pageCount);
  if (!transcriptText && script.qa.length > 0) script = { ...script, qa: [] };

  // Section-rename drift: scenes whose sectionTitle the outline never named
  // are untrimmable (trimToTarget can't budget or drop what it doesn't know).
  const outlineSections = new Set(outline.sections.map((s) => s.title));
  const roadmapSection = script.scenes[0].sectionTitle!;
  const checklistSection = script.scenes[script.scenes.length - 1].sectionTitle!;
  const unknownSections = [
    ...new Set(
      script.scenes
        .map((s) => s.sectionTitle!)
        .filter((t) => t !== roadmapSection && t !== checklistSection && !outlineSections.has(t))
    ),
  ];
  if (unknownSections.length > 0) {
    warnings.push('Script invented sections not in the outline (exempt from trimming).');
  }

  // 3. Audit → 4. repair (both degrade gracefully). Accepted repairs are
  // exam-critical by construction → protected from the trim below.
  let protectedScenes = new Set<Scene>();
  const auditRaw = await requestDocument(generator, buildAuditPrompt(script), inputs.deckPdf, context);
  let missing: ReturnType<typeof validateCoverage> | null = null;
  try {
    missing = validateCoverage(auditRaw);
  } catch (error) {
    optionalFailure(error, context);
    warnings.push('Coverage audit response was invalid — skipping coverage repair.');
  }
  if (missing && missing.length > 0) {
    const bodySections = new Set(script.scenes.map((s) => s.sectionTitle!));
    bodySections.delete(script.scenes[0].sectionTitle!);
    bodySections.delete(script.scenes[script.scenes.length - 1].sectionTitle!);

    const repairRaw = await requestDocument(generator,
      buildRepairScenesPrompt(missing, [...bodySections], target),
      inputs.deckPdf, context
    );
    let additional: Scene[] | null = null;
    try {
      additional = validateReviewScenes((repairRaw as { scenes?: unknown })?.scenes ?? [], inputs.pageCount);
    } catch (error) {
      optionalFailure(error, context);
      warnings.push('Coverage repair response was invalid — no repair scenes added.');
    }
    if (additional) {
      const inBody: Scene[] = [];
      for (const cand of additional) {
        if (bodySections.has(cand.sectionTitle!)) inBody.push(cand);
        else warnings.push('Repair scene was dropped (not a body section).');
      }
      const deduped = filterDuplicateScenes(script.scenes, inBody);
      if (deduped.length > 0) {
        protectedScenes = new Set(deduped);
        script = { ...script, scenes: insertRepairScenes(script.scenes, deduped) };
      }
    }
  }

  // 5. Trim AFTER repair (replaces v5 compression): advisory, never fails.
  if (context) throwIfInterrupted(context);
  const { scenes: trimmed, dropped } = trimToTarget(script.scenes, outline, target, protectedScenes);
  if (dropped.length > 0) {
    script = { ...script, scenes: trimmed };
    warnings.push(`Trimmed ${dropped.length} scene(s) to fit the ${target}-word target.`);
  }

  // 6. Analogy scenes (degrades gracefully): one section-opening everyday-life
  // metaphor per body section. Runs AFTER the trim and BEFORE the quiz call
  // AND before the word-count/long-scene checks below — those must measure
  // the FINAL scene array, since analogy narration legitimately counts
  // toward the total and is itself subject to the per-scene advisory.
  // Skip entirely (no call, no warning) when there are no body sections to
  // open with an analogy — e.g. a roadmap+checklist-only script.
  const analogyBodySections = new Set(script.scenes.map((s) => s.sectionTitle!));
  analogyBodySections.delete(script.scenes[0].sectionTitle!);
  analogyBodySections.delete(script.scenes[script.scenes.length - 1].sectionTitle!);
  if (analogyBodySections.size > 0) {
    try {
      const analogyRaw = await requestDocument(generator, buildAnalogyPrompt(script), inputs.deckPdf, context);
      const analogies = validateAnalogies(analogyRaw, script);
      if (analogies.length === 0) {
        warnings.push('Analogy generation produced no usable analogies — the review ships without analogy scenes.');
      } else {
        script = { ...script, scenes: insertAnalogyScenes(script.scenes, analogies) };
      }
    } catch (error) {
      optionalFailure(error, context);
      warnings.push('Analogy generation failed — the review ships without analogy scenes.');
    }
  }

  // Word-count and per-scene advisories run against the FINAL scene array
  // (post-trim, post-analogy-splice) so analogy narration is reflected.
  const words = countNarrationWords(script.scenes);
  if (words > target) {
    warnings.push(
      `Narration is ${words} words (target ${target}) — output may run ~${estimateMinutes(words)} minutes.`
    );
  }

  // Check for individual scenes exceeding advisory threshold
  const longScenes = script.scenes
    .map((s) => countNarrationWords([s]))
    .filter((w) => w > SCENE_WORDS_ADVISORY);
  if (longScenes.length > 0) {
    const max = Math.max(...longScenes);
    warnings.push(
      `${longScenes.length} scene(s) exceed ${SCENE_WORDS_ADVISORY} words of narration (longest ${max}) — long scenes hold one still image for 50+ seconds.`
    );
  }

  return { script, warnings, targetWords: target, targetRationale: outline.rationale };
}

/** Quiz depends on the final scene order and may be independently retried. */
export async function generateReviewQuiz(
  generator: JsonGenerator, script: LectureScript, deckPdf: Buffer, context?: OperationContext,
): Promise<{ quiz: QuizQuestion[] | null; warning?: string }> {
  try {
    const quizRaw = await requestDocument(generator, buildQuizPrompt(script), deckPdf, context);
    const questions = validateQuiz(quizRaw, script);
    return questions.length > 0 ? { quiz: questions } : {
      quiz: null, warning: 'Quiz generation produced no usable questions — the review ships without checkpoints.',
    };
  } catch (error) {
    optionalFailure(error, context);
    return { quiz: null, warning: 'Quiz generation failed — the review ships without checkpoint questions.' };
  }
}

/** Compatibility API preserving the original prompt sequence. */
export async function generateReviewScript(generator: JsonGenerator, inputs: ReviewScriptInputs, context?: OperationContext): Promise<ReviewScriptResult> {
  const result = await generateFinalReviewScript(generator, inputs, context);
  const quiz = await generateReviewQuiz(generator, result.script, inputs.deckPdf, context);
  return { ...result, warnings: quiz.warning ? [...result.warnings, quiz.warning] : result.warnings, quiz: quiz.quiz };
}
