// components/review/SegmentCard.tsx
// Interactive segment card for review

'use client';

import React from 'react';
import {
  BookOpen,
  MessageCircle,
  Compass,
  MoreHorizontal,
  Check,
  X,
  AlertTriangle,
  ChevronDown,
} from 'lucide-react';
import { ClassifiedSegment, SegmentClassification } from '@/lib/types';

interface SegmentCardProps {
  segment: ClassifiedSegment;
  isActive: boolean;
  onClick: () => void;
  onToggleInclusion: (included: boolean) => void;
  onOverride: (classification: SegmentClassification) => void;
}

const CLASSIFICATION_INFO = {
  lecture: {
    icon: BookOpen,
    label: 'Lecture',
    color: 'text-green-600',
    bgColor: 'bg-green-50',
    borderColor: 'border-green-200',
  },
  student_question: {
    icon: MessageCircle,
    label: 'Question',
    color: 'text-red-600',
    bgColor: 'bg-red-50',
    borderColor: 'border-red-200',
  },
  tangent: {
    icon: Compass,
    label: 'Tangent',
    color: 'text-amber-600',
    bgColor: 'bg-amber-50',
    borderColor: 'border-amber-200',
  },
  filler: {
    icon: MoreHorizontal,
    label: 'Filler',
    color: 'text-gray-600',
    bgColor: 'bg-gray-50',
    borderColor: 'border-gray-200',
  },
};

export function SegmentCard({
  segment,
  isActive,
  onClick,
  onToggleInclusion,
  onOverride,
}: SegmentCardProps) {
  const [showOverrideMenu, setShowOverrideMenu] = React.useState(false);

  const effectiveClassification = segment.userOverride || segment.classification;
  const info = CLASSIFICATION_INFO[effectiveClassification];
  const Icon = info.icon;

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div
      className={`
        relative p-3 rounded-lg border transition-all cursor-pointer
        ${isActive ? 'ring-2 ring-blue-500 shadow-md' : 'hover:shadow-sm'}
        ${segment.includedInOutput ? 'bg-white' : 'bg-stone-50 opacity-75'}
        ${info.borderColor}
      `}
      onClick={onClick}
    >
      {/* Header */}
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          {/* Classification badge */}
          <span
            className={`
              inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium
              ${info.bgColor} ${info.color}
            `}
          >
            <Icon size={12} />
            {info.label}
          </span>

          {/* Flagged indicator */}
          {segment.flaggedForReview && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-700">
              <AlertTriangle size={12} />
              Review
            </span>
          )}

          {/* Override indicator */}
          {segment.userOverride && (
            <span className="text-xs text-purple-600 font-medium">
              (Override)
            </span>
          )}
        </div>

        {/* Timestamp */}
        <span className="text-xs font-mono text-stone-400">
          {formatTime(segment.start)}
        </span>
      </div>

      {/* Speaker */}
      <div className="text-xs font-bold text-stone-500 uppercase tracking-wider mb-1">
        {segment.speaker}
      </div>

      {/* Text content */}
      <p className="text-sm text-stone-700 leading-relaxed line-clamp-3">
        {segment.text}
      </p>

      {/* Confidence & Reason */}
      {segment.reason && (
        <div className="mt-2 text-xs text-stone-400">
          <span
            className={`
              inline-block px-1.5 py-0.5 rounded mr-2
              ${segment.confidence >= 0.8 ? 'bg-green-100 text-green-700' : ''}
              ${segment.confidence >= 0.6 && segment.confidence < 0.8 ? 'bg-yellow-100 text-yellow-700' : ''}
              ${segment.confidence < 0.6 ? 'bg-red-100 text-red-700' : ''}
            `}
          >
            {Math.round(segment.confidence * 100)}%
          </span>
          {segment.reason}
        </div>
      )}

      {/* Actions */}
      <div className="mt-3 flex items-center gap-2 border-t pt-2">
        {/* Include/Exclude toggle */}
        <button
          className={`
            flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-colors
            ${segment.includedInOutput
              ? 'bg-green-100 text-green-700 hover:bg-green-200'
              : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
            }
          `}
          onClick={(e) => {
            e.stopPropagation();
            onToggleInclusion(!segment.includedInOutput);
          }}
        >
          {segment.includedInOutput ? (
            <>
              <Check size={14} /> Included
            </>
          ) : (
            <>
              <X size={14} /> Excluded
            </>
          )}
        </button>

        {/* Override dropdown */}
        <div className="relative">
          <button
            className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium bg-stone-100 text-stone-600 hover:bg-stone-200"
            onClick={(e) => {
              e.stopPropagation();
              setShowOverrideMenu(!showOverrideMenu);
            }}
          >
            Reclassify <ChevronDown size={14} />
          </button>

          {showOverrideMenu && (
            <div className="absolute top-full left-0 mt-1 bg-white border rounded-lg shadow-lg z-10 py-1 min-w-[120px]">
              {(Object.keys(CLASSIFICATION_INFO) as SegmentClassification[]).map(
                (cls) => {
                  const clsInfo = CLASSIFICATION_INFO[cls];
                  const ClsIcon = clsInfo.icon;
                  return (
                    <button
                      key={cls}
                      className={`
                        w-full flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-stone-50
                        ${effectiveClassification === cls ? 'bg-stone-100' : ''}
                      `}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOverride(cls);
                        setShowOverrideMenu(false);
                      }}
                    >
                      <ClsIcon size={14} className={clsInfo.color} />
                      {clsInfo.label}
                    </button>
                  );
                }
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default SegmentCard;
