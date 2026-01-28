// components/review/StatsCard.tsx
// Statistics display card

'use client';

import React from 'react';
import { Clock, Scissors, MessageCircle, AlertTriangle } from 'lucide-react';
import { ProcessingStats } from '@/lib/types';

interface StatsCardProps {
  stats: ProcessingStats | null;
  isLoading?: boolean;
}

export function StatsCard({ stats, isLoading }: StatsCardProps) {
  if (isLoading || !stats) {
    return (
      <div className="bg-white rounded-xl border p-4 animate-pulse">
        <div className="h-4 bg-stone-200 rounded w-24 mb-4" />
        <div className="grid grid-cols-2 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-16 bg-stone-100 rounded" />
          ))}
        </div>
      </div>
    );
  }

  const formatDuration = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    if (mins >= 60) {
      const hours = Math.floor(mins / 60);
      const remainingMins = mins % 60;
      return `${hours}:${remainingMins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const timeSaved = stats.originalDuration - stats.cleanDuration;
  const percentSaved = stats.originalDuration
    ? Math.round((timeSaved / stats.originalDuration) * 100)
    : 0;

  return (
    <div className="bg-white rounded-xl border p-4">
      <h3 className="text-sm font-bold text-stone-900 mb-4">Statistics</h3>

      <div className="grid grid-cols-2 gap-4">
        {/* Original duration */}
        <div className="bg-stone-50 rounded-lg p-3">
          <div className="flex items-center gap-2 text-stone-400 mb-1">
            <Clock size={14} />
            <span className="text-xs">Original</span>
          </div>
          <div className="text-lg font-bold text-stone-900">
            {formatDuration(stats.originalDuration)}
          </div>
        </div>

        {/* Clean duration */}
        <div className="bg-green-50 rounded-lg p-3">
          <div className="flex items-center gap-2 text-green-600 mb-1">
            <Clock size={14} />
            <span className="text-xs">Clean Lecture</span>
          </div>
          <div className="text-lg font-bold text-green-700">
            {formatDuration(stats.cleanDuration)}
          </div>
          <div className="text-xs text-green-600">
            {stats.lecturePercentage.toFixed(0)}% preserved
          </div>
        </div>

        {/* Time saved */}
        <div className="bg-blue-50 rounded-lg p-3">
          <div className="flex items-center gap-2 text-blue-600 mb-1">
            <Scissors size={14} />
            <span className="text-xs">Time Saved</span>
          </div>
          <div className="text-lg font-bold text-blue-700">
            {formatDuration(timeSaved)}
          </div>
          <div className="text-xs text-blue-600">{percentSaved}% removed</div>
        </div>

        {/* Questions */}
        <div className="bg-red-50 rounded-lg p-3">
          <div className="flex items-center gap-2 text-red-600 mb-1">
            <MessageCircle size={14} />
            <span className="text-xs">Questions</span>
          </div>
          <div className="text-lg font-bold text-red-700">
            {formatDuration(stats.questionsDuration)}
          </div>
          <div className="text-xs text-red-600">
            {stats.segmentCounts.studentQuestion} segments
          </div>
        </div>
      </div>

      {/* Segment breakdown */}
      <div className="mt-4 pt-4 border-t">
        <h4 className="text-xs font-medium text-stone-500 mb-2">
          Segment Breakdown
        </h4>
        <div className="flex items-center gap-2 flex-wrap text-xs">
          <span className="px-2 py-1 bg-green-100 text-green-700 rounded">
            {stats.segmentCounts.lecture} lecture
          </span>
          <span className="px-2 py-1 bg-red-100 text-red-700 rounded">
            {stats.segmentCounts.studentQuestion} questions
          </span>
          <span className="px-2 py-1 bg-amber-100 text-amber-700 rounded">
            {stats.segmentCounts.tangent} tangents
          </span>
          <span className="px-2 py-1 bg-gray-100 text-gray-700 rounded">
            {stats.segmentCounts.filler} filler
          </span>
          {stats.segmentCounts.flaggedForReview > 0 && (
            <span className="px-2 py-1 bg-yellow-100 text-yellow-700 rounded flex items-center gap-1">
              <AlertTriangle size={12} />
              {stats.segmentCounts.flaggedForReview} to review
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export default StatsCard;
