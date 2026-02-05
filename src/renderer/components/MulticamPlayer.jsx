/**
 * Multicam Player - Single Track Selection
 * One video track + one audio track at a time for perfect sync
 */

const { useState, useEffect, useRef, useCallback } = React;

function MulticamPlayer({ asset, links, fps = 25 }) {
  // State
  const [activeVideoTrack, setActiveVideoTrack] = useState(1);
  const [activeAudioTrack, setActiveAudioTrack] = useState(1);
  const [availableVideoTracks, setAvailableVideoTracks] = useState([]);
  const [availableAudioTracks, setAvailableAudioTracks] = useState([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [loading, setLoading] = useState(true);
  const [currentVideoClip, setCurrentVideoClip] = useState(null);
  const [currentAudioClip, setCurrentAudioClip] = useState(null);

  // Refs
  const videoRef = useRef(null);
  const audioRef = useRef(null);
  const playbackTimeRef = useRef(0);
  const animationFrameRef = useRef(null);
  const currentVideoClipRef = useRef(null);
  const currentAudioClipRef = useRef(null);
  const isSeeking = useRef(false);

  // Organize links by track type and index
  const organizedTracks = React.useMemo(() => {
    if (!links || links.length === 0) return { video: {}, audio: {} };

    const video = {};
    const audio = {};

    links.forEach(link => {
      if (link.track_type === 'video') {
        if (!video[link.track_index]) video[link.track_index] = [];
        video[link.track_index].push(link);
      } else if (link.track_type === 'audio') {
        if (!audio[link.track_index]) audio[link.track_index] = [];
        audio[link.track_index].push(link);
      }
    });

    // Sort clips within each track by timeline_start
    Object.values(video).forEach(track => track.sort((a, b) => a.timeline_start - b.timeline_start));
    Object.values(audio).forEach(track => track.sort((a, b) => a.timeline_start - b.timeline_start));

    return { video, audio };
  }, [links]);

  // Calculate timeline range
  const { timelineStart, timelineDuration } = React.useMemo(() => {
    if (!links || links.length === 0) return { timelineStart: 0, timelineDuration: 0 };
    const start = Math.min(...links.map(link => link.timeline_start));
    const end = Math.max(...links.map(link => link.timeline_end));
    return { timelineStart: start, timelineDuration: end - start };
  }, [links]);

  // Initialize
  useEffect(() => {
    const videoTrackIndices = Object.keys(organizedTracks.video).map(Number).sort((a, b) => a - b);
    const audioTrackIndices = Object.keys(organizedTracks.audio).map(Number).sort((a, b) => a - b);

    setAvailableVideoTracks(videoTrackIndices);
    setAvailableAudioTracks(audioTrackIndices);

    // Set default active tracks to first available
    if (videoTrackIndices.length > 0 && !videoTrackIndices.includes(activeVideoTrack)) {
      setActiveVideoTrack(videoTrackIndices[0]);
    }
    if (audioTrackIndices.length > 0 && !audioTrackIndices.includes(activeAudioTrack)) {
      setActiveAudioTrack(audioTrackIndices[0]);
    }

    const durationSeconds = timelineDuration / fps;
    setDuration(durationSeconds);
    setLoading(false);

    console.log('=== MULTICAM INITIALIZED ===');
    console.log(`Timeline: ${timelineStart} to ${timelineStart + timelineDuration} frames (${durationSeconds.toFixed(2)}s)`);
    console.log(`Video tracks: ${videoTrackIndices.join(', ')}`);
    console.log(`Audio tracks: ${audioTrackIndices.join(', ')}`);

  }, [organizedTracks, timelineDuration, fps, timelineStart]);

  /**
   * Get the active clip for a given track at the current playhead position
   */
  const getActiveClip = useCallback((trackClips, playheadFrame) => {
    if (!trackClips) return null;
    return trackClips.find(clip =>
      playheadFrame >= clip.timeline_start && playheadFrame < clip.timeline_end
    );
  }, []);

  /**
   * Calculate the source time for a clip given the playhead position
   */
  const calculateSourceTime = useCallback((clip, playheadFrame) => {
    const relativeFrame = playheadFrame - clip.timeline_start;
    const sourceFrame = clip.source_in + relativeFrame;
    return sourceFrame / fps;
  }, [fps]);

  /**
   * Sync video and audio to the current timeline position
   */
  const syncToTime = useCallback(async (timelineTime, shouldPlay = false) => {
    if (isSeeking.current) return;
    isSeeking.current = true;

    try {
      const normalizedFrame = Math.floor(timelineTime * fps);
      const playheadFrame = timelineStart + normalizedFrame;

      const video = videoRef.current;
      const audio = audioRef.current;

      // Sync video
      const videoClips = organizedTracks.video[activeVideoTrack];
      const videoClip = getActiveClip(videoClips, playheadFrame);

      if (video && videoClip) {
        const sourceTime = calculateSourceTime(videoClip, playheadFrame);

        if (videoClip.id !== currentVideoClipRef.current?.id) {
          currentVideoClipRef.current = videoClip;
          setCurrentVideoClip(videoClip);
          video.src = `local-video://${videoClip.file_path}`;
          await new Promise(resolve => {
            video.onloadeddata = resolve;
            video.onerror = resolve;
          });
        }

        video.currentTime = sourceTime;
      } else if (video) {
        video.pause();
        currentVideoClipRef.current = null;
        setCurrentVideoClip(null);
      }

      // Sync audio
      const audioClips = organizedTracks.audio[activeAudioTrack];
      const audioClip = getActiveClip(audioClips, playheadFrame);

      if (audio && audioClip) {
        const sourceTime = calculateSourceTime(audioClip, playheadFrame);

        if (audioClip.id !== currentAudioClipRef.current?.id) {
          currentAudioClipRef.current = audioClip;
          setCurrentAudioClip(audioClip);
          audio.src = `local-video://${audioClip.file_path}`;
          console.log(`[Audio] Loading: ${audioClip.clean_name}, source_in=${audioClip.source_in}`);
          await new Promise(resolve => {
            audio.onloadeddata = resolve;
            audio.onerror = resolve;
          });
        }

        audio.currentTime = sourceTime;
        console.log(`[Audio] Seeking to ${sourceTime.toFixed(3)}s`);
      } else if (audio) {
        audio.pause();
        currentAudioClipRef.current = null;
        setCurrentAudioClip(null);
      }

      // Wait for both to be ready
      await Promise.all([
        video && new Promise(resolve => {
          if (video.readyState >= 2) resolve();
          else {
            video.addEventListener('canplay', resolve, { once: true });
            setTimeout(resolve, 200);
          }
        }),
        audio && new Promise(resolve => {
          if (audio.readyState >= 2) resolve();
          else {
            audio.addEventListener('canplay', resolve, { once: true });
            setTimeout(resolve, 200);
          }
        })
      ].filter(Boolean));

      // Start both together
      if (shouldPlay) {
        if (video && currentVideoClipRef.current) video.play().catch(() => {});
        if (audio && currentAudioClipRef.current) audio.play().catch(() => {});
      }

    } finally {
      isSeeking.current = false;
    }
  }, [fps, timelineStart, activeVideoTrack, activeAudioTrack, organizedTracks, getActiveClip, calculateSourceTime]);

  /**
   * Correct audio drift - sync audio to video master clock
   */
  const correctAudioDrift = useCallback((playheadFrame) => {
    const DRIFT_THRESHOLD = 0.05;

    const audio = audioRef.current;
    const audioClip = currentAudioClipRef.current;

    if (!audio || !audioClip || audio.paused) return;

    const expectedSourceTime = calculateSourceTime(audioClip, playheadFrame);
    const actualTime = audio.currentTime;
    const drift = actualTime - expectedSourceTime;

    if (Math.abs(drift) > DRIFT_THRESHOLD) {
      console.log(`[Audio] Drift: ${(drift * 1000).toFixed(0)}ms, correcting`);
      audio.currentTime = expectedSourceTime;
    }
  }, [calculateSourceTime]);

  /**
   * Update timeline display during playback
   */
  const updateTimeDisplay = useCallback(() => {
    if (!isPlaying) return;

    const video = videoRef.current;
    if (video && currentVideoClipRef.current) {
      const clip = currentVideoClipRef.current;
      const sourceFrame = Math.floor(video.currentTime * fps);
      const relativeFrame = sourceFrame - clip.source_in;
      const playheadFrame = clip.timeline_start + relativeFrame;
      const normalizedFrame = playheadFrame - timelineStart;
      const timelineTime = normalizedFrame / fps;

      if (timelineTime >= 0 && timelineTime <= duration) {
        playbackTimeRef.current = timelineTime;
        setCurrentTime(timelineTime);

        // Correct audio drift periodically
        if (Math.floor(normalizedFrame) % 15 === 0) {
          correctAudioDrift(playheadFrame);
        }

        // Check if we need to switch clips
        const videoClips = organizedTracks.video[activeVideoTrack];
        const newClip = getActiveClip(videoClips, playheadFrame);

        if (newClip && newClip.id !== clip.id) {
          syncToTime(timelineTime, true);
        }
      }
    }

    animationFrameRef.current = requestAnimationFrame(updateTimeDisplay);
  }, [isPlaying, fps, timelineStart, duration, activeVideoTrack, organizedTracks, getActiveClip, syncToTime, correctAudioDrift]);

  /**
   * Handle play/pause
   */
  const handlePlayPause = useCallback(async () => {
    if (isPlaying) {
      setIsPlaying(false);
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      videoRef.current?.pause();
      audioRef.current?.pause();
    } else {
      setIsPlaying(true);
      await syncToTime(playbackTimeRef.current, true);
      animationFrameRef.current = requestAnimationFrame(updateTimeDisplay);
    }
  }, [isPlaying, syncToTime, updateTimeDisplay]);

  /**
   * Handle seeking
   */
  const handleSeek = useCallback(async (newTime) => {
    playbackTimeRef.current = newTime;
    setCurrentTime(newTime);

    const wasPlaying = isPlaying;
    videoRef.current?.pause();
    audioRef.current?.pause();

    await syncToTime(newTime, wasPlaying);

    if (wasPlaying) {
      animationFrameRef.current = requestAnimationFrame(updateTimeDisplay);
    }
  }, [isPlaying, syncToTime, updateTimeDisplay]);

  /**
   * Get live timeline position from video element
   */
  const getLiveTimelinePosition = () => {
    const video = videoRef.current;
    const clip = currentVideoClipRef.current;

    if (video && clip && video.currentTime > 0) {
      const sourceFrame = Math.floor(video.currentTime * fps);
      const relativeFrame = sourceFrame - clip.source_in;
      const playheadFrame = clip.timeline_start + relativeFrame;
      const normalizedFrame = playheadFrame - timelineStart;
      const pos = normalizedFrame / fps;
      console.log(`[getLivePosition] video.currentTime=${video.currentTime.toFixed(2)}, calculated pos=${pos.toFixed(2)}`);
      return Math.max(0, pos);
    }

    console.log(`[getLivePosition] fallback to playbackTimeRef=${playbackTimeRef.current.toFixed(2)}`);
    return playbackTimeRef.current;
  };

  /**
   * Handle video track change
   */
  useEffect(() => {
    if (!loading) {
      const currentPos = getLiveTimelinePosition();
      console.log(`[Track Change] Video track -> ${activeVideoTrack}, position: ${currentPos.toFixed(2)}s`);
      currentVideoClipRef.current = null; // Force reload
      syncToTime(currentPos, isPlaying);
    }
  }, [activeVideoTrack]);

  /**
   * Handle audio track change
   */
  useEffect(() => {
    if (!loading) {
      const currentPos = getLiveTimelinePosition();
      console.log(`[Track Change] Audio track -> ${activeAudioTrack}, position: ${currentPos.toFixed(2)}s`);
      currentAudioClipRef.current = null; // Force reload
      syncToTime(currentPos, isPlaying);
    }
  }, [activeAudioTrack]);

  /**
   * Initial load
   */
  useEffect(() => {
    if (!loading && duration > 0) {
      syncToTime(0, false);
    }
  }, [loading, duration]);

  if (loading) {
    return <div className="text-center py-8 text-resolveTextMuted">Loading Multicam Player...</div>;
  }

  return (
    <div className="space-y-4">
      {/* Video Display */}
      <div className="bg-black rounded aspect-video flex items-center justify-center">
        <video
          ref={videoRef}
          className="w-full h-full object-contain"
          muted
          playsInline
        />
        <audio ref={audioRef} />
      </div>

      {/* Transport Controls */}
      <div className="bg-resolvePanel rounded p-3 space-y-3">
        {/* Scrubber */}
        <input
          type="range"
          min="0"
          max={duration}
          step={1 / fps}
          value={currentTime}
          onChange={(e) => handleSeek(parseFloat(e.target.value))}
          className="w-full h-1 bg-resolveTextMuted rounded-lg appearance-none cursor-pointer"
        />

        {/* Play/Pause Button */}
        <div className="flex items-center justify-center">
          <button
            onClick={handlePlayPause}
            className="px-6 py-2 bg-resolveAccent hover:bg-resolveAccentHover text-white rounded font-medium transition"
          >
            {isPlaying ? '⏸ Pause' : '▶ Play'}
          </button>
        </div>
      </div>

      {/* Video Track Selector */}
      <div className="bg-resolvePanel rounded p-3">
        <h4 className="text-xs font-semibold text-resolveAccent uppercase mb-2">Video Track</h4>
        <div className="flex flex-wrap gap-2">
          {availableVideoTracks.map(trackIndex => (
            <button
              key={trackIndex}
              onClick={() => setActiveVideoTrack(trackIndex)}
              className={`px-3 py-1.5 rounded text-xs font-medium transition ${
                activeVideoTrack === trackIndex
                  ? 'bg-amber-500 text-white'
                  : 'bg-resolvePanelLight text-resolveText hover:bg-resolveBorder'
              }`}
            >
              V{trackIndex}
            </button>
          ))}
        </div>
      </div>

      {/* Audio Track Selector */}
      <div className="bg-resolvePanel rounded p-3">
        <h4 className="text-xs font-semibold text-resolveAccent uppercase mb-2">Audio Track</h4>
        <div className="flex flex-wrap gap-2">
          {availableAudioTracks.map(trackIndex => (
            <button
              key={trackIndex}
              onClick={() => setActiveAudioTrack(trackIndex)}
              className={`px-3 py-1.5 rounded text-xs font-medium transition ${
                activeAudioTrack === trackIndex
                  ? 'bg-amber-500 text-white'
                  : 'bg-resolvePanelLight text-resolveText hover:bg-resolveBorder'
              }`}
            >
              A{trackIndex}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
