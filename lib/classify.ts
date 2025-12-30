// lib/classify.ts
// Rule-based classification for lecture segments

import { TranscriptSegment, ClassifiedSegment, SegmentType, TimeRange } from './types';

/**
 * Configuration for classification rules
 */
export interface ClassificationConfig {
  minLectureDuration: number; // Minimum seconds for a lecture segment
  tangentKeywords: string[]; // Keywords indicating off-topic content
  questionIndicators: string[]; // Patterns indicating questions
}

/**
 * Default classification configuration
 */
const DEFAULT_CONFIG: ClassificationConfig = {
  minLectureDuration: 30, // 30 seconds minimum
  tangentKeywords: [
    'real quick',
    'quick story',
    'off topic',
    'by the way',
    'speaking of',
    'story time',
    'back when i',
    'when i was',
    'fun fact',
    'side note',
    'before we continue',
    'this reminds me',
    'funny story',
  ],
  questionIndicators: [
    '?', // Question mark is strongest indicator
    'what is',
    'what are',
    'how do',
    'how does',
    'why is',
    'why are',
    'can you',
    'could you',
    'would you',
    'i have a question',
    "i'm confused",
    'can you explain',
    'i don\'t understand',
  ],
};

/**
 * Main classification function
 * Returns segments categorized by type
 */
export function classifySegments(
  segments: TranscriptSegment[],
  config: Partial<ClassificationConfig> = {}
): {
  lecture: ClassifiedSegment[];
  questions: ClassifiedSegment[];
  tangents: ClassifiedSegment[];
} {
  const conf = { ...DEFAULT_CONFIG, ...config };
  
  const lecture: ClassifiedSegment[] = [];
  const questions: ClassifiedSegment[] = [];
  const tangents: ClassifiedSegment[] = [];
  
  for (const segment of segments) {
    const classification = classifySegment(segment, conf);
    const classified: ClassifiedSegment = {
      start: segment.start,
      end: segment.end,
      type: classification.type,
      reason: classification.reason,
    };
    
    switch (classification.type) {
      case 'lecture':
        lecture.push(classified);
        break;
      case 'question':
        questions.push(classified);
        break;
      case 'tangent':
        tangents.push(classified);
        break;
    }
  }
  
  return { lecture, questions, tangents };
}

/**
 * Classify a single segment
 */
function classifySegment(
  segment: TranscriptSegment,
  config: ClassificationConfig
): { type: SegmentType; reason: string } {
  const text = segment.text.toLowerCase();
  const duration = segment.end - segment.start;
  
  // Rule 1: Student questions (highest priority)
  if (segment.speaker === 'Student') {
    return {
      type: 'question',
      reason: 'Speaker identified as student',
    };
  }
  
  // Rule 2: Question indicators in text
  if (containsQuestionIndicators(text, config.questionIndicators)) {
    return {
      type: 'question',
      reason: 'Contains question indicators',
    };
  }
  
  // Rule 3: Professor tangents (check for tangent keywords)
  if (segment.speaker === 'Professor') {
    const tangentMatch = findTangentKeyword(text, config.tangentKeywords);
    if (tangentMatch) {
      return {
        type: 'tangent',
        reason: `Contains tangent keyword: "${tangentMatch}"`,
      };
    }
    
    // Rule 4: Very short professor segments might be transitional fluff
    if (duration < config.minLectureDuration && isFillerContent(text)) {
      return {
        type: 'tangent',
        reason: 'Short segment with filler content',
      };
    }
  }
  
  // Default: core lecture content
  return {
    type: 'lecture',
    reason: 'Core instructional content',
  };
}

/**
 * Check if text contains question indicators
 */
function containsQuestionIndicators(
  text: string,
  indicators: string[]
): boolean {
  for (const indicator of indicators) {
    if (text.includes(indicator)) {
      return true;
    }
  }
  return false;
}

/**
 * Find tangent keywords in text
 */
function findTangentKeyword(
  text: string,
  keywords: string[]
): string | null {
  for (const keyword of keywords) {
    if (text.includes(keyword)) {
      return keyword;
    }
  }
  return null;
}

/**
 * Detect filler/transitional content
 */
function isFillerContent(text: string): boolean {
  const fillerPhrases = [
    'um',
    'uh',
    'okay',
    'alright',
    'so yeah',
    'anyway',
    'hold on',
    'wait',
    'let me',
    'give me a second',
  ];
  
  const words = text.split(/\s+/);
  
  // Very short statements
  if (words.length < 5) {
    for (const phrase of fillerPhrases) {
      if (text.includes(phrase)) {
        return true;
      }
    }
  }
  
  return false;
}

/**
 * Merge adjacent segments of the same type
 * This creates contiguous video clips instead of many tiny segments
 */
export function mergeAdjacentClassified(
  segments: ClassifiedSegment[],
  maxGap: number = 1.0 // seconds - shorter default to keep stitched ranges brief
): ClassifiedSegment[] {
  if (segments.length === 0) return [];
  
  // Sort by start time
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const merged: ClassifiedSegment[] = [{ ...sorted[0] }];
  
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const last = merged[merged.length - 1];
    
    // Same type and close together? Merge
    if (
      current.type === last.type &&
      current.start - last.end <= maxGap
    ) {
      last.end = current.end;
      last.reason = last.reason + '; ' + current.reason;
    } else {
      merged.push({ ...current });
    }
  }
  
  return merged;
}

/**
 * Calculate statistics for classified segments
 */
export function calculateStats(segments: {
  lecture: ClassifiedSegment[];
  questions: ClassifiedSegment[];
  tangents: ClassifiedSegment[];
}) {
  const calcDuration = (segs: ClassifiedSegment[]) =>
    segs.reduce((sum, s) => sum + (s.end - s.start), 0);
  
  const lectureDuration = calcDuration(segments.lecture);
  const questionsDuration = calcDuration(segments.questions);
  const tangentsDuration = calcDuration(segments.tangents);
  
  return {
    lecture: {
      count: segments.lecture.length,
      duration: lectureDuration,
    },
    questions: {
      count: segments.questions.length,
      duration: questionsDuration,
    },
    tangents: {
      count: segments.tangents.length,
      duration: tangentsDuration,
    },
    total: {
      duration: lectureDuration + questionsDuration + tangentsDuration,
    },
  };
}

/**
 * Export segments to human-readable format for debugging
 */
export function exportClassificationReport(
  segments: TranscriptSegment[],
  classified: {
    lecture: ClassifiedSegment[];
    questions: ClassifiedSegment[];
    tangents: ClassifiedSegment[];
  }
): string {
  const lines: string[] = [];
  lines.push('=== LECTURE CLEANER CLASSIFICATION REPORT ===\n');
  
  const stats = calculateStats(classified);
  
  lines.push('STATISTICS:');
  lines.push(`  Lecture segments: ${stats.lecture.count} (${formatDuration(stats.lecture.duration)})`);
  lines.push(`  Question segments: ${stats.questions.count} (${formatDuration(stats.questions.duration)})`);
  lines.push(`  Tangent segments: ${stats.tangents.count} (${formatDuration(stats.tangents.duration)})`);
  lines.push(`  Total: ${formatDuration(stats.total.duration)}\n`);
  
  lines.push('SEGMENTS BY TYPE:\n');
  
  const addSegments = (type: string, segs: ClassifiedSegment[]) => {
    lines.push(`${type.toUpperCase()}:`);
    for (const seg of segs) {
      lines.push(`  ${formatTime(seg.start)} - ${formatTime(seg.end)} | ${seg.reason}`);
    }
    lines.push('');
  };
  
  addSegments('Lecture', classified.lecture);
  addSegments('Questions', classified.questions);
  addSegments('Tangents', classified.tangents);
  
  return lines.join('\n');
}

function formatTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}m ${s}s`;
}