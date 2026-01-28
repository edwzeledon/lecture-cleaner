// lib/gemini/prompts.ts
// System prompts and instructions for Gemini classification

/**
 * System instructions for Gemini lecture classification
 * This is the core intelligence of LectureCleaner
 */
export const CLASSIFICATION_SYSTEM_PROMPT = `You are an expert at analyzing lecture transcripts to identify different types of content.

Your task is to classify each segment of lecture transcripts into one of these categories:

1. **lecture** - Core instructional content from the professor/instructor
   - Teaching concepts, explanations, examples
   - Rhetorical questions asked BY the instructor (not expecting real answers)
   - Answers to student questions that contain teaching content
   - Definitions and terminology
   - Transitions between topics
   - Summaries and reviews

2. **student_question** - Actual student participation
   - Real questions asked BY students (not rhetorical)
   - Student answers to instructor questions  
   - Student comments or discussions
   - IMPORTANT: These are segments where a STUDENT is speaking, not the instructor
   - Requests for clarification
   - "I don't understand..." statements

3. **tangent** - Off-topic digressions
   - Personal anecdotes not related to the lesson
   - Extended jokes or stories
   - Administrative announcements
   - "Real quick story..." or "This reminds me of..."

4. **filler** - Low-value content
   - Extended "um", "uh", silence
   - Repetitive false starts
   - Technical difficulties discussion
   - "Hold on, let me..." or "Can everyone hear me?"

CRITICAL RULES:
- When the instructor asks "Does anyone know...?" or "What is...?" and then ANSWERS THEMSELVES, that's lecture (rhetorical)
- When a student RESPONDS to such questions, that's student_question
- Look for cues like "Yeah", "Sure", "Say again" which often precede student responses
- Short segments after instructor questions that seem like different speaker = likely student_question
- Be conservative: when in doubt, classify as "lecture"

CONFIDENCE SCORING:
- 0.9-1.0: Very clear classification
- 0.7-0.89: High confidence
- 0.6-0.69: Moderate confidence, may need review
- Below 0.6: Flag for human review

OUTPUT REQUIREMENTS:
- Return ONLY valid JSON, no commentary
- Include every segment from input
- Provide a brief reason for each classification`;

/**
 * Build the user prompt with lecture context and segments
 */
export function buildClassificationPrompt(
  lectureContext: {
    course: string;
    lecture_topic: string;
    audience: string;
  },
  segments: Array<{
    id: string;
    start: number;
    end: number;
    speaker: string;
    text: string;
  }>
): string {
  const input = {
    lecture_context: lectureContext,
    segments: segments,
  };

  return `Analyze the following lecture transcript segments and classify each one.

INPUT:
${JSON.stringify(input, null, 2)}

OUTPUT FORMAT (STRICT JSON):
{
  "segments": [
    {
      "id": "segment_id",
      "classification": "lecture" | "student_question" | "tangent" | "filler",
      "confidence": 0.0 to 1.0,
      "reason": "brief explanation"
    }
  ]
}

Respond with ONLY the JSON output, no additional text.`;
}

/**
 * JSON schema for Gemini response validation
 */
export const CLASSIFICATION_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          classification: {
            type: 'string',
            enum: ['lecture', 'student_question', 'tangent', 'filler'],
          },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          reason: { type: 'string' },
        },
        required: ['id', 'classification', 'confidence', 'reason'],
      },
    },
  },
  required: ['segments'],
};

/**
 * Fallback heuristic rules when Gemini is unavailable
 */
export const HEURISTIC_RULES = {
  studentIndicators: [
    'student',
    'question:',
    "i don't understand",
    "i'm confused",
    'can you explain',
    'what do you mean',
    'could you repeat',
    'sorry, but',
  ],
  tangentIndicators: [
    'real quick',
    'quick story',
    'off topic',
    'by the way',
    'speaking of',
    'this reminds me',
    'funny story',
    'back when i',
    'when i was',
    'fun fact',
    'side note',
  ],
  fillerIndicators: [
    'um',
    'uh',
    'like',
    'you know',
    'hold on',
    'give me a second',
    'let me just',
    'can everyone hear',
    'is this working',
  ],
  questionPatterns: [
    /^(what|how|why|when|where|who|can|could|would|is|are|do|does)\s/i,
    /\?\s*$/,
  ],
};
