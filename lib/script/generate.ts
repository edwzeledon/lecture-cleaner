import { LectureContext, LectureScript, ReviewMode, Scene, TranscriptSegment } from '@/lib/types';
import { JsonGenerator } from '@/lib/gemini';
import {
  buildOutlinePrompt, buildReviewScriptPrompt, buildAuditPrompt, buildRepairScenesPrompt,
  buildCompressionPrompt, WORD_BUDGETS, budgetMinutes,
} from '@/lib/gemini/prompts';
import { validateOutline, validateReviewScript, validateReviewScenes, validateCoverage } from './schema';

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
 * Outline-first review generation: an outline call plans the topic sections and
 * word allocations, a second call writes the arc-structured script following it,
 * an audit pass repairs exam-critical omissions (inserted at the end of their
 * body section), and a post-repair word-budget check triggers at most one
 * compression retry (never truncation — over-budget only warns).
 */
export async function generateReviewScript(
  generator: JsonGenerator,
  inputs: ReviewScriptInputs
): Promise<ReviewScriptResult> {
  const warnings: string[] = [];
  const budget = WORD_BUDGETS[inputs.mode];
  const transcriptText =
    inputs.segments && inputs.segments.length > 0 ? formatTranscript(inputs.segments) : null;

  // 1. Outline (load-bearing: invalid → stage fails).
  const outlineRaw = await generator.generateJsonWithDocument(
    buildOutlinePrompt(inputs.context, inputs.pageCount, transcriptText, inputs.notesText, budget),
    inputs.deckPdf
  );
  const outline = validateOutline(outlineRaw, inputs.pageCount);
  const allocated = outline.sections.reduce((sum, s) => sum + s.wordAllocation, 0);
  if (allocated > budget * 1.25) {
    warnings.push(`Outline allocates ${allocated} words (budget ${budget}).`);
  }

  // 2. Script following the outline (load-bearing: invalid → stage fails).
  const raw = await generator.generateJsonWithDocument(
    buildReviewScriptPrompt(inputs.context, inputs.pageCount, transcriptText, inputs.notesText, outline, budget),
    inputs.deckPdf
  );
  let script = validateReviewScript(raw, inputs.pageCount);
  if (!transcriptText && script.qa.length > 0) script = { ...script, qa: [] };

  // 3. Audit → 4. repair (both degrade gracefully).
  const auditRaw = await generator.generateJsonWithDocument(buildAuditPrompt(script), inputs.deckPdf);
  let missing: ReturnType<typeof validateCoverage> | null = null;
  try {
    missing = validateCoverage(auditRaw);
  } catch {
    warnings.push('Coverage audit response was invalid — skipping coverage repair.');
  }
  if (missing && missing.length > 0) {
    const bodySections = new Set(script.scenes.map((s) => s.sectionTitle!));
    bodySections.delete(script.scenes[0].sectionTitle!);
    bodySections.delete(script.scenes[script.scenes.length - 1].sectionTitle!);

    const repairRaw = await generator.generateJsonWithDocument(
      buildRepairScenesPrompt(missing, [...bodySections], budget),
      inputs.deckPdf
    );
    let additional: Scene[] | null = null;
    try {
      additional = validateReviewScenes((repairRaw as { scenes?: unknown })?.scenes ?? [], inputs.pageCount);
    } catch {
      warnings.push('Coverage repair response was invalid — no repair scenes added.');
    }
    if (additional) {
      const inBody: Scene[] = [];
      for (const cand of additional) {
        if (bodySections.has(cand.sectionTitle!)) inBody.push(cand);
        else warnings.push(`Repair scene for section "${cand.sectionTitle}" was dropped (not a body section).`);
      }
      const deduped = filterDuplicateScenes(script.scenes, inBody);
      if (deduped.length > 0) {
        script = { ...script, scenes: insertRepairScenes(script.scenes, deduped) };
      }
    }
  }

  // 5. Budget check AFTER repair: at most one compression call, warn never truncate.
  if (countNarrationWords(script.scenes) > budget) {
    const compressedRaw = await generator.generateJson(buildCompressionPrompt(script, budget));
    let compressed: LectureScript | null = null;
    try {
      compressed = validateReviewScript(compressedRaw, inputs.pageCount);
    } catch {
      warnings.push('Compression response was invalid — keeping the uncompressed script.');
    }
    if (compressed && countNarrationWords(compressed.scenes) < countNarrationWords(script.scenes)) {
      script = { ...script, scenes: compressed.scenes };
    }
    const words = countNarrationWords(script.scenes);
    if (words > budget) {
      warnings.push(
        `Narration is ${words} words (budget ${budget}) — output may exceed ${budgetMinutes(inputs.mode)} minutes.`
      );
    }
  }

  return { script, warnings };
}
