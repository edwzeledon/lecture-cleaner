// components/review/TranscriptPanel.tsx
// Scrollable transcript panel with segment cards

'use client';

import React, { useRef, useEffect } from 'react';
import { ClassifiedSegment, SegmentClassification } from '@/lib/types';
import { SegmentCard } from './SegmentCard';
import { Filter, AlertTriangle, Check, X } from 'lucide-react';

interface TranscriptPanelProps {
  segments: ClassifiedSegment[];
  activeSegmentId: string | null;
  onSegmentClick: (segment: ClassifiedSegment) => void;
  onToggleInclusion: (segmentId: string, included: boolean) => void;
  onOverride: (segmentId: string, classification: SegmentClassification) => void;
}

type FilterType = 'all' | 'lecture' | 'removed' | 'flagged';

export function TranscriptPanel({
  segments,
  activeSegmentId,
  onSegmentClick,
  onToggleInclusion,
  onOverride,
}: TranscriptPanelProps) {
  const [filter, setFilter] = React.useState<FilterType>('all');
  const containerRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to active segment
  useEffect(() => {
    if (activeSegmentId && activeRef.current) {
      activeRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }, [activeSegmentId]);

  // Filter segments
  const filteredSegments = React.useMemo(() => {
    switch (filter) {
      case 'lecture':
        return segments.filter((s) => s.includedInOutput);
      case 'removed':
        return segments.filter((s) => !s.includedInOutput);
      case 'flagged':
        return segments.filter((s) => s.flaggedForReview);
      default:
        return segments;
    }
  }, [segments, filter]);

  // Stats
  const stats = React.useMemo(() => {
    const included = segments.filter((s) => s.includedInOutput).length;
    const flagged = segments.filter((s) => s.flaggedForReview).length;
    return {
      total: segments.length,
      included,
      removed: segments.length - included,
      flagged,
    };
  }, [segments]);

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="p-4 border-b bg-white sticky top-0 z-10">
        <h2 className="text-lg font-bold text-stone-900 mb-3">Transcript</h2>

        {/* Stats */}
        <div className="flex items-center gap-3 mb-3 text-xs">
          <span className="text-stone-500">{stats.total} segments</span>
          <span className="flex items-center gap-1 text-green-600">
            <Check size={12} /> {stats.included} kept
          </span>
          <span className="flex items-center gap-1 text-red-600">
            <X size={12} /> {stats.removed} removed
          </span>
          {stats.flagged > 0 && (
            <span className="flex items-center gap-1 text-yellow-600">
              <AlertTriangle size={12} /> {stats.flagged} to review
            </span>
          )}
        </div>

        {/* Filter tabs */}
        <div className="flex items-center gap-1">
          <Filter size={14} className="text-stone-400 mr-1" />
          {[
            { key: 'all', label: 'All' },
            { key: 'lecture', label: 'Lecture' },
            { key: 'removed', label: 'Removed' },
            { key: 'flagged', label: 'Flagged' },
          ].map((f) => (
            <button
              key={f.key}
              className={`
                px-3 py-1 rounded-full text-xs font-medium transition-colors
                ${filter === f.key
                  ? 'bg-stone-800 text-white'
                  : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
                }
              `}
              onClick={() => setFilter(f.key as FilterType)}
            >
              {f.label}
              {f.key === 'flagged' && stats.flagged > 0 && (
                <span className="ml-1 px-1.5 py-0.5 rounded-full bg-yellow-500 text-white text-[10px]">
                  {stats.flagged}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Segment list */}
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto p-4 space-y-3 bg-stone-50"
      >
        {filteredSegments.length === 0 ? (
          <div className="text-center text-stone-400 py-8">
            No segments match this filter
          </div>
        ) : (
          filteredSegments.map((segment) => (
            <div
              key={segment.id}
              ref={segment.id === activeSegmentId ? activeRef : null}
            >
              <SegmentCard
                segment={segment}
                isActive={segment.id === activeSegmentId}
                onClick={() => onSegmentClick(segment)}
                onToggleInclusion={(included) =>
                  onToggleInclusion(segment.id, included)
                }
                onOverride={(cls) => onOverride(segment.id, cls)}
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export default TranscriptPanel;
