// app/review/[id]/page.tsx
// Review page for human-in-the-loop verification

'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import {
  ArrowLeft,
  Download,
  Loader2,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import {
  Timeline,
  TranscriptPanel,
  VideoPlayer,
  StatsCard,
} from '@/components/review';
import {
  Job,
  ClassifiedSegment,
  ProcessingStats,
  SegmentClassification,
} from '@/lib/types';

export default function ReviewPage() {
  const params = useParams();
  const router = useRouter();
  const jobId = params.id as string;

  // State
  const [job, setJob] = useState<Job | null>(null);
  const [segments, setSegments] = useState<ClassifiedSegment[]>([]);
  const [stats, setStats] = useState<ProcessingStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  // Fetch job data
  const fetchJob = useCallback(async () => {
    try {
      const response = await fetch(`/api/jobs/${jobId}`);
      if (!response.ok) {
        throw new Error('Failed to fetch job');
      }
      const data = await response.json();
      setJob(data.job);
      setSegments(data.segments || []);
      setStats(data.stats);
      setLoading(false);
    } catch (err: any) {
      setError(err.message);
      setLoading(false);
    }
  }, [jobId]);

  useEffect(() => {
    fetchJob();
  }, [fetchJob]);

  // Poll for status if still processing
  useEffect(() => {
    if (!job) return;
    if (job.status === 'VIDEO_PROCESSING') {
      const interval = setInterval(fetchJob, 2000);
      return () => clearInterval(interval);
    }
  }, [job, fetchJob]);

  // Find active segment based on current time
  useEffect(() => {
    const active = segments.find(
      (s) => currentTime >= s.start && currentTime < s.end
    );
    if (active) {
      setActiveSegmentId(active.id);
    }
  }, [currentTime, segments]);

  // Handle segment click -> seek video
  const handleSegmentClick = (segment: ClassifiedSegment) => {
    setCurrentTime(segment.start);
    setActiveSegmentId(segment.id);
  };

  // Handle timeline seek
  const handleSeek = (time: number) => {
    setCurrentTime(time);
  };

  // Handle inclusion toggle
  const handleToggleInclusion = async (segmentId: string, included: boolean) => {
    try {
      const response = await fetch(`/api/jobs/${jobId}/segments`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segmentId, includedInOutput: included }),
      });

      if (!response.ok) throw new Error('Failed to update segment');

      const data = await response.json();
      setSegments(data.segments);
      setHasUnsavedChanges(true);
    } catch (err: any) {
      console.error('Error updating segment:', err);
    }
  };

  // Handle override
  const handleOverride = async (
    segmentId: string,
    classification: SegmentClassification
  ) => {
    try {
      const response = await fetch(`/api/jobs/${jobId}/segments`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segmentId, userOverride: classification }),
      });

      if (!response.ok) throw new Error('Failed to update segment');

      const data = await response.json();
      setSegments(data.segments);
      setHasUnsavedChanges(true);
    } catch (err: any) {
      console.error('Error updating segment:', err);
    }
  };

  // Handle export
  const handleExport = async () => {
    setExporting(true);
    try {
      // First save any pending changes
      if (hasUnsavedChanges) {
        await fetch(`/api/jobs/${jobId}/review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ segmentUpdates: [] }),
        });
      }

      // Trigger export
      const response = await fetch(`/api/jobs/${jobId}/export`, {
        method: 'POST',
      });

      if (!response.ok) throw new Error('Failed to start export');

      setHasUnsavedChanges(false);
      // Refresh to show processing state
      await fetchJob();
    } catch (err: any) {
      console.error('Export error:', err);
      setError(err.message);
    } finally {
      setExporting(false);
    }
  };

  // Loading state
  if (loading) {
    return (
      <div className="min-h-screen bg-[#FDFCF8] flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-12 h-12 animate-spin text-[#556B2F] mx-auto mb-4" />
          <p className="text-stone-600">Loading review...</p>
        </div>
      </div>
    );
  }

  // Error state
  if (error || !job) {
    return (
      <div className="min-h-screen bg-[#FDFCF8] flex items-center justify-center">
        <div className="bg-white rounded-xl shadow-lg p-8 max-w-md text-center">
          <AlertCircle className="w-12 h-12 text-red-500 mx-auto mb-4" />
          <h2 className="text-xl font-bold text-stone-900 mb-2">Error</h2>
          <p className="text-stone-600 mb-4">{error || 'Job not found'}</p>
          <button
            onClick={() => router.push('/')}
            className="px-4 py-2 bg-[#556B2F] text-white rounded-lg hover:bg-[#435723]"
          >
            Back to Home
          </button>
        </div>
      </div>
    );
  }

  // Processing state
  if (job.status === 'VIDEO_PROCESSING') {
    return (
      <div className="min-h-screen bg-[#FDFCF8] flex items-center justify-center">
        <div className="bg-white rounded-xl shadow-lg p-8 max-w-md text-center">
          <Loader2 className="w-12 h-12 animate-spin text-[#556B2F] mx-auto mb-4" />
          <h2 className="text-xl font-bold text-stone-900 mb-2">
            Creating Your Videos
          </h2>
          <p className="text-stone-600 mb-4">{job.currentStep}</p>
          <div className="w-full bg-stone-200 rounded-full h-2 mb-2">
            <div
              className="bg-[#556B2F] h-2 rounded-full transition-all"
              style={{ width: `${job.progress}%` }}
            />
          </div>
          <p className="text-sm text-stone-500">{job.progress}% complete</p>
        </div>
      </div>
    );
  }

  // Completed state
  if (job.status === 'COMPLETED') {
    return (
      <div className="min-h-screen bg-[#FDFCF8] flex items-center justify-center">
        <div className="bg-white rounded-xl shadow-lg p-8 max-w-md text-center">
          <CheckCircle2 className="w-12 h-12 text-green-500 mx-auto mb-4" />
          <h2 className="text-xl font-bold text-stone-900 mb-2">
            Processing Complete!
          </h2>
          <p className="text-stone-600 mb-6">
            Your videos are ready to download.
          </p>

          <div className="space-y-3">
            {job.cleanLecturePath && (
              <a
                href={job.cleanLecturePath}
                download
                className="flex items-center justify-center gap-2 w-full px-4 py-3 bg-[#556B2F] text-white rounded-lg hover:bg-[#435723]"
              >
                <Download size={18} />
                Download Clean Lecture
              </a>
            )}
            {job.questionsPath && (
              <a
                href={job.questionsPath}
                download
                className="flex items-center justify-center gap-2 w-full px-4 py-3 bg-stone-100 text-stone-700 rounded-lg hover:bg-stone-200"
              >
                <Download size={18} />
                Download Questions
              </a>
            )}
            <button
              onClick={() => router.push('/')}
              className="w-full px-4 py-2 text-stone-600 hover:text-stone-900"
            >
              Process Another Lecture
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Review state (REVIEW_READY)
  return (
    <div className="min-h-screen bg-[#FDFCF8] flex flex-col">
      {/* Header */}
      <header className="bg-white border-b px-6 py-4">
        <div className="flex items-center justify-between max-w-7xl mx-auto">
          <div className="flex items-center gap-4">
            <button
              onClick={() => router.push('/')}
              className="p-2 hover:bg-stone-100 rounded-lg"
            >
              <ArrowLeft size={20} />
            </button>
            <div>
              <h1 className="text-xl font-bold text-stone-900">
                Review Your Lecture
              </h1>
              <p className="text-sm text-stone-500">
                {job.originalFilename}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {hasUnsavedChanges && (
              <span className="text-sm text-amber-600 flex items-center gap-1">
                <RefreshCw size={14} />
                Unsaved changes
              </span>
            )}
            <button
              onClick={handleExport}
              disabled={exporting}
              className="flex items-center gap-2 px-5 py-2.5 bg-[#556B2F] text-white rounded-xl font-medium hover:bg-[#435723] disabled:opacity-50"
            >
              {exporting ? (
                <>
                  <Loader2 size={18} className="animate-spin" />
                  Exporting...
                </>
              ) : (
                <>
                  <Download size={18} />
                  Export Videos
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main content */}
      <div className="flex-1 flex">
        {/* Left panel - Video + Timeline + Stats */}
        <div className="flex-1 p-6 space-y-4 overflow-y-auto">
          {/* Video player */}
          <div className="bg-white rounded-xl border p-4">
            {job.videoPath ? (
              <VideoPlayer
                src={`/uploads/${jobId}/original.mp4`}
                currentTime={currentTime}
                onTimeUpdate={setCurrentTime}
              />
            ) : (
              <div className="aspect-video bg-stone-100 rounded-lg flex items-center justify-center text-stone-400">
                No video available
              </div>
            )}
          </div>

          {/* Timeline */}
          <div className="bg-white rounded-xl border p-4">
            <h3 className="text-sm font-bold text-stone-900 mb-3">Timeline</h3>
            <Timeline
              segments={segments}
              totalDuration={job.originalDuration || 0}
              currentTime={currentTime}
              onSeek={handleSeek}
            />
          </div>

          {/* Stats */}
          <StatsCard stats={stats} />
        </div>

        {/* Right panel - Transcript */}
        <div className="w-[400px] border-l bg-white">
          <TranscriptPanel
            segments={segments}
            activeSegmentId={activeSegmentId}
            onSegmentClick={handleSegmentClick}
            onToggleInclusion={handleToggleInclusion}
            onOverride={handleOverride}
          />
        </div>
      </div>
    </div>
  );
}
