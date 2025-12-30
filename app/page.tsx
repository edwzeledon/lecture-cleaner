// app/page.tsx
// Main upload interface

'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  X,
  Sparkles,
  Server,
  Layout,
  Cpu,
  BookOpen,
  RefreshCcw,
  FileJson,
  FileVideo,
  FileText,
  Upload,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Play,
  Pause,
  MonitorPlay,
  MessageCircle,
  Download,
} from 'lucide-react';


// --- Types & Mock Data ---

type Segment = {
  id: string;
  start: number;
  end: number;
  text: string;
  speaker: string;
};

type TranscriptData = {
  lecture: Segment[];
  questions: Segment[];
};

const MOCK_TRANSCRIPT: TranscriptData = {
  lecture: [
    { id: 'l1', start: 0, end: 4, text: "Welcome everyone. Today we'll cover the MVP architecture.", speaker: "Professor" },
    { id: 'l2', start: 4.5, end: 9, text: "We are focusing on local-first development using Next.js and FFmpeg.", speaker: "Professor" },
    { id: 'l3', start: 12, end: 18, text: "If you look at the diagram, the node backend handles the child_process spawning.", speaker: "Professor" },
    { id: 'l4', start: 22, end: 28, text: "This ensures we can run offline without cloud costs.", speaker: "Professor" },
    { id: 'l5', start: 35, end: 40, text: "Now, let's look at the segmentation logic.", speaker: "Professor" },
  ],
  questions: [
    { id: 'q1', start: 9.5, end: 11.5, text: "Professor, do we need to install FFmpeg manually?", speaker: "Student" },
    { id: 'q2', start: 19, end: 21.5, text: "Wait, is the transcript parsing done on the client?", speaker: "Student" },
  ]
};

const DEMO_VIDEO_URL = "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4";

// --- UI Helpers ---

const Button = ({ 
  children, 
  onClick, 
  variant = 'primary', 
  className = '', 
  disabled = false,
  icon: Icon
}: { 
  children: React.ReactNode; 
  onClick?: () => void; 
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost'; 
  className?: string; 
  disabled?: boolean;
  icon?: any;
}) => {
  const baseStyle = "inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl font-medium transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed";
  
  const variants: Record<string, string> = {
    primary: "bg-[#556B2F] hover:bg-[#435723] text-white focus:ring-[#556B2F]",
    secondary: "bg-[#E6E4DD] hover:bg-[#D8D5CC] text-stone-800 focus:ring-stone-400",
    outline: "border border-stone-300 hover:bg-stone-50 text-stone-700 focus:ring-stone-400",
    ghost: "hover:bg-stone-100 text-stone-600 hover:text-stone-800"
  };

  return (
    <button 
      onClick={onClick} 
      className={`${baseStyle} ${variants[variant]} ${className}`}
      disabled={disabled}
    >
      {Icon && <Icon size={18} />}
      {children}
    </button>
  );
};

const ProgressBar = ({ progress }: { progress: number }) => (
  <div className="w-full bg-stone-200 rounded-full h-2.5 mb-2 overflow-hidden">
    <div 
      className="bg-[#556B2F] h-2.5 rounded-full transition-all duration-300 ease-out" 
      style={{ width: `${progress}%` }}
    ></div>
  </div>
);

const TranscriptRow = ({ 
  segment, 
  isActive, 
  onClick 
}: { 
  segment: Segment; 
  isActive: boolean; 
  onClick: () => void 
}) => {
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isActive && rowRef.current) {
      rowRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [isActive]);

  return (
    <div 
      ref={rowRef}
      onClick={onClick}
      className={`
        group p-4 mb-3 rounded-lg cursor-pointer transition-all duration-200 border
        ${isActive 
          ? 'bg-[#F4F5F0] border-[#556B2F] shadow-sm' 
          : 'bg-white border-transparent hover:border-stone-200 hover:shadow-sm'
        }
      `}
    >
      <div className="flex justify-between items-center mb-1">
        <span className={`text-xs font-bold uppercase tracking-wider ${isActive ? 'text-[#556B2F]' : 'text-stone-400'}`}>
          {segment.speaker}
        </span>
        <span className="text-xs font-mono text-stone-400">
          {new Date(segment.start * 1000).toISOString().substr(14, 5)}
        </span>
      </div>
      <p className={`text-sm leading-relaxed ${isActive ? 'text-stone-900 font-medium' : 'text-stone-600'}`}>
        {segment.text}
      </p>
    </div>
  );
};

const SpecModal = ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) => {
  if (!isOpen) return null;
  
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-900/40 backdrop-blur-sm">
      <div className="bg-[#FDFCF8] rounded-2xl shadow-xl w-full max-w-3xl max-h-[85vh] overflow-hidden flex flex-col">
        <div className="p-6 border-b border-stone-200 flex justify-between items-center bg-white">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-[#E6E4DD] rounded-lg">
               <FileCodeIcon className="text-stone-700" size={20} />
            </div>
            <div>
              <h2 className="text-xl font-bold text-stone-900">MVP Build Prompt</h2>
              <p className="text-xs text-stone-500 font-mono">LectureCleaner (Local-First)</p>
            </div>
          </div>
          <button onClick={onClose} className="text-stone-400 hover:text-stone-600">
            <X size={24} />
          </button>
        </div>
        
        <div className="overflow-y-auto p-6 space-y-8 custom-scrollbar">
          <section>
            <h3 className="flex items-center gap-2 text-[#556B2F] font-bold mb-3">
              <Sparkles size={18} /> Goal
            </h3>
            <div className="bg-stone-50 p-4 rounded-xl text-sm text-stone-700 leading-relaxed border border-stone-100">
              <p className="mb-2">Given a local <strong>MP4 lecture recording</strong> and a <strong>timestamped transcript</strong> (Zoom-style), automatically:</p>
              <ul className="list-disc pl-5 space-y-1 text-stone-600">
                <li>Remove off-topic professor tangents</li>
                <li>Separate /* Line 180 omitted */ into a second output</li>
                <li>Stitch new videos from the original MP4</li>
              </ul>
              <p className="mt-2 font-medium">No deployment. Runs entirely on localhost.</p>
            </div>
          </section>

          <section>
            <h3 className="flex items-center gap-2 text-[#556B2F] font-bold mb-3">
              <Server size={18} /> Tech Stack (Required)
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {['Next.js (App Router, TS)', 'React', 'Node.js backend (internal)', 'FFmpeg (local)', 'No cloud services', 'No Whisper / ASR'].map((item) => (
                <div key={item} className="px-3 py-2 bg-white border border-stone-200 rounded-lg text-sm text-stone-600 font-mono">
                  {item}
                </div>
              ))}
            </div>
          </section>

          <section>
            <h3 className="flex items-center gap-2 text-[#556B2F] font-bold mb-3">
              <Layout size={18} /> Core Requirements
            </h3>
            <div className="space-y-4">
              <div className="border-l-2 border-[#556B2F] pl-4">
                <h4 className="font-semibold text-stone-900 mb-1">Frontend</h4>
                <p className="text-sm text-stone-600">Drag-and-drop MP4 upload, Transcript upload (.json/.txt), "Process Lecture" button, Results page with dual video players.</p>
              </div>
              <div className="border-l-2 border-stone-300 pl-4">
                <h4 className="font-semibold text-stone-900 mb-1">Transcript Format</h4>
                <div className="bg-stone-900 text-stone-50 p-3 rounded-lg text-xs font-mono overflow-x-auto mt-2">
                  /* Lines 214-222 omitted */
                </div>
              </div>
            </div>
          </section>

           <section>
            <h3 className="flex items-center gap-2 text-[#556B2F] font-bold mb-3">
              <Cpu size={18} /> Logic & Processing
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="bg-[#F4F5F0] p-4 rounded-xl">
                <h4 className="font-bold text-[#556B2F] text-sm mb-2">Segmentation Logic</h4>
                <ul className="text-xs space-y-2 text-stone-700">
                  /* Lines 236-239 omitted */
                </ul>
              </div>
              <div className="bg-[#F4F5F0] p-4 rounded-xl">
                <h4 className="font-bold text-[#556B2F] text-sm mb-2">Video Processing</h4>
                <ul className="text-xs space-y-2 text-stone-700">
                  /* Lines 244-248 omitted */
                </ul>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};

// --- Main Application ---

export default function UploadPage() {
  const router = useRouter();
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'uploading' | 'processing' | 'ready' | 'error'>('idle');
  const [progress, setProgress] = useState(0);
  const [activeTab, setActiveTab] = useState<'lecture' | 'questions'>('lecture');
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptData | null>(null);
  const [showSpec, setShowSpec] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);

  // Playback and transcript helpers
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime || 0);
    }
  };

  const togglePlay = () => {
    if (!videoRef.current) return;
    if (videoRef.current.paused) {
      videoRef.current.play().catch(() => {});
      setIsPlaying(true);
    } else {
      videoRef.current.pause();
      setIsPlaying(false);
    }
  };

  const jumpToTime = (t: number) => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = t;
    videoRef.current.play().catch(() => {});
    setIsPlaying(true);
  };

  // Derived active segments for current tab
  const activeSegments = transcript ? (activeTab === 'lecture' ? transcript.lecture : transcript.questions) : [];

  // Update active segment based on currentTime
  useEffect(() => {
    if (!activeSegments || activeSegments.length === 0) {
      setActiveSegmentId(null);
      return;
    }

    const found = activeSegments.find(s => currentTime >= s.start && currentTime <= s.end);
    setActiveSegmentId(found ? found.id : null);
  }, [currentTime, activeTab, transcript]);

  // Cleanup polling interval on unmount
  useEffect(() => {
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, []);

  const handleVideoDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const droppedFile = e.dataTransfer.files[0];
    if (droppedFile && droppedFile.type.includes('video/')) {
      setVideoFile(droppedFile);
      setVideoUrl(URL.createObjectURL(droppedFile));
    } else {
      alert("Please upload a valid .mp4 file");
    }
  };

  const handleVideoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setVideoFile(e.target.files[0]);
      setVideoUrl(URL.createObjectURL(e.target.files[0]));
    }
  };


  const handleReset = () => {
    setVideoFile(null);
    setVideoUrl(null);
    setStatus('idle');
    setTranscript(null);
    setCurrentTime(0);
    setIsPlaying(false);
  };

  const startDemo = () => {
    setVideoFile(null);
    setVideoUrl(DEMO_VIDEO_URL);
    // keep simulated processing for demo
    setStatus('uploading');
    setProgress(0);

    let p = 0;
    const interval = setInterval(() => {
      p += 2;
      if (p >= 100) {
        clearInterval(interval);
        setStatus('ready');
        setTranscript(MOCK_TRANSCRIPT);
        setIsPlaying(true);
        if (videoRef.current) videoRef.current.play();
      } else {
        if (p === 30) setStatus('processing');
        setProgress(p);
      }
    }, 50);
  };

  // Use backend when files are provided; otherwise demo mode
  const processLecture = async () => {
      if (!videoFile) {
        startDemo();
        return;
      }

    setStatus('uploading');
    setProgress(0);

    try {
      const formData = new FormData();
      formData.append('video', videoFile);


      const resp = await fetch('/api/process', {
        method: 'POST',
        body: formData,
      });

      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));
        throw new Error(data.error || 'Processing failed');
      }

      const data = await resp.json();
      const newJobId = data.jobId;
      setJobId(newJobId);

      // Begin polling job status and stay on this progress screen
      if (pollRef.current) {
        clearInterval(pollRef.current);
      }

      pollRef.current = window.setInterval(async () => {
        try {
          const s = await fetch(`/api/status/${newJobId}`);
          if (!s.ok) return;
          const j = await s.json();
          const job = j.job;
          setProgress(job.progress ?? 0);

          if (job.status === 'completed') {
            if (pollRef.current) {
              clearInterval(pollRef.current);
              pollRef.current = null;
            }
            setStatus('ready');
            setProgress(100);

            // Build transcript data from job result
            const orig = job.result?.originalTranscript ?? [];
            const lectureRanges = job.result?.segments?.lecture ?? [];
            const questionsRanges = job.result?.segments?.questions ?? [];

            const mapRanges = (ranges: any[]) => ranges.map((r: any, idx: number) => {
              const texts = orig.filter((o: any) => (o.start >= r.start - 0.01 && o.start <= r.end + 0.01));
              const text = texts.map((t: any) => t.text).join(' ');
              return { id: `${idx}-${r.start}`, start: r.start, end: r.end, text, speaker: texts[0]?.speaker ?? 'Speaker' };
            });

            setTranscript({ lecture: mapRanges(lectureRanges), questions: mapRanges(questionsRanges) });

            // Set video URL to the output clean lecture if present
            if (job.result?.cleanLectureUrl) {
              setVideoUrl(job.result.cleanLectureUrl);
              // attempt to autoplay
              setTimeout(() => {
                if (videoRef.current) {
                  videoRef.current.load();
                  videoRef.current.play().catch(() => {});
                  setIsPlaying(true);
                }
              }, 300);
            }
          } else if (job.status === 'failed') {
            if (pollRef.current) {
              clearInterval(pollRef.current);
              pollRef.current = null;
            }
            setStatus('error');
            setProgress(0);
            alert(job.error || 'Processing failed');
          } else {
            setStatus('processing');
          }
        } catch (err) {
          console.error('Polling error', err);
        }
      }, 1500);
    } catch (err: any) {
      console.error('Processing error:', err);
      setStatus('error');
      setProgress(0);
      alert(err?.message || 'Processing failed');
    }
  };

  return (
    <div className="min-h-screen bg-[#FDFCF8] text-stone-800 font-sans selection:bg-[#556B2F] selection:text-white relative">
      
      <SpecModal isOpen={showSpec} onClose={() => setShowSpec(false)} />

      <header className="bg-white border-b border-stone-200 sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-[#556B2F] rounded-lg flex items-center justify-center text-white">
              <Layout size={18} />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-stone-900">LectureCleaner</h1>
              <p className="text-xs text-stone-500 font-medium">Local-first MVP</p>
            </div>
          </div>
          
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={() => setShowSpec(true)} icon={BookOpen} className="text-xs hidden sm:flex">
              Build Prompt
            </Button>
            {status === 'ready' && (
               <Button variant="ghost" onClick={handleReset} icon={RefreshCcw} className="text-xs">
                 New Project
               </Button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        
        {status === 'idle' && (
          <div className="max-w-3xl mx-auto mt-10">
            <div className="text-center mb-8">
              <h2 className="text-2xl font-bold text-stone-900 mb-2">Start New Project</h2>
              <p className="text-stone-500">Upload your lecture materials to begin segmentation.</p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-1 gap-6">
              <div 
                className={`
                  p-8 border-2 border-dashed rounded-2xl text-center transition-all cursor-default
                  ${videoFile ? 'border-[#556B2F] bg-[#F4F5F0]' : 'border-stone-300 bg-stone-50 hover:border-stone-400'}
                `}
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleVideoDrop}
              >
                <div className="w-12 h-12 bg-white rounded-full shadow-sm flex items-center justify-center mx-auto mb-4">
                  {videoFile ? <CheckCircle2 className="text-[#556B2F]" /> : <FileVideo className="text-stone-400" />}
                </div>
                <h3 className="font-semibold text-stone-900 mb-1">
                  {videoFile ? videoFile.name : "Upload MP4"}
                </h3>
                <p className="text-xs text-stone-500 mb-4">
                  {videoFile ? `${(videoFile.size / (1024*1024)).toFixed(1)} MB` : "Drag & drop or select"}
                </p>
                <label className="inline-block">
                  <span className="text-xs font-bold text-[#556B2F] hover:underline cursor-pointer">
                    {videoFile ? "Change Video" : "Select Video"}
                  </span>
                  <input type="file" accept="video/mp4" className="hidden" onChange={handleVideoSelect} />
                </label>
              </div>
            </div>

            <div className="mt-10 flex flex-col items-center gap-4">
              <Button 
                onClick={processLecture} 
                disabled={!videoFile} 
                className="w-full md:w-auto min-w-50"
                icon={Cpu}
              >
                Process Lecture
              </Button>
              
              <div className="flex items-center gap-4 w-full justify-center">
                 <div className="h-px bg-stone-200 flex-1 max-w-25"></div>
                 <span className="text-xs text-stone-400 font-medium">OR</span>
                 <div className="h-px bg-stone-200 flex-1 max-w-25"></div>
              </div>

              <Button 
                variant="secondary" 
                icon={Sparkles} 
                onClick={startDemo}
              >
                Try Demo Mode
              </Button>
            </div>
          </div>
        )}

        {(status === 'uploading' || status === 'processing') && (
          <div className="max-w-xl mx-auto mt-32 text-center">
            <h3 className="text-xl font-medium text-stone-900 mb-2">
              {status === 'uploading' ? 'Analyzing Files...' : 'Segmenting Content...'}
            </h3>
            <p className="text-stone-500 mb-6 text-sm">
              {status === 'uploading' 
                ? 'Parsing transcript and preparing video buffer.' 
                : 'Applying classifier: separating questions from lecture.'}
            </p>
            <div className="bg-white p-6 rounded-2xl shadow-sm border border-stone-100">
              <div className="flex justify-between text-xs font-semibold text-stone-500 mb-2">
                <span>PROGRESS</span>
                <span>{progress}%</span>
              </div>
              <ProgressBar progress={progress} />
              <div className="flex gap-4 mt-6 justify-center text-xs text-stone-400">
                <span className={`flex items-center gap-1 ${status === 'processing' ? 'text-[#556B2F]' : ''}`}>
                  <FileJson size={14} /> Parse
                </span>
                <span className={`flex items-center gap-1 ${status === 'processing' ? 'text-stone-800' : ''}`}>
                  <Cpu size={14} className={status === 'processing' ? 'animate-spin' : ''} /> 
                  Classify
                </span>
              </div>
            </div>
          </div>
        )}

        {status === 'ready' && transcript && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 h-[calc(100vh-140px)]">
            <div className="lg:col-span-8 flex flex-col h-full">
              <div className="bg-black rounded-2xl overflow-hidden shadow-lg aspect-video relative group shrink-0">
                <video 
                  ref={videoRef}
                  src={videoUrl || ""}
                  className="w-full h-full object-contain"
                  onTimeUpdate={handleTimeUpdate}
                  onEnded={() => setIsPlaying(false)}
                  onClick={togglePlay}
                  autoPlay
                />
                
                {/* Custom Overlay Controls */}
                <div className="absolute inset-0 bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                  <div className="w-16 h-16 bg-white/90 rounded-full flex items-center justify-center shadow-lg backdrop-blur-sm pointer-events-auto cursor-pointer" onClick={togglePlay}>
                    {isPlaying ? <Pause className="text-stone-900 ml-0.5" fill="currentColor" /> : <Play className="text-stone-900 ml-1" fill="currentColor" />}
                  </div>
                </div>
              </div>

              <div className="mt-6 p-6 bg-white rounded-2xl border border-stone-200 shadow-sm flex flex-col sm:flex-row justify-between items-center gap-4">
                <div className="flex flex-col">
                  <h3 className="font-semibold text-stone-900">
                    {activeTab === 'lecture' ? 'Clean Lecture' : 'Student Questions'}
                  </h3>
                  <p className="text-sm text-stone-500">
                    {activeTab === 'lecture' 
                      ? 'Tangents removed. Stitched via FFmpeg.' 
                      : 'Isolated Q&A segments.'}
                  </p>
                </div>
                <div className="flex gap-3">
                   <Button variant="outline" icon={FileText} onClick={() => alert("Downloading formatted transcript...")}>
                     JSON
                   </Button>
                   <Button variant="primary" icon={Upload} onClick={() => alert("Downloading stitched video...")}>
                     Download MP4
                   </Button>
                </div>
              </div>
            </div>

            <div className="lg:col-span-4 flex flex-col h-full bg-stone-50 rounded-2xl border border-stone-200 overflow-hidden shadow-inner">
              <div className="flex border-b border-stone-200 bg-white">
                <button 
                  onClick={() => setActiveTab('lecture')}
                  className={`flex-1 py-4 text-sm font-medium transition-colors flex items-center justify-center gap-2 ${activeTab === 'lecture' ? 'text-[#556B2F] border-b-2 border-[#556B2F] bg-[#F4F5F0]' : 'text-stone-500 hover:text-stone-700 hover:bg-stone-50'}`}
                >
                  <MonitorPlay size={16} /> Lecture
                </button>
                <button 
                  onClick={() => setActiveTab('questions')}
                  className={`flex-1 py-4 text-sm font-medium transition-colors flex items-center justify-center gap-2 ${activeTab === 'questions' ? 'text-[#556B2F] border-b-2 border-[#556B2F] bg-[#F4F5F0]' : 'text-stone-500 hover:text-stone-700 hover:bg-stone-50'}`}
                >
                  <MessageCircle size={16} /> Questions
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 custom-scrollbar">
                {activeSegments.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-stone-400 p-8 text-center">
                    <AlertCircle size={32} className="mb-2 opacity-50" />
                    <p className="text-sm">No segments found for this category.</p>
                  </div>
                ) : (
                  activeSegments.map(seg => (
                    <TranscriptRow key={seg.id} segment={seg} isActive={seg.id === activeSegmentId} onClick={() => jumpToTime(seg.start)} />
                  ))
                )}
              </div>
              
              <div className="p-3 bg-white border-t border-stone-200 text-center">
                 <span className="text-xs text-stone-500">Ready — {transcript.lecture.length} lecture segments</span>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

// Icon helper
const FileCodeIcon = ({ className, size }: { className?: string, size?: number }) => (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="m10 13-2 2 2 2"/><path d="m14 17 2-2-2-2"/></svg>
);