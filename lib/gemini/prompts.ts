import { LectureContext, LectureScript } from '@/lib/types';
import { MissingTopic } from '@/lib/script/schema';

export const SCRIPT_SYSTEM_PROMPT = `You are an expert lecturer and editor. You turn raw lecture transcripts into condensed, watchable narrated lectures.

Your job:
1. Extract EVERY substantive teaching point from the transcript. Never drop content the instructor taught — definitions, explanations, worked examples, exam hints, emphasis. Compress the DELIVERY (remove filler, repetition, false starts, logistics, off-topic tangents), not the CONTENT. Target narration length: 25-35% of the transcript's word count.
2. Separate student participation: every real student question and the instructor's answer goes in the "qa" list, NOT in scene narration. Rhetorical questions the instructor asks and answers themself are lecture content, not qa.
3. Organize the lecture into scenes following the original teaching order. Each scene covers one coherent chunk and references the most relevant slide.
4. Write narration as clear teaching prose, in the instructor's voice, ready to be read aloud by a text-to-speech engine: no stage directions, no markdown, no "[pause]" annotations, spell out symbols (say "big O of n squared", not "O(n^2)").

Always respond with valid JSON only, matching the schema in the user message exactly.`;

const SCRIPT_JSON_SCHEMA = `{
  "scenes": [
    {
      "slideNumber": <1-based slide number this scene should show>,
      "narration": "<condensed teaching prose for this scene>",
      "sourceStart": <seconds into the original lecture where this material starts>,
      "sourceEnd": <seconds where it ends>,
      "slideTitle": "<short title for a generated slide>",
      "slideBullets": ["<3-5 short bullet points for a generated slide>"]
    }
  ],
  "qa": [
    { "question": "<student question, cleaned up>", "answer": "<instructor's answer, condensed>", "timestamp": <seconds> }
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

function slidesBlock(slideTexts: string[] | null): string {
  if (!slideTexts || slideTexts.length === 0) {
    return `No slide deck was provided. For EVERY scene you MUST supply "slideTitle" and "slideBullets" so slides can be generated. Number scenes' slideNumber sequentially starting at 1.`;
  }
  const listing = slideTexts
    .map((t, i) => `--- Slide ${i + 1} ---\n${t.trim() || '(no extractable text)'}`)
    .join('\n');
  return `The slide deck has ${slideTexts.length} slides. Assign each scene the most relevant slideNumber (1-${slideTexts.length}). Slide contents:\n${listing}`;
}

export function buildScriptPrompt(
  context: LectureContext,
  transcriptText: string,
  slideTexts: string[] | null,
  notesText: string | null
): string {
  return [
    `Lecture context:\n${contextBlock(context)}`,
    slidesBlock(slideTexts),
    notesText ? `Student notes (signals for what attendees found important):\n${notesText}` : null,
    `Full transcript (format: [start-end] Speaker: text):\n${transcriptText}`,
    `Produce the condensed lecture script as JSON with this exact schema:\n${SCRIPT_JSON_SCHEMA}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildCoveragePrompt(transcriptText: string, script: LectureScript): string {
  const covered = script.scenes.map((s, i) => `Scene ${i + 1}: ${s.narration}`).join('\n');
  return [
    `You are auditing a condensed lecture script for completeness. Below is the original transcript and the script's scenes.`,
    `The script is a DELIBERATE CONDENSATION of the transcript, so shorter, reworded, paraphrased, or summarized treatment of a topic is EXPECTED and CORRECT. A topic counts as COVERED whenever any scene conveys its teaching point in ANY form — even briefly, in different words, or merged into a broader scene. Do NOT report a topic just because the script phrases it differently, omits detail, or spends less time on it than the transcript.`,
    `List ONLY the SUBSTANTIVE teaching topics that are ENTIRELY ABSENT from the script — meaning no scene teaches them at all. Ignore filler, logistics, tangents, and student Q&A. When in doubt, treat the topic as covered and leave it out. An EMPTY list is the expected, correct result for a good condensed script.`,
    `Original transcript:\n${transcriptText}`,
    `Script scenes:\n${covered}`,
    `Respond with JSON only: {"missingTopics": [{"topic": "<short description>", "sourceStart": <seconds>, "sourceEnd": <seconds>}]}`,
  ].join('\n\n');
}

export function buildAdditionalScenesPrompt(
  missingTopics: MissingTopic[],
  transcriptText: string,
  slideTexts: string[] | null
): string {
  const topics = missingTopics
    .map((t) => `- ${t.topic} (transcript ${t.sourceStart}s-${t.sourceEnd}s)`)
    .join('\n');
  return [
    `A condensed lecture script missed these teaching topics:\n${topics}`,
    slidesBlock(slideTexts),
    `Original transcript:\n${transcriptText}`,
    `Write ONE scene per missing topic, same narration rules as before (condensed teaching prose, TTS-ready).`,
    `Respond with JSON only: {"scenes": [{"slideNumber": <n>, "narration": "...", "sourceStart": <s>, "sourceEnd": <s>, "slideTitle": "...", "slideBullets": ["..."]}]}`,
  ].join('\n\n');
}
