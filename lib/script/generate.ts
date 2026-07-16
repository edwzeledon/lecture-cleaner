import { LectureContext, LectureScript, Scene, TranscriptSegment } from '@/lib/types';
import { JsonGenerator } from '@/lib/gemini';
import { buildScriptPrompt, buildCoveragePrompt, buildAdditionalScenesPrompt } from '@/lib/gemini/prompts';
import { validateLectureScript, validateScenes, validateCoverage } from './schema';

export interface ScriptGenInputs {
  context: LectureContext;
  segments: TranscriptSegment[];
  slideTexts: string[] | null;
  notesText: string | null;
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
    rangeOverlapFraction(candidate, other) > OVERLAP_THRESHOLD ||
    narrationSimilarity(candidate, other) > SIMILARITY_THRESHOLD
  );
}

/**
 * Drop repair scenes that duplicate an existing scene or an already-accepted
 * repair scene. Duplicate = source-range overlap > 50% of the shorter range OR
 * narration Jaccard similarity > 0.6. Genuinely-new scenes are kept, preserving
 * the conservative-content principle (only remove restatements, never new
 * teaching content).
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

/**
 * Generate the condensed lecture script, then run a coverage self-check and
 * repair any missing substantive topics (conservative-content principle).
 */
export async function generateLectureScript(
  gemini: JsonGenerator,
  inputs: ScriptGenInputs
): Promise<LectureScript> {
  const transcriptText = formatTranscript(inputs.segments);

  const raw = await gemini.generateJson(
    buildScriptPrompt(inputs.context, transcriptText, inputs.slideTexts, inputs.notesText)
  );
  let script = validateLectureScript(raw);

  const coverageRaw = await gemini.generateJson(buildCoveragePrompt(transcriptText, script));
  const missing = validateCoverage(coverageRaw);

  if (missing.length > 0) {
    const additionalRaw = await gemini.generateJson(
      buildAdditionalScenesPrompt(missing, transcriptText, inputs.slideTexts)
    );
    const additional = validateScenes(
      (additionalRaw as { scenes?: unknown })?.scenes ?? []
    );
    const deduped = filterDuplicateScenes(script.scenes, additional);
    script = {
      ...script,
      scenes: [...script.scenes, ...deduped].sort((a, b) => a.sourceStart - b.sourceStart),
    };
  }

  return script;
}
