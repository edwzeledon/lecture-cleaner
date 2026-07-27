'use client';

import { memo } from 'react';

interface VideoStageProps {
  src: string;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  onTimeUpdate: () => void;
  onLoadedMetadata: () => void;
}

/**
 * The video element itself. Memoized with stable props (a ref object + two
 * useCallback handlers) so scene-boundary re-renders of StudyPlayer never touch
 * the player's DOM.
 */
const VideoStage = memo(function VideoStage({
  src,
  videoRef,
  onTimeUpdate,
  onLoadedMetadata,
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
      className="aspect-video w-full rounded-lg bg-black"
    />
  );
});

export default VideoStage;
