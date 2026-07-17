import { LectureContext, LectureScript } from '@/lib/types';
import { MissingTopic } from '@/lib/script/schema';

/** Total narration word budget ≈ 20 minutes at edge-tts speaking pace. */
export const WORD_BUDGET = 2800;

export const REVIEW_SYSTEM_PROMPT = `You are an expert lecturer creating a SHORT REVIEW VIDEO from a slide deck (and, when provided, the lecture transcript and student notes). The viewer has already studied this material once — your job is a fast, high-value refresher, NOT complete coverage.

Rules:
1. PRIORITIZE. Core concepts, definitions, worked examples, and anything the transcript shows the instructor emphasized (exam hints, "this will be on the test") come first. DROP administrative talk, tangents, redundant re-explanations, and low-value detail. It is correct to leave material out — this is a review, not a replacement.
2. HARD LENGTH BUDGET: the TOTAL narration across all scenes must be at most ${WORD_BUDGET} words (about 20 spoken minutes). Count as you write. Fewer, denser scenes beat many thin ones.
3. VISUALS. For each scene EITHER:
   - set "originalSlide" to a 1-based page number when that page is a HIGH-VALUE VISUAL you can see in the PDF (a diagram, chart, graph, worked figure, annotated example) that words alone cannot replace; OR
   - provide "slideTitle" plus 3-5 short "slideBullets" for a clean generated review slide (the default for text-heavy or bullet-point pages — re-synthesize those, do not show them verbatim).
   Never set both. Most scenes should be generated; reserve originalSlide for pages that are genuinely visual.
4. NARRATION is clear teaching prose in the instructor's voice, ready for text-to-speech: no stage directions, no markdown, spell out symbols (say "big O of n squared", not "O(n^2)").
5. TRANSCRIPT HANDLING (only when a transcript is provided): set "sourceStart"/"sourceEnd" (seconds) on each scene for the material it reviews, and put every real student question with the instructor's answer in "qa" (never in narration). When NO transcript is provided, omit sourceStart/sourceEnd and return "qa": [].

Always respond with valid JSON only, matching the schema in the user message exactly.`;

const REVIEW_JSON_SCHEMA = `{
  "scenes": [
    {
      "originalSlide": <1-based page number — ONLY for a high-value visual page; omit otherwise>,
      "slideTitle": "<title for a generated review slide — required when originalSlide is omitted>",
      "slideBullets": ["<3-5 short bullets for the generated slide>"],
      "narration": "<review narration for this scene>",
      "sourceStart": <seconds, transcript jobs only>,
      "sourceEnd": <seconds, transcript jobs only>
    }
  ],
  "qa": [
    { "question": "<student question>", "answer": "<instructor's answer, condensed>", "timestamp": <seconds> }
  ]
}`;

function contextBlock(context: LectureContext): string {
  return [
    context.courseName ? `Course: ${context.courseName}` : null,
    context.lectureTopic ? `Topic: ${context.lectureTopic}` : null,
    `Audience: ${context.audienceLevel}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildReviewScriptPrompt(
  context: LectureContext,
  pageCount: number,
  transcriptText: string | null,
  notesText: string | null
): string {
  return [
    `Lecture context:\n${contextBlock(context)}`,
    `The attached PDF is the slide deck: ${pageCount} pages. Valid originalSlide values are 1-${pageCount}.`,
    transcriptText
      ? `Lecture transcript (format: [start-end] Speaker: text) — use it for instructor emphasis, exam hints, and Q&A extraction:\n${transcriptText}`
      : `No transcript was provided: build the review purely from the deck, omit sourceStart/sourceEnd, and return "qa": [].`,
    notesText ? `Student notes (signals for what attendees found important):\n${notesText}` : null,
    `Produce the review script as JSON with this exact schema:\n${REVIEW_JSON_SCHEMA}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildAuditPrompt(script: LectureScript): string {
  const covered = script.scenes.map((s, i) => `Scene ${i + 1}: ${s.narration}`).join('\n');
  return [
    `You are auditing a REVIEW script against the attached slide deck. The script is a deliberately selective ~20-minute review, so omitting low-value detail is EXPECTED and CORRECT. A concept counts as covered when any scene conveys it in any form.`,
    `List ONLY exam-critical concepts (core definitions, central theorems/algorithms, key worked examples) that are ENTIRELY ABSENT from the script — no scene touches them at all. When in doubt, treat it as covered. An EMPTY list is the expected result for a good review script.`,
    `Script scenes:\n${covered}`,
    `Respond with JSON only: {"missingTopics": [{"topic": "<short description>"}]}`,
  ].join('\n\n');
}

export function buildRepairScenesPrompt(missingTopics: MissingTopic[]): string {
  const topics = missingTopics.map((t) => `- ${t.topic}`).join('\n');
  return [
    `The review script is missing these exam-critical concepts:\n${topics}`,
    `Using the attached slide deck, write ONE concise review scene per missing concept (same rules as before: TTS-ready narration; originalSlide only for a genuinely visual page, otherwise slideTitle + slideBullets). Keep each scene SHORT — the total script has a hard ${WORD_BUDGET}-word budget.`,
    `Respond with JSON only: {"scenes": [{"originalSlide": <n> | "slideTitle": "...", "slideBullets": ["..."], "narration": "...", "sourceStart": <s>, "sourceEnd": <s>}]}`,
  ].join('\n\n');
}

export function buildCompressionPrompt(script: LectureScript): string {
  return [
    `Rewrite the following review script so the TOTAL narration across all scenes is at most ${WORD_BUDGET} words. Keep the same scenes, order, visual choices (originalSlide / slideTitle+slideBullets), qa list, and source ranges — tighten ONLY the narration wording. Merge scenes only if two cover the same concept.`,
    `Current script JSON:\n${JSON.stringify(script)}`,
    `Respond with JSON only, in the same schema as the input.`,
  ].join('\n\n');
}
