'use client';

import { memo } from 'react';

interface VideoStageProps {
  src: string;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  onTimeUpdate: () => void;
  onLoadedMetadata: () => void;
  /** Natural end of playback — the end-of-video quiz review deck's trigger. Omitted where there is none. */
  onEnded?: () => void;
  /** WebVTT captions for the narration; omitted/null until (or unless) they exist. */
  tracksUrl?: string | null;
}

/**
 * The video element itself. Memoized with stable props (a ref object + two
 * useCallback handlers) so scene-boundary re-renders of StudyPlayer never touch
 * the player's DOM.
 *
 * The caption track is `default` so captions are on from the first play: the
 * deliverable is spoken narration over slides, and a deaf or hard-of-hearing
 * viewer should not have to discover a menu to get any of it. Hearing viewers
 * can switch it off in the native control bar.
 */
const VideoStage = memo(function VideoStage({
  src,
  videoRef,
  onTimeUpdate,
  onLoadedMetadata,
  onEnded,
  tracksUrl = null,
}: VideoStageProps) {
  return (
    <video
      ref={videoRef}
      src={src}
      controls
      playsInline
      preload="metadata"
      onTimeUpdate={onTimeUpdate}
      onLoadedMetadata={onLoadedMetadata}
      onEnded={onEnded}
      className="aspect-video w-full rounded-lg bg-black"
    >
      {tracksUrl && (
        <track kind="captions" srcLang="en" label="English" default src={tracksUrl} />
      )}
    </video>
  );
});

export default VideoStage;
