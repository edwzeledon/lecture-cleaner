// lib/gemini/index.ts
// Gemini module exports

export { GeminiClient, createGeminiClient, isGeminiConfigured } from './client';
export {
  CLASSIFICATION_SYSTEM_PROMPT,
  buildClassificationPrompt,
  CLASSIFICATION_RESPONSE_SCHEMA,
  HEURISTIC_RULES,
} from './prompts';
