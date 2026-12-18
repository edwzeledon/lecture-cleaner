// lib/transcript.ts
// Transcript parsing and normalization utilities
// Now supports JSON, VTT, and SRT formats

import { TranscriptSegment } from './types';

/**
 * Parse raw transcript to normalized format
 * Auto-detects format: JSON, VTT, or SRT
 * Handles both Whisper output (nested segments) and flat arrays
 */
export function parseZoomTranscript(rawContent: string): TranscriptSegment[] {
  // Trim content to check format
  const trimmed = rawContent.trim();
  
  // Try JSON first
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const json = JSON.parse(rawContent);
      
      // Handle Whisper/WhisperX output: { segments: [...] }
      if (json.segments && Array.isArray(json.segments)) {
        return normalizeJsonTranscript(json.segments);
      }
      
      // Handle flat array of segments
      if (Array.isArray(json)) {
        return normalizeJsonTranscript(json);
      }
    } catch {
      // Not valid JSON, continue to other formats
    }
  }
  
  // Check for WEBVTT header
  if (trimmed.startsWith('WEBVTT') || trimmed.includes('-->')) {
    return parseVttTranscript(rawContent);
  }
  
  // Fallback to SRT parser (also handles VTT without header)
  return parseVttSrtTranscript(rawContent);
}

/**
 * Parse WebVTT format (YouTube auto-captions, Zoom exports)
 * This is the enhanced VTT parser
 */
function parseVttTranscript(vtt: string): TranscriptSegment[] {
  const lines = vtt.split('\n');
  const segments: TranscriptSegment[] = [];
  
  let i = 0;
  
  // Skip header and metadata
  while (i < lines.length) {
    const line = lines[i].trim();

    // Skip WEBVTT header, blank lines, and metadata
    if (
      line === '' ||
      line.startsWith('WEBVTT') ||
      line.startsWith('Kind:') ||
      line.startsWith('Language:') ||
      line.startsWith('NOTE')
    ) {
      i++;
      continue;
    }

    // Skip numeric cue identifiers (line numbers)
    if (/^\d+$/.test(line)) {
      i++;
      continue;
    }

    // Look for timestamp lines
    if (isTimestampLine(line)) {
      const segment = parseVttSegment(lines, i);

      if (segment && segment.text.length > 0) {
        segments.push(segment);
      }

      i++;
    } else {
      i++;
    }
  }

  // After parsing all cues, run YouTube-style dedupe to collapse overlapping duplicate cues
  const deduped = dedupeSegments(segments);

  // Return sorted by start time
  return deduped.sort((a, b) => a.start - b.start);
}

/**
 * Normalize text for comparison: lowercase, trim, collapse spaces, remove punctuation
 */
function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '') // remove punctuation (ASCII)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deduplicate segments produced by YouTube auto-captions.
 * Two cues are duplicates if their normalized text matches exactly and
 * their time ranges overlap by >= 80% of the shorter cue's duration.
 * When duplicates are found, keep the cue with the longer duration.
 */
function dedupeSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  if (!segments || segments.length === 0) return [];

  // Configurable token overlap window (default 10). Can be tuned via env var.
  const TOKEN_OVERLAP = parseInt(process.env.VTT_DEDUPE_TOKENS || '10', 10);

  // 1) Normalize and filter empty segments
  const cleaned = segments
    .map(s => ({ ...s, text: (s.text || '').trim() }))
    .filter(s => s.text.length > 0)
    .sort((a, b) => a.start - b.start);

  // 2) Merge overlapping cues into a rolling buffer (merge strictly
  // overlapping cues (next.start < current.end)). Preserve first start,
  // max end, and concatenate text.
  const merged = mergeOverlappingSegments(cleaned);

  // Helper: normalize & tokenize for semantic comparison
  const tokenize = (txt: string) =>
    normalizeForComparison(txt)
      .split(' ')
      .filter(Boolean);

  const result: TranscriptSegment[] = [];

  for (const seg of merged) {
    // Lightweight post-cleaning to remove stutters/repeats inside the cue
    let segText = cleanRepeatedPhrases(seg.text);

    // Skip empty after cleaning
    if (!segText || !segText.trim()) continue;

    const headTokens = tokenize(segText).slice(0, TOKEN_OVERLAP);

    if (result.length === 0) {
      // Nothing to compare against, keep as-is
      result.push({ ...seg, text: segText });
      continue;
    }

    const prev = result[result.length - 1];
    const prevTailTokens = tokenize(prev.text).slice(-TOKEN_OVERLAP);

    // If the new segment's prefix of length TOKEN_OVERLAP matches the
    // previous segment's tail tokens exactly, we treat it as a duplicated
    // overlapping fragment and drop the new segment entirely. This
    // prevents repeated phrases produced by overlapping timestamps or
    // word-level <c> cues. Otherwise, keep the segment.
    const minCompare = Math.min(prevTailTokens.length, headTokens.length);

    let overlapCount = 0;
    for (let i = 0; i < minCompare; i++) {
      if (prevTailTokens[prevTailTokens.length - minCompare + i] === headTokens[i]) {
        overlapCount++;
      } else {
        break;
      }
    }

    if (overlapCount >= Math.min(TOKEN_OVERLAP, minCompare)) {
      // Drop the new segment: it's likely a repeated prefix from ASR/YouTube.
      // We do not merge or alter the previous segment here to preserve timing.
      continue;
    }

    // If not dropped, keep segment but also remove any small prefix that
    // duplicates the end of the previous segment to avoid small repeated
    // overlaps (e.g., "... and then" + "and then we"). We only trim when
    // there is a measurable token prefix overlap (but less than TOKEN_OVERLAP).
    if (overlapCount > 0) {
      // Remove the overlapping prefix tokens from segText
      const headToRemove = headTokens.slice(0, overlapCount).join(' ');
      const pattern = new RegExp('^\\s*' + escapeRegExp(headToRemove) + '\\s*', 'i');
      segText = segText.replace(pattern, '').trim();
      // The prefix trim can leave an orphaned separator when consecutive
      // same-speaker cues share their head token (e.g. ": Let's start...").
      segText = segText.replace(/^[\s:،,–—-]+/, '');
      if (!segText) continue; // nothing left after trimming
    }

    result.push({ ...seg, text: segText });
  }

  // Final sort by start to ensure order
  return result.sort((a, b) => a.start - b.start);
}

/**
 * Merge overlapping cues: strictly overlapping cues (next.start < current.end)
 * are merged into one cue with start = first.start, end = max(end), and
 * text concatenated with a space. Keeps the speaker from the first cue.
 */
function mergeOverlappingSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  if (!segments || segments.length === 0) return [];

  const out: TranscriptSegment[] = [];
  let cur = { ...segments[0] };

  for (let i = 1; i < segments.length; i++) {
    const s = segments[i];
    if (s.start < cur.end) {
      // overlap -> extend end and append text
      cur.end = Math.max(cur.end, s.end);
      // preserve speaker as the first cue's speaker; append text
      cur.text = (cur.text + ' ' + s.text).trim();
    } else {
      out.push(cur);
      cur = { ...s };
    }
  }

  out.push(cur);
  return out;
}

/**
 * Lightweight pass to remove repeated tokens/stutters and common ASR artifacts.
 * This is intentionally conservative: we collapse repeated single words and
 * short n-gram repeats that appear consecutively, but we avoid heavy
 * rewriting so meaning is preserved.
 */
function cleanRepeatedPhrases(text: string): string {
  if (!text) return text;
  let t = text.trim();

  // Collapse immediate repeated words: "the the the" -> "the"
  t = t.replace(/\b(\w+)(?:\s+\1\b){2,}/gi, '$1');
  t = t.replace(/\b(\w+)(?:\s+\1\b){1}/gi, '$1');

  // Remove filler tokens repeated: uh, um, ah
  // Replace runs of filler tokens with a single space
  t = t.replace(/\b(?:uh|um|ah|erm|hmm)(?:[\s\-]+(?:uh|um|ah|erm|hmm))+\b/gi, ' ');

  // Collapse very short repeated phrases (2-3 tokens repeated twice)
  // e.g., "we we are we we are" -> "we are"
  t = t.replace(/\b(\w+\s+\w+)(?:\s+\1\b)+/gi, '$1');
  t = t.replace(/\b(\w+\s+\w+\s+\w+)(?:\s+\1\b)+/gi, '$1');

  // Collapse repeated n-grams up to N tokens (aggressive cleaning for
  // intra-segment repetition). Start from longer n-grams to avoid
  // accidentally collapsing smaller phrases first. This handles
  // patterns like "it's more than that it's more than that".
  const MAX_NGRAM = 6;
  for (let n = MAX_NGRAM; n >= 2; n--) {
    // Build a regex that captures an n-gram and repeated occurrences of it
    // Example for n=3: \b(\w+\s+\w+\s+\w+)(?:\s+\1\b)+
    const gram = Array.from({ length: n }, () => '(\\w+)').join('\\s+');
    const regex = new RegExp('\\b(' + gram + ')(?:\\s+\\1\\b)+', 'gi');
    t = t.replace(regex, (_m, p1) => {
      // Replace repeated sequence with a single instance
      return p1;
    });
  }

  // Normalize whitespace
  t = t.replace(/\s+/g, ' ').trim();

  return t;
}

// Escape for RegExp
function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check if line contains VTT/SRT timestamp
 */
function isTimestampLine(line: string): boolean {
  return /\d{1,2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[.,]\d{3}/.test(line);
}

/**
 * Parse a single VTT cue segment
 */
function parseVttSegment(
  lines: string[],
  startIndex: number
): TranscriptSegment | null {
  const timestampLine = lines[startIndex].trim();
  
  const match = timestampLine.match(
    /(\d{1,2}:\d{2}:\d{2}[.,]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{3})/
  );
  
  if (!match) return null;
  
  const start = vttTimeToSeconds(match[1]);
  const end = vttTimeToSeconds(match[2]);
  
  // Collect text lines
  let i = startIndex + 1;
  const textLines: string[] = [];
  // Skip blank lines immediately following timestamp
  while (i < lines.length && lines[i].trim() === '') {
    i++;
  }

  while (i < lines.length) {
    const line = lines[i].trim();

    if (line === '' || isTimestampLine(line)) {
      break;
    }

    // Skip YouTube karaoke tags-only lines
    if (/<c[^>]*>/.test(line) && !line.replace(/<[^>]+>/g, '').trim()) {
      i++;
      continue;
    }

    textLines.push(line);
    i++;
  }
  
  if (textLines.length === 0) return null;
  
  let text = textLines.join(' ');
  text = cleanVttText(text);
  
  const speaker = extractSpeaker(text);
  
  // Remove speaker prefix if found
  if (speaker !== 'Professor') {
    text = text.replace(/^[^:]+:\s*/, '').trim();
  }
  
  return { speaker, start, end, text };
}

/**
 * Clean VTT text - remove tags, decode entities
 */
function cleanVttText(text: string): string {
  let cleaned = text;
  
  // Remove VTT tags
  cleaned = cleaned.replace(/<v[^>]*>/gi, '');
  cleaned = cleaned.replace(/<c[^>]*>/gi, '');
  cleaned = cleaned.replace(/<\/c>/gi, '');
  cleaned = cleaned.replace(/<[^>]+>/g, '');
  
  // Decode HTML entities
  cleaned = cleaned
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
  
  // Normalize whitespace
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  
  return cleaned;
}

/**
 * Check for duplicate segments (YouTube captions repeat)
 */
function isDuplicate(
  segments: TranscriptSegment[],
  newSegment: TranscriptSegment
): boolean {
  if (segments.length === 0) return false;
  
  const last = segments[segments.length - 1];
  
  if (last.text === newSegment.text) {
    const lastDuration = last.end - last.start;
    const newDuration = newSegment.end - newSegment.start;
    const minDuration = Math.min(lastDuration, newDuration);
    
    const overlap = Math.min(last.end, newSegment.end) - 
                   Math.max(last.start, newSegment.start);
    
    if (overlap > minDuration * 0.5) {
      return true;
    }
  }
  
  return false;
}

/**
 * Normalize JSON transcript (custom or Zoom JSON export)
 */
function normalizeJsonTranscript(values: unknown[]): TranscriptSegment[] {
  const entries = values.filter((value): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value));
  return entries
    .map((entry, index) => {
      const speaker = entry.speaker || entry.name;
      const text = entry.text || entry.content;
      const segment: TranscriptSegment = {
        speaker: normalizeSpeaker(typeof speaker === 'string' ? speaker : 'Unknown'),
        start: parseTimestamp(entry.start || entry.timestamp || 0),
        end: parseTimestamp(entry.end || entry.timestamp || 0),
        text: typeof text === 'string' ? text.trim() : '',
      };

      // If end is 0 or missing, estimate from next segment
      if (segment.end === segment.start && index < entries.length - 1) {
        const nextStart = parseTimestamp(entries[index + 1].start || 0);
        segment.end = nextStart;
      }

      return segment;
    })
    .filter(seg => seg.text.length > 0);
}

/**
 * Parse VTT or SRT transcript format (legacy)
 * This is kept for backward compatibility
 */
function parseVttSrtTranscript(content: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  const lines = content.split('\n');
  
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    
    const timestampMatch = line.match(
      /(\d{2}:\d{2}:\d{2}[.,]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[.,]\d{3})/
    );
    
    if (timestampMatch) {
      const start = vttTimeToSeconds(timestampMatch[1]);
      const end = vttTimeToSeconds(timestampMatch[2]);
      
      i++;
      let text = '';
      let speaker = 'Unknown';
      
      while (i < lines.length && lines[i].trim() !== '' && !lines[i].includes('-->')) {
        const textLine = lines[i].trim();
        
        const speakerMatch = textLine.match(/^([^:]+):\s*(.+)$/);
        if (speakerMatch) {
          speaker = normalizeSpeaker(speakerMatch[1]);
          text += speakerMatch[2] + ' ';
        } else {
          text += textLine + ' ';
        }
        
        i++;
      }
      
      if (text.trim()) {
        segments.push({
          speaker,
          start,
          end,
          text: text.trim(),
        });
      }
    }
    
    i++;
  }
  
  return segments;
}

/**
 * Convert VTT timestamp to seconds
 * Format: HH:MM:SS.mmm or HH:MM:SS,mmm or MM:SS.mmm
 */
function vttTimeToSeconds(timestamp: string): number {
  const normalized = timestamp.replace(',', '.');
  const parts = normalized.split(':');
  
  if (parts.length === 3) {
    const hours = parseFloat(parts[0]);
    const minutes = parseFloat(parts[1]);
    const seconds = parseFloat(parts[2]);
    return hours * 3600 + minutes * 60 + seconds;
  } else if (parts.length === 2) {
    const minutes = parseFloat(parts[0]);
    const seconds = parseFloat(parts[1]);
    return minutes * 60 + seconds;
  }
  
  return 0;
}

/**
 * Parse various timestamp formats to seconds
 */
function parseTimestamp(value: unknown): number {
  if (typeof value === 'number') {
    return value;
  }
  
  if (typeof value === 'string') {
    if (value.includes(':')) {
      return vttTimeToSeconds(value);
    }
    return parseFloat(value) || 0;
  }
  
  return 0;
}

/**
 * Extract speaker name from text
 */
function extractSpeaker(text: string): string {
  const match = text.match(/^([^:]+):\s/);
  
  if (match) {
    const name = match[1].trim();
    return normalizeSpeaker(name);
  }
  
  return 'Professor';
}

/**
 * Normalize speaker names to categories
 */
function normalizeSpeaker(speaker: string): string {
  const normalized = speaker.toLowerCase().trim();
  
  const professorKeywords = [
    'professor',
    'prof',
    'instructor',
    'teacher',
    'lecturer',
    'dr.',
    'dr ',
  ];
  
  for (const keyword of professorKeywords) {
    if (normalized.includes(keyword)) {
      return 'Professor';
    }
  }
  
  if (normalized.includes('student')) {
    return 'Student';
  }
  
  return 'Student';
}

/**
 * Validate transcript integrity
 */
export function validateTranscript(segments: TranscriptSegment[]): {
  valid: boolean;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    
    if (seg.start < 0) {
      errors.push(`Segment ${i}: negative start time ${seg.start}`);
    }
    
    if (seg.end < seg.start) {
      errors.push(`Segment ${i}: end time ${seg.end} before start ${seg.start}`);
    }
    
    if (seg.end === seg.start) {
      warnings.push(`Segment ${i}: zero duration (${seg.start}s)`);
    }
    
    if (i > 0) {
      const prev = segments[i - 1];
      const gap = seg.start - prev.end;
      
      if (gap > 60) {
        warnings.push(
          `Large gap (${gap.toFixed(1)}s) between segment ${i - 1} and ${i}`
        );
      }
      
      if (gap < 0) {
        warnings.push(
          `Overlap (${Math.abs(gap).toFixed(1)}s) between segment ${i - 1} and ${i}`
        );
      }
    }
  }
  
  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Merge adjacent segments with same speaker
 */
export function mergeAdjacentSegments(
  segments: TranscriptSegment[],
  maxGap: number = 2.0
): TranscriptSegment[] {
  if (segments.length === 0) return [];
  
  const merged: TranscriptSegment[] = [{ ...segments[0] }];
  
  for (let i = 1; i < segments.length; i++) {
    const current = segments[i];
    const last = merged[merged.length - 1];
    
    if (
      current.speaker === last.speaker &&
      current.start - last.end <= maxGap
    ) {
      last.end = current.end;
      last.text += ' ' + current.text;
    } else {
      merged.push({ ...current });
    }
  }
  
  return merged;
}
