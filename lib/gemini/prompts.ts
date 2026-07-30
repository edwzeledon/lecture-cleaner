import { LectureContext, LectureScript, ReviewMode } from '@/lib/types';
import { MissingTopic, Outline } from '@/lib/script/schema';

/** Guard rails for the outline's self-chosen totalWords — runaway protection, not steering. */
export const BUDGET_RANGE: Record<ReviewMode, { min: number; max: number }> = {
  quick: { min: 350, max: 1600 },
  standard: { min: 1000, max: 4000 },
};

/** Editorial stance each mode hands to the outline call — mode no longer fixes a length. */
export const MODE_STANCE: Record<ReviewMode, string> = {
  quick:
    'QUICK review: include only what is genuinely exam-critical — core definitions, central theorems and algorithms, and the single best worked example per concept. Drop everything else.',
  standard:
    'STANDARD review: include exam-critical material plus important supporting explanations and examples. Drop tangents, administrative talk, and low-value detail.',
};

export const REVIEW_SYSTEM_PROMPT = `You are an expert lecturer creating a SHORT REVIEW VIDEO from a slide deck (and, when provided, the lecture transcript and student notes). The viewer has already studied this material once — your job is a fast, high-value refresher, NOT complete coverage.

Rules:
1. PRIORITIZE. Core concepts, definitions, worked examples, and anything the transcript shows the instructor emphasized (exam hints, "this will be on the test") come first. DROP administrative talk, tangents, redundant re-explanations, and low-value detail. It is correct to leave material out — this is a review, not a replacement.
2. LENGTH: every request states a total narration word budget that was chosen from this deck's actual content. Count as you write — running over costs whole scenes in a later trim pass, never a rewrite. Fewer, denser scenes beat many thin ones.
3. VISUALS. For each scene EITHER:
   - set "originalSlide" to a 1-based page number when that page is a HIGH-VALUE VISUAL you can see in the PDF (a diagram, chart, graph, worked figure, annotated example) that words alone cannot replace; OR
   - provide "slideTitle" plus 3-5 short "slideBullets" for a clean generated review slide (the default for text-heavy or bullet-point pages — re-synthesize those, do not show them verbatim).
   Never set both. Most scenes should be generated; reserve originalSlide for pages that are genuinely visual.
4. NARRATION is clear teaching prose in the instructor's voice, ready for text-to-speech: no stage directions, no markdown, spell out symbols (say "big O of n squared", not "O(n^2)"). Write complete, flowing sentences — never verbless fragments or colon-chained lists read aloud. Never refer to slide numbers, "this slide", or the deck itself — teach the content directly. Keep the tone warm but calm: at most one exclamation mark in the entire script.
5. TRANSCRIPT HANDLING (only when a transcript is provided): set "sourceStart"/"sourceEnd" (seconds) on each scene for the material it reviews, and put every real student question with the instructor's answer in "qa" (never in narration). When NO transcript is provided, omit sourceStart/sourceEnd and return "qa": [].

Always respond with valid JSON only, matching the schema in the user message exactly.`;

const OUTLINE_JSON_SCHEMA = `{
  "totalWords": <total narration words you chose for the whole review>,
  "rationale": "<one sentence justifying that total from the deck's content>",
  "sections": [
    {
      "title": "<short topic-section name>",
      "deckPages": [<first page>, <last page>],
      "priority": <1 = exam-critical, 2 = important, 3 = nice-to-have>,
      "wordAllocation": <narration words allotted to this section>
    }
  ]
}`;

const REVIEW_JSON_SCHEMA = `{
  "scenes": [
    {
      "sectionTitle": "<topic section this scene belongs to>",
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

const QUIZ_JSON_SCHEMA = `{
  "questions": [
    {
      "sectionTitle": "<one of the allowed section titles, verbatim>",
      "sceneIndex": <0-based index of the scene whose content answers the question>,
      "question": "<one clear question>",
      "choices": ["<choice>", "<choice>", "<choice>", "<choice>"],
      "correctIndex": <0-3>,
      "explanation": "<one sentence: why the correct choice is right>"
    }
  ]
}`;

export const ANALOGY_JSON_SCHEMA = `[
  {
    "sectionTitle": "<one of the allowed body section titles, verbatim>",
    "title": "<2-6 word everyday-life metaphor name>",
    "narration": "<40-90 word narration: the everyday scenario first, then each element explicitly mapped onto the concept>",
    "bullets": ["<metaphor mapping in shorthand, at most 60 chars>"],
    "imagePrompt": "<1-3 sentences describing ONE concrete visual scene of the metaphor only>"
  }
]`;

/** Appended to analogy image prompts by a later task (v11 body-section illustrations). */
export const ANALOGY_IMAGE_STYLE =
  'Flat editorial illustration, warm paper-toned background, ink outlines, limited palette of deep blue and raspberry accents, single focal subject, generous negative space. No text, no words, no letters, no labels anywhere in the image. 16:9 composition.';

function contextBlock(context: LectureContext): string {
  return [
    context.courseName ? `Course: ${context.courseName}` : null,
    context.lectureTopic ? `Topic: ${context.lectureTopic}` : null,
    `Audience: ${context.audienceLevel}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function transcriptOrNotesBlocks(transcriptText: string | null, notesText: string | null): (string | null)[] {
  return [
    transcriptText
      ? `Lecture transcript (format: [start-end] Speaker: text) — use it for instructor emphasis, exam hints, and Q&A extraction:\n${transcriptText}`
      : `No transcript was provided: build the review purely from the deck, omit sourceStart/sourceEnd, and return "qa": [].`,
    notesText ? `Student notes (signals for what attendees found important):\n${notesText}` : null,
  ];
}

export function buildOutlinePrompt(
  context: LectureContext,
  pageCount: number,
  transcriptText: string | null,
  notesText: string | null,
  mode: ReviewMode
): string {
  const range = BUDGET_RANGE[mode];
  return [
    `Plan a review-video OUTLINE for this lecture. Do NOT write narration yet.`,
    `Lecture context:\n${contextBlock(context)}`,
    `The attached PDF is the slide deck: ${pageCount} pages.`,
    ...transcriptOrNotesBlocks(transcriptText, notesText),
    MODE_STANCE[mode],
    `Choose the TOTAL narration word count for this review yourself, between ${range.min} and ${range.max} words: pick the SHORTEST total that still teaches everything worth keeping under this stance — never pad toward the maximum. Justify the choice in one sentence in "rationale". Then break the lecture into 3-8 topic sections in teaching order. For each give the deck page range it draws from, a priority, and a wordAllocation; the wordAllocation values must sum to "totalWords" — allocate more to priority-1 sections and give priority-3 sections little or nothing.`,
    `Respond with JSON only, exactly this schema:\n${OUTLINE_JSON_SCHEMA}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildReviewScriptPrompt(
  context: LectureContext,
  pageCount: number,
  transcriptText: string | null,
  notesText: string | null,
  outline: Outline,
  budget: number
): string {
  return [
    `Lecture context:\n${contextBlock(context)}`,
    `The attached PDF is the slide deck: ${pageCount} pages. Valid originalSlide values are 1-${pageCount}.`,
    ...transcriptOrNotesBlocks(transcriptText, notesText),
    `Write the review script following this approved outline EXACTLY — sections in this order, each scene's "sectionTitle" set to one of these section titles verbatim, and each section's narration close to its allotted words:\n${JSON.stringify(outline)}`,
    `STRUCTURE (required):
- The FIRST scene is a ROADMAP: a generated slide (sectionTitle "Overview") whose bullets list the sections, with narration previewing what matters most in this lecture.
- Then the body sections from the outline, in order. The first scene of each section opens with a one-sentence transition into that topic.
- The LAST scene is a CHECKLIST: a generated slide (sectionTitle "Key takeaways") titled like "If you remember nothing else", with the key definitions/formulas as bullets and narration recapping them.
- Keep each scene's narration roughly 40-90 words; when a topic needs more, split it into additional scenes in the same section rather than one long monologue.
- TOTAL narration across ALL scenes (roadmap and checklist included) must be at most ${budget} words.`,
    `Produce the review script as JSON with this exact schema:\n${REVIEW_JSON_SCHEMA}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildAuditPrompt(script: LectureScript): string {
  const covered = script.scenes.map((s, i) => `Scene ${i + 1}: ${s.narration}`).join('\n');
  return [
    `You are auditing a REVIEW script against the attached slide deck. The script is a deliberately selective review, so omitting low-value detail is EXPECTED and CORRECT. A concept counts as covered when any scene conveys it in any form.`,
    `List ONLY exam-critical concepts (core definitions, central theorems/algorithms, key worked examples) that are ENTIRELY ABSENT from the script — no scene touches them at all. When in doubt, treat it as covered. An EMPTY list is the expected result for a good review script.`,
    `Script scenes:\n${covered}`,
    `Respond with JSON only: {"missingTopics": [{"topic": "<short description>"}]}`,
  ].join('\n\n');
}

export function buildRepairScenesPrompt(
  missingTopics: MissingTopic[],
  allowedSections: string[],
  budget: number
): string {
  const topics = missingTopics.map((t) => `- ${t.topic}`).join('\n');
  return [
    `The review script is missing these exam-critical concepts:\n${topics}`,
    `Using the attached slide deck, write ONE concise review scene per missing concept (same rules as before: TTS-ready narration; originalSlide only for a genuinely visual page, otherwise slideTitle + slideBullets). Keep each scene SHORT — the total script has a hard ${budget}-word budget.`,
    `Set each scene's "sectionTitle" to EXACTLY one of these existing sections (choose the best fit): ${allowedSections.map((s) => JSON.stringify(s)).join(', ')}.`,
    `Respond with JSON only: {"scenes": [{"sectionTitle": "...", "originalSlide": <n> | "slideTitle": "...", "slideBullets": ["..."], "narration": "...", "sourceStart": <s>, "sourceEnd": <s>}]}`,
  ].join('\n\n');
}

/**
 * Active-recall checkpoint questions for the FINISHED script — call this only
 * after the trim/repair passes, since sceneIndex refers to final scene order.
 * The roadmap and checklist scenes are excluded: they preview and recap rather
 * than teach, so there is nothing there to recall.
 */
export function buildQuizPrompt(script: LectureScript): string {
  const roadmap = script.scenes[0].sectionTitle!;
  const checklist = script.scenes[script.scenes.length - 1].sectionTitle!;
  const body = [...new Set(script.scenes.map((s) => s.sectionTitle!))]
    .filter((t) => t !== roadmap && t !== checklist);
  const listing = script.scenes
    .map((s, i) => `Scene ${i} [section: ${s.sectionTitle}]: ${s.narration}`)
    .join('\n');
  return [
    `Write ACTIVE-RECALL quiz questions for the finished review script below. The viewer answers each section's questions right after watching it, so questions test recall of what the section just taught.`,
    `Script scenes (0-based indices):\n${listing}`,
    `Rules:
1. Write 1-2 four-choice questions for EACH of these sections and no others: ${body.map((s) => JSON.stringify(s)).join(', ')}. Never write questions for "${roadmap}" or "${checklist}".
2. Every question must be answerable purely from the scene narrations above and the attached slide deck — never from outside knowledge or material this review omitted.
3. Distractors must be plausible: same category as the answer, common student confusions, near-misses. Never obviously-wrong or joke options.
4. Exactly 4 choices and exactly one correct choice per question; vary "correctIndex" across questions rather than favoring one position.
5. Set "sceneIndex" to the scene whose content answers the question; its section must match "sectionTitle" exactly.
6. "explanation" is ONE sentence a student reads after answering; never refer to choices by letter or position.`,
    `Respond with JSON only, exactly this schema:\n${QUIZ_JSON_SCHEMA}`,
  ].join('\n\n');
}

/**
 * One everyday-life analogy per BODY section, to play BEFORE that section's
 * technical slides as a framing device — the roadmap and checklist scenes are
 * excluded, same body-section derivation as buildQuizPrompt.
 */
export function buildAnalogyPrompt(script: LectureScript): string {
  const roadmap = script.scenes[0].sectionTitle!;
  const checklist = script.scenes[script.scenes.length - 1].sectionTitle!;
  const body = [...new Set(script.scenes.map((s) => s.sectionTitle!))]
    .filter((t) => t !== roadmap && t !== checklist);
  return [
    `Write ANALOGY scenes for the finished review script's body sections. Each analogy plays BEFORE its section's technical slides, so it must frame the topic rather than assume the material was already taught.`,
    `Rules:
1. Write exactly one analogy for EACH of these body sections and no others: ${body.map((s) => JSON.stringify(s)).join(', ')}. Never write one for "${roadmap}" or "${checklist}"; set "sectionTitle" to match one of these section titles verbatim.
2. "title": 2-6 words naming the everyday-life metaphor (e.g. "The shared whiteboard").
3. "narration": 40-90 words, clear teaching prose ready for text-to-speech — flowing sentences, no stage directions, no markdown, no slide references, calm tone. Introduce the everyday scenario FIRST, then explicitly map each element of the metaphor onto the technical concept (e.g. "the whiteboard is the cache line, the roommates are the cores...").
4. "bullets": 1-2 lines, each at most 60 characters, giving the metaphor mapping in shorthand — used for a fallback text slide if illustration fails. If the metaphor has more than two elements to map, COMBINE multiple mappings onto a single bullet line separated by semicolons (e.g. "whiteboard = cache line; roommates = cores") — never emit a third bullet line.
5. "imagePrompt": 1-3 sentences describing ONE concrete visual scene depicting the metaphor — physical objects and people, clear composition. Do NOT request any text, words, letters, labels, arrows, or diagrams in the image, and do not mention the technical concept's jargon — the image shows only the everyday scene.
6. Output JSON only, matching ANALOGY_JSON_SCHEMA.`,
    `Respond with JSON only, exactly this schema:\n${ANALOGY_JSON_SCHEMA}`,
  ].join('\n\n');
}
