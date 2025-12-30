// app/results/[id]/page.tsx
// Results viewing page with video players and download options

'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { 
  Download, 
  Loader2, 
  CheckCircle, 
  Clock, 
  MessageSquare, 
  BookOpen,
  ChevronDown,
  ChevronUp,
  AlertCircle
} from 'lucide-react';
import { ProcessingJob } from '@/lib/types';

export default function ResultsPage() {
  const params = useParams();
  const router = useRouter();
  const jobId = params.id as string;
  
  const [job, setJob] = useState<ProcessingJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>('');
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);
  
  useEffect(() => {
    if (!jobId) return;
    
    // Poll for job status
    const pollInterval = setInterval(async () => {
      try {
        const response = await fetch(`/api/status/${jobId}`);
        
        if (!response.ok) {
          throw new Error('Failed to fetch job status');
        }
        
        const data = await response.json();
        setJob(data.job);
        setLoading(false);
        
        // Stop polling if job is complete or failed
        if (data.job.status === 'completed' || data.job.status === 'failed') {
          clearInterval(pollInterval);
        }
      } catch (err: any) {
        setError(err.message);
        setLoading(false);
        clearInterval(pollInterval);
      }
    }, 1000); // Poll every second
    
    return () => clearInterval(pollInterval);
  }, [jobId]);
  
  if (loading && !job) {
    return (
      <div className="min-h-screen bg-linear-to-br from-blue-50 to-indigo-100 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-12 h-12 animate-spin text-blue-600 mx-auto mb-4" />
          <p className="text-gray-600">Loading job status...</p>
        </div>
      </div>
    );
  }
  
  if (error) {
    return (
      <div className="min-h-screen bg-linear-to-br from-blue-50 to-indigo-100 flex items-center justify-center">
        <div className="bg-white rounded-lg shadow-xl p-8 max-w-md">
          <AlertCircle className="w-12 h-12 text-red-600 mx-auto mb-4" />
          <h2 className="text-xl font-bold text-gray-900 mb-2 text-center">Error</h2>
          <p className="text-gray-600 text-center mb-4">{error}</p>
          <button
            onClick={() => router.push('/')}
            className="w-full py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            Back to Upload
          </button>
        </div>
      </div>
    );
  }
  
  if (!job) return null;
  
  // Processing in progress
  if (job.status === 'processing' || job.status === 'pending') {
    return (
      <div className="min-h-screen bg-linear-to-br from-blue-50 to-indigo-100">
        <div className="container mx-auto px-4 py-12">
          <div className="max-w-2xl mx-auto">
            <div className="bg-white rounded-lg shadow-xl p-8">
              <div className="text-center mb-6">
                <Loader2 className="w-16 h-16 animate-spin text-blue-600 mx-auto mb-4" />
                <h2 className="text-2xl font-bold text-gray-900 mb-2">
                  Processing Your Lecture
                </h2>
                <p className="text-gray-600">{job.currentStep}</p>
              </div>
              
              {/* Progress Bar */}
              <div className="mb-6">
                <div className="flex justify-between text-sm text-gray-600 mb-2">
                  <span>Progress</span>
                  <span>{Math.round(job.progress)}%</span>
                </div>
                <div className="w-full bg-gray-200 rounded-full h-3">
                  <div
                    className="bg-blue-600 h-3 rounded-full transition-all duration-300"
                    style={{ width: `${job.progress}%` }}
                  />
                </div>
              </div>
              
              {/* Processing Steps */}
              <div className="space-y-3 text-sm">
                <ProcessingStep 
                  label="Uploading files" 
                  completed={job.progress > 5}
                  active={job.progress <= 5}
                />
                <ProcessingStep 
                  label="Parsing transcript" 
                  completed={job.progress > 25}
                  active={job.progress > 5 && job.progress <= 25}
                />
                <ProcessingStep 
                  label="Classifying content" 
                  completed={job.progress > 40}
                  active={job.progress > 25 && job.progress <= 40}
                />
                <ProcessingStep 
                  label="Creating clean lecture" 
                  completed={job.progress > 70}
                  active={job.progress > 40 && job.progress <= 70}
                />
                <ProcessingStep 
                  label="Creating questions video" 
                  completed={job.progress > 95}
                  active={job.progress > 70 && job.progress <= 95}
                />
                <ProcessingStep 
                  label="Finalizing" 
                  completed={job.progress === 100}
                  active={job.progress > 95}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }
  
  // Failed
  if (job.status === 'failed') {
    return (
      <div className="min-h-screen bg-linear-to-br from-blue-50 to-indigo-100 flex items-center justify-center">
        <div className="bg-white rounded-lg shadow-xl p-8 max-w-md">
          <AlertCircle className="w-12 h-12 text-red-600 mx-auto mb-4" />
          <h2 className="text-xl font-bold text-gray-900 mb-2 text-center">Processing Failed</h2>
          <p className="text-gray-600 text-center mb-4">{job.error || 'Unknown error'}</p>
          <button
            onClick={() => router.push('/')}
            className="w-full py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }
  
  // Completed - show results
  const result = job.result!;

  // Prefer fine-grained display segments (preserve small transcript bubbles)
  // If not provided, fall back to the originalTranscript
  const displaySegmentsSorted: any[] = (() => {
    if (result.displaySegments) {
      const merged = [
        ...(result.displaySegments.lecture || []),
        ...(result.displaySegments.questions || []),
        ...(result.displaySegments.tangents || []),
      ];
      return merged.sort((a, b) => a.start - b.start);
    }
    return result.originalTranscript || [];
  })();
  
  return (
    <div className="min-h-screen bg-linear-to-br from-blue-50 to-indigo-100">
      <div className="container mx-auto px-4 py-12">
        <div className="max-w-6xl mx-auto">
          {/* Header */}
          <div className="text-center mb-8">
            <CheckCircle className="w-16 h-16 text-green-600 mx-auto mb-4" />
            <h1 className="text-3xl font-bold text-gray-900 mb-2">
              Processing Complete!
            </h1>
            <p className="text-gray-600">Your lecture has been cleaned and organized</p>
          </div>
          
          {/* Statistics */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
            <StatCard
              icon={<Clock className="w-6 h-6" />}
              label="Original Duration"
              value={formatDuration(result.stats.originalDuration)}
              color="blue"
            />
            <StatCard
              icon={<BookOpen className="w-6 h-6" />}
              label="Clean Lecture"
              value={formatDuration(result.stats.cleanDuration)}
              color="green"
            />
            <StatCard
              icon={<MessageSquare className="w-6 h-6" />}
              label="Student Questions"
              value={formatDuration(result.stats.questionsDuration)}
              color="purple"
            />
            <StatCard
              icon={<CheckCircle className="w-6 h-6" />}
              label="Removed Content"
              value={formatDuration(result.stats.removedDuration)}
              color="orange"
            />
          </div>
          
          {/* Video Players */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
            {/* Clean Lecture */}
            <VideoCard
              title="Clean Lecture"
              description="Core instructional content without tangents"
              videoUrl={result.cleanLectureUrl}
              segments={result.segments.lecture}
              color="green"
            />
            
            {/* Student Questions */}
            {result.questionsUrl && (
              <VideoCard
                title="Student Questions"
                description="All student questions and discussions"
                videoUrl={result.questionsUrl}
                segments={result.segments.questions}
                color="purple"
              />
            )}
          </div>
          
          {/* Transcript Viewer */}
          <div className="bg-white rounded-lg shadow-xl p-6 mb-8">
            <button
              onClick={() => setTranscriptExpanded(!transcriptExpanded)}
              className="w-full flex items-center justify-between text-left"
            >
              <h3 className="text-xl font-bold text-gray-900">Original Transcript</h3>
              {transcriptExpanded ? (
                <ChevronUp className="w-5 h-5 text-gray-600" />
              ) : (
                <ChevronDown className="w-5 h-5 text-gray-600" />
              )}
            </button>
            
            {transcriptExpanded && (
              <div className="mt-4 max-h-96 overflow-y-auto space-y-3">
                {displaySegmentsSorted.map((segment, index) => (
                  <div key={index} className="border-l-4 border-gray-300 pl-4 py-2">
                    <div className="flex items-center gap-2 text-sm text-gray-500 mb-1">
                      <span className="font-medium">{segment.speaker}</span>
                      <span>•</span>
                      <span>{formatTime(segment.start)}</span>
                    </div>
                    <p className="text-gray-700">{segment.text}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
          
          {/* Back Button */}
          <div className="text-center">
            <button
              onClick={() => router.push('/')}
              className="px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700"
            >
              Process Another Lecture
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Helper Components

function ProcessingStep({ label, completed, active }: { 
  label: string; 
  completed: boolean; 
  active: boolean;
}) {
  return (
    <div className="flex items-center gap-3">
      {completed ? (
        <CheckCircle className="w-5 h-5 text-green-600 shrink-0" />
      ) : active ? (
        <Loader2 className="w-5 h-5 text-blue-600 animate-spin shrink-0" />
      ) : (
        <div className="w-5 h-5 rounded-full border-2 border-gray-300 shrink-0" />
      )}
      <span className={completed ? 'text-gray-900' : 'text-gray-500'}>{label}</span>
    </div>
  );
}

function StatCard({ icon, label, value, color }: {
  icon: React.ReactNode;
  label: string;
  value: string;
  color: string;
}) {
  const colors = {
    blue: 'bg-blue-100 text-blue-700',
    green: 'bg-green-100 text-green-700',
    purple: 'bg-purple-100 text-purple-700',
    orange: 'bg-orange-100 text-orange-700',
  };
  
  return (
    <div className="bg-white rounded-lg shadow p-4">
      <div className={`inline-flex p-2 rounded-lg mb-2 ${colors[color as keyof typeof colors]}`}>
        {icon}
      </div>
      <p className="text-sm text-gray-600 mb-1">{label}</p>
      <p className="text-2xl font-bold text-gray-900">{value}</p>
    </div>
  );
}

function VideoCard({ title, description, videoUrl, segments, color }: {
  title: string;
  description: string;
  videoUrl: string;
  segments: any[];
  color: string;
}) {
  const colors = {
    green: 'from-green-500 to-green-600',
    purple: 'from-purple-500 to-purple-600',
  };
  
  return (
    <div className="bg-white rounded-lg shadow-xl overflow-hidden">
      <div className={`bg-linear-to-r ${colors[color as keyof typeof colors]} p-4`}>
        <h3 className="text-xl font-bold text-white">{title}</h3>
        <p className="text-white/90 text-sm">{description}</p>
      </div>
      
      <div className="p-4">
        <video
          controls
          className="w-full rounded-lg mb-4"
          src={videoUrl}
        >
          Your browser does not support the video tag.
        </video>
        
        <div className="flex items-center justify-between mb-4">
          <span className="text-sm text-gray-600">{segments.length} segments</span>
          <a
            href={videoUrl}
            download
            className="flex items-center gap-2 px-4 py-2 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
          >
            <Download className="w-4 h-4" />
            Download
          </a>
        </div>
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  
  if (h > 0) {
    return `${h}h ${m}m`;
  }
  return `${m}m ${s}s`;
}

function formatTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}