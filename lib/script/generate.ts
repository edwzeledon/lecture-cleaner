import { LectureContext, LectureScript, TranscriptSegment } from '@/lib/types';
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
    script = {
      ...script,
      scenes: [...script.scenes, ...additional].sort((a, b) => a.sourceStart - b.sourceStart),
    };
  }

  return script;
}
