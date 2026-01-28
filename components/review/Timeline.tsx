// components/review/Timeline.tsx
// Visual timeline showing lecture vs removed segments

'use client';

import React, { useMemo } from 'react';
import { ClassifiedSegment } from '@/lib/types';

interface TimelineProps {
  segments: ClassifiedSegment[];
  totalDuration: number;
  currentTime: number;
  onSeek: (time: number) => void;
}

const CLASSIFICATION_COLORS = {
  lecture: '#22c55e', // green
  student_question: '#ef4444', // red
  tangent: '#f59e0b', // amber
  filler: '#6b7280', // gray
};

export function Timeline({
  segments,
  totalDuration,
  currentTime,
  onSeek,
}: TimelineProps) {
  // Create timeline blocks
  const blocks = useMemo(() => {
    if (!segments.length || !totalDuration) return [];

    return segments.map((seg) => {
      const startPercent = (seg.start / totalDuration) * 100;
      const widthPercent = ((seg.end - seg.start) / totalDuration) * 100;

      // Use user override if present
      const effectiveClassification = seg.userOverride || seg.classification;
      const color = seg.includedInOutput
        ? CLASSIFICATION_COLORS.lecture
        : CLASSIFICATION_COLORS[effectiveClassification];

      return {
        id: seg.id,
        start: seg.start,
        end: seg.end,
        startPercent,
        widthPercent,
        color,
        included: seg.includedInOutput,
        classification: effectiveClassification,
        flagged: seg.flaggedForReview,
      };
    });
  }, [segments, totalDuration]);

  // Current time indicator position
  const playheadPosition = useMemo(() => {
    if (!totalDuration) return 0;
    return (currentTime / totalDuration) * 100;
  }, [currentTime, totalDuration]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const percent = x / rect.width;
    const time = percent * totalDuration;
    onSeek(time);
  };

  return (
    <div className="w-full">
      {/* Legend */}
      <div className="flex items-center gap-4 mb-2 text-xs">
        <div className="flex items-center gap-1">
          <div
            className="w-3 h-3 rounded"
            style={{ backgroundColor: CLASSIFICATION_COLORS.lecture }}
          />
          <span className="text-stone-600">Lecture (Kept)</span>
        </div>
        <div className="flex items-center gap-1">
          <div
            className="w-3 h-3 rounded"
            style={{ backgroundColor: CLASSIFICATION_COLORS.student_question }}
          />
          <span className="text-stone-600">Questions (Removed)</span>
        </div>
        <div className="flex items-center gap-1">
          <div
            className="w-3 h-3 rounded"
            style={{ backgroundColor: CLASSIFICATION_COLORS.tangent }}
          />
          <span className="text-stone-600">Tangents (Removed)</span>
        </div>
        <div className="flex items-center gap-1">
          <div
            className="w-3 h-3 rounded"
            style={{ backgroundColor: CLASSIFICATION_COLORS.filler }}
          />
          <span className="text-stone-600">Filler (Removed)</span>
        </div>
      </div>

      {/* Timeline bar */}
      <div
        className="relative w-full h-8 bg-stone-200 rounded-lg overflow-hidden cursor-pointer"
        onClick={handleClick}
      >
        {/* Segment blocks */}
        {blocks.map((block) => (
          <div
            key={block.id}
            className="absolute h-full transition-opacity hover:opacity-80"
            style={{
              left: `${block.startPercent}%`,
              width: `${Math.max(block.widthPercent, 0.2)}%`,
              backgroundColor: block.color,
              opacity: block.included ? 1 : 0.7,
            }}
            title={`${block.classification} (${formatTime(block.start)} - ${formatTime(block.end)})`}
          >
            {/* Flagged indicator */}
            {block.flagged && (
              <div className="absolute top-0 right-0 w-2 h-2 bg-yellow-400 rounded-full" />
            )}
          </div>
        ))}

        {/* Playhead */}
        <div
          className="absolute top-0 h-full w-0.5 bg-blue-600 z-10"
          style={{ left: `${playheadPosition}%` }}
        >
          <div className="absolute -top-1 -left-1.5 w-3 h-3 bg-blue-600 rounded-full" />
        </div>
      </div>

      {/* Time labels */}
      <div className="flex justify-between mt-1 text-xs text-stone-500">
        <span>0:00</span>
        <span>{formatTime(totalDuration / 4)}</span>
        <span>{formatTime(totalDuration / 2)}</span>
        <span>{formatTime((totalDuration * 3) / 4)}</span>
        <span>{formatTime(totalDuration)}</span>
      </div>
    </div>
  );
}

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export default Timeline;
