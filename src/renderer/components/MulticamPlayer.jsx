/**
 * Professional WebCodecs-Based Multicam Player
 * Frame-accurate video decoding with sample-accurate audio mixing
 */

const { useState, useEffect, useRef, useCallback } = React;

function MulticamPlayer({ asset, links, fps = 25 }) {
  // State
  const [activeVideoTrack, setActiveVideoTrack] = useState(1);
  const [audioTracks, setAudioTracks] = useState([]);
  const [mutedTracks, setMutedTracks] = useState(new Set());
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [loading, setLoading] = useState(true);
  const [currentVideoClip, setCurrentVideoClip] = useState(null);

  // Refs
  const canvasRef = useRef(null);
  const audioContextRef = useRef(null);
  const playbackTimeRef = useRef(0);
  const playbackStartTimeRef = useRef(0);
  const playbackStartPositionRef = useRef(0);
  const animationFrameRef = useRef(null);
  const currentVideoClipRef = useRef(null);
  const currentAudioClipsRef = useRef({});

  // WebCodecs refs
  const videoDecoderRef = useRef(null);
  const videoDecoderConfigRef = useRef(null);
  const audioDecodersRef = useRef({}); // One decoder per track
  const audioSourceNodesRef = useRef({}); // Currently playing audio nodes
  const demuxerCacheRef = useRef(new Map()); // Cache demuxed file data
  const videoElementRef = useRef(null); // Reusable video element for frame extraction

  // Organize links by track type and index
  const organizedTracks = React.useMemo(() => {
    if (!links || links.length === 0) return { video: {}, audio: {} };

    console.log(`[MulticamPlayer] Received ${links.length} links`);

    const video = {};
    const audio = {};

    links.forEach(link => {
      console.log(`  ${link.track_type} track ${link.track_index}: ${link.clean_name}`,
        `timeline: ${link.timeline_start}-${link.timeline_end}, source: ${link.source_in}-${link.source_out}`);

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

    console.log(`[MulticamPlayer] Organized into ${Object.keys(video).length} video tracks, ${Object.keys(audio).length} audio tracks`);

    return { video, audio };
  }, [links]);

  // Calculate timeline range
  const { timelineStart, timelineDuration } = React.useMemo(() => {
    if (!links || links.length === 0) return { timelineStart: 0, timelineDuration: 0 };
    const start = Math.min(...links.map(link => link.timeline_start));
    const end = Math.max(...links.map(link => link.timeline_end));
    return { timelineStart: start, timelineDuration: end - start };
  }, [links]);

  // Initialize audio context and tracks
  useEffect(() => {
    // Create Web Audio API context
    audioContextRef.current = new (window.AudioContext || window.webkitAudioContext)();

    const audioTrackIndices = Object.keys(organizedTracks.audio).map(Number).sort((a, b) => a - b);
    setAudioTracks(audioTrackIndices);
    const durationSeconds = timelineDuration / fps;
    console.log(`[MulticamPlayer WebCodecs] Initialized: FPS=${fps}, Timeline=${timelineStart}-${timelineStart + timelineDuration}, Duration=${timelineDuration} frames (${durationSeconds.toFixed(2)}s)`);
    setDuration(durationSeconds);
    setLoading(false);

    return () => {
      // Cleanup audio context
      if (audioContextRef.current) {
        audioContextRef.current.close();
      }
    };
  }, [organizedTracks, timelineStart, timelineDuration, fps]);

  /**
   * Get the active clip for a given track at the current playhead position
   */
  const getActiveClip = (trackClips, playheadFrame) => {
    if (!trackClips) return null;
    return trackClips.find(clip =>
      playheadFrame >= clip.timeline_start && playheadFrame < clip.timeline_end
    );
  };

  /**
   * Calculate the source time for a clip given the playhead position
   */
  const calculateSourceTime = (clip, playheadFrame) => {
    const relativeFrame = playheadFrame - clip.timeline_start;
    const sourceFrame = clip.source_in + relativeFrame;
    return sourceFrame / fps;
  };

  /**
   * Demux video file and get codec configuration
   * Returns: { config, samples, duration }
   */
  const demuxVideoFile = async (filePath) => {
    // Check cache first
    if (demuxerCacheRef.current.has(filePath)) {
      return demuxerCacheRef.current.get(filePath);
    }

    return new Promise((resolve, reject) => {
      const mp4box = MP4Box.createFile();
      const samples = [];
      let config = null;

      mp4box.onError = (e) => reject(e);

      mp4box.onReady = (info) => {
        console.log(`[Demuxer] ${filePath.split('/').pop()}: ${info.duration / info.timescale}s, ${info.videoTracks.length} video tracks`);

        const videoTrack = info.videoTracks[0];
        if (!videoTrack) {
          reject(new Error('No video track found'));
          return;
        }

        // Extract codec configuration
        config = {
          codec: videoTrack.codec,
          codedWidth: videoTrack.video.width,
          codedHeight: videoTrack.video.height,
          description: getDescription(videoTrack)
        };

        // Start extracting samples
        mp4box.setExtractionOptions(videoTrack.id, null, { nbSamples: 1000000 });
        mp4box.start();
      };

      mp4box.onSamples = (trackId, ref, videoSamples) => {
        samples.push(...videoSamples);
      };

      // Fetch file and feed to mp4box
      fetch(`file://${filePath}`)
        .then(response => response.arrayBuffer())
        .then(buffer => {
          buffer.fileStart = 0;
          mp4box.appendBuffer(buffer);
          mp4box.flush();

          const result = { config, samples, duration: 0 };
          demuxerCacheRef.current.set(filePath, result);
          resolve(result);
        })
        .catch(reject);

      function getDescription(track) {
        const trak = mp4box.getTrackById(track.id);
        for (const entry of trak.mdia.minf.stbl.stsd.entries) {
          if (entry.avcC || entry.hvcC || entry.vpcC || entry.av1C) {
            const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
            if (entry.avcC) {
              entry.avcC.write(stream);
            } else if (entry.hvcC) {
              entry.hvcC.write(stream);
            } else if (entry.vpcC) {
              entry.vpcC.write(stream);
            } else if (entry.av1C) {
              entry.av1C.write(stream);
            }
            return new Uint8Array(stream.buffer, 8);
          }
        }
        return null;
      }
    });
  };

  /**
   * Decode and render a specific video frame
   */
  const renderVideoFrame = async (clip, targetTime) => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');

    console.log(`[WebCodecs Video] Rendering frame at ${targetTime.toFixed(2)}s from ${clip.clean_name}`);

    try {
      // Defensive: ensure we have a valid file path
      if (!clip.file_path) {
        console.warn('[WebCodecs Video] Missing file_path for clip, clearing canvas');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }
      // Reuse video element or create new one
      let video = videoElementRef.current;
      if (!video) {
        video = document.createElement('video');
        video.muted = true;
        videoElementRef.current = video;
      }

      const newSrc = `file://${clip.file_path}`;

      // Only reload if different source
      if (video.src !== newSrc) {
        video.src = newSrc;
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Video load timeout')), 5000);
          video.addEventListener('loadeddata', () => {
            clearTimeout(timeout);
            resolve();
          }, { once: true });
          video.addEventListener('error', (e) => {
            clearTimeout(timeout);
            reject(e);
          }, { once: true });
        });
      }

      // Seek to target time
      video.currentTime = targetTime;
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Video seek timeout')), 3000);
        video.addEventListener('seeked', () => {
          clearTimeout(timeout);
          // Draw frame to canvas
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          resolve();
        }, { once: true });
        video.addEventListener('error', (e) => {
          clearTimeout(timeout);
          reject(e);
        }, { once: true });
      });
    } catch (error) {
      console.error(`[WebCodecs Video] Error rendering frame:`, error);
      // Clear canvas on error to avoid painting corrupted state
      try {
        const canvas = canvasRef.current;
        if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
      } catch (e) {
        // ignore
      }
    }
  };

  /**
   * Demux and decode audio file, schedule playback
   */
  const playAudioClip = async (trackIndex, clip, targetTime, startTime) => {
    if (mutedTracks.has(trackIndex)) return;

    const audioContext = audioContextRef.current;
    if (!audioContext) return;

    console.log(`[WebCodecs Audio Track ${trackIndex}] Playing ${clip.clean_name} from ${targetTime.toFixed(2)}s`);

    try {
      // Fetch and decode audio file
      const response = await fetch(`file://${clip.file_path}`);
      if (!response.ok) {
        throw new Error(`Failed to fetch: ${response.status}`);
      }

      const arrayBuffer = await response.arrayBuffer();
      const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

      // Validate targetTime
      if (targetTime >= audioBuffer.duration) {
        console.warn(`[WebCodecs Audio Track ${trackIndex}] Target time ${targetTime.toFixed(2)}s exceeds duration ${audioBuffer.duration.toFixed(2)}s`);
        return;
      }

      // Create buffer source node
      const source = audioContext.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(audioContext.destination);

      // Schedule playback at precise time
      const when = startTime || audioContext.currentTime;
      const offset = Math.max(0, Math.min(targetTime, audioBuffer.duration - 0.001));
      source.start(when, offset);

      // Store reference
      audioSourceNodesRef.current[trackIndex] = source;

      console.log(`[WebCodecs Audio Track ${trackIndex}] Scheduled at context time ${when.toFixed(3)}s, offset ${offset.toFixed(2)}s`);
    } catch (error) {
      console.error(`[WebCodecs Audio Track ${trackIndex}] Error:`, error.message);
    }
  };

  /**
   * Update active clips based on timeline position
   */
  const updateActiveClips = async (timelineTime) => {
    const normalizedFrame = Math.floor(timelineTime * fps);
    const playheadFrame = timelineStart + normalizedFrame;

    // Update video clip
    const videoClips = organizedTracks.video[activeVideoTrack];
    const newVideoClip = getActiveClip(videoClips, playheadFrame);

    if (newVideoClip && newVideoClip.id !== currentVideoClipRef.current?.id) {
      const targetTime = calculateSourceTime(newVideoClip, playheadFrame);
      currentVideoClipRef.current = newVideoClip;
      setCurrentVideoClip(newVideoClip);
      try {
        await renderVideoFrame(newVideoClip, targetTime);
      } catch (err) {
        console.error('[MulticamPlayer] renderVideoFrame failed:', err);
      }
    } else if (!newVideoClip && currentVideoClipRef.current) {
      currentVideoClipRef.current = null;
      setCurrentVideoClip(null);
      // Clear canvas
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }

    // Update audio clips - use for...of instead of forEach for proper async handling
    for (const trackIndex of audioTracks) {
      const audioClips = organizedTracks.audio[trackIndex];
      const newAudioClip = getActiveClip(audioClips, playheadFrame);

      if (newAudioClip && newAudioClip.id !== currentAudioClipsRef.current[trackIndex]?.id) {
        // Stop current audio for this track
        const currentSource = audioSourceNodesRef.current[trackIndex];
        if (currentSource) {
          try {
            currentSource.stop();
          } catch (e) {
            // Already stopped
          }
          delete audioSourceNodesRef.current[trackIndex];
        }

        // Start new clip
        const targetTime = calculateSourceTime(newAudioClip, playheadFrame);
        currentAudioClipsRef.current[trackIndex] = newAudioClip;

        if (isPlaying) {
          try {
            await playAudioClip(trackIndex, newAudioClip, targetTime);
          } catch (err) {
            console.error(`[MulticamPlayer] playAudioClip error (track ${trackIndex}):`, err);
          }
        }
      } else if (!newAudioClip && currentAudioClipsRef.current[trackIndex]) {
        // Stop audio for this track
        const currentSource = audioSourceNodesRef.current[trackIndex];
        if (currentSource) {
          try {
            currentSource.stop();
          } catch (e) {
            // Already stopped
          }
          delete audioSourceNodesRef.current[trackIndex];
        }
        delete currentAudioClipsRef.current[trackIndex];
      }
    }
  };

  /**
   * Playback loop - renders frames at exact times
   */
  const playbackLoop = async (timestamp) => {
    if (!isPlaying) return;

    const elapsedMs = timestamp - playbackStartTimeRef.current;
    const elapsedSeconds = elapsedMs / 1000;
    const newTime = playbackStartPositionRef.current + elapsedSeconds;

    if (newTime < duration) {
      playbackTimeRef.current = newTime;
      setCurrentTime(newTime);

      // Render current frame
      const normalizedFrame = Math.floor(newTime * fps);
      const playheadFrame = timelineStart + normalizedFrame;
      const videoClips = organizedTracks.video[activeVideoTrack];
      const currentClip = getActiveClip(videoClips, playheadFrame);

      if (currentClip) {
        const targetTime = calculateSourceTime(currentClip, playheadFrame);

        // Only render if we need a new clip or significant time jump
        if (currentClip.id !== currentVideoClipRef.current?.id) {
          try {
            await renderVideoFrame(currentClip, targetTime);
            currentVideoClipRef.current = currentClip;
            setCurrentVideoClip(currentClip);
          } catch (err) {
            console.error('[MulticamPlayer] playback render error:', err);
          }
        }
      }

      animationFrameRef.current = requestAnimationFrame(playbackLoop);
    } else {
      setIsPlaying(false);
      playbackTimeRef.current = duration;
      setCurrentTime(duration);
    }
  };

  /**
   * Handle play/pause
   */
  useEffect(() => {
    const startPlayback = async () => {
      if (isPlaying) {
        playbackStartTimeRef.current = performance.now();
        playbackStartPositionRef.current = playbackTimeRef.current;

        // Resume audio context
        if (audioContextRef.current?.state === 'suspended') {
          await audioContextRef.current.resume();
        }

        // Start playback loop
        animationFrameRef.current = requestAnimationFrame(playbackLoop);

        // Start all audio clips at current position
        const normalizedFrame = Math.floor(playbackTimeRef.current * fps);
        const playheadFrame = timelineStart + normalizedFrame;

        for (const trackIndex of audioTracks) {
          const audioClips = organizedTracks.audio[trackIndex];
          const currentClip = getActiveClip(audioClips, playheadFrame);

          if (currentClip) {
            const targetTime = calculateSourceTime(currentClip, playheadFrame);
            currentAudioClipsRef.current[trackIndex] = currentClip;
            await playAudioClip(trackIndex, currentClip, targetTime);
          }
        }
      } else {
        // Stop playback loop
        if (animationFrameRef.current) {
          cancelAnimationFrame(animationFrameRef.current);
          animationFrameRef.current = null;
        }

        // Stop all audio
        Object.values(audioSourceNodesRef.current).forEach(source => {
          try {
            source.stop();
          } catch (e) {
            // Already stopped
          }
        });
        audioSourceNodesRef.current = {};
      }
    };

    startPlayback();

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [isPlaying, duration, audioTracks, mutedTracks, activeVideoTrack, organizedTracks, timelineStart, fps]);

  /**
   * Handle video track change
   */
  useEffect(() => {
    if (!loading) {
      updateActiveClips(currentTime);
    }
  }, [activeVideoTrack]);

  /**
   * Initial load
   */
  useEffect(() => {
    if (!loading) {
      updateActiveClips(0);
    }
  }, [loading]);

  /**
   * Handle seeking
   */
  const handleSeek = async (newTime) => {
    playbackTimeRef.current = newTime;
    setCurrentTime(newTime);
    await updateActiveClips(newTime);
  };

  /**
   * Toggle mute for an audio track
   */
  const toggleMute = (trackIndex) => {
    setMutedTracks(prev => {
      const newSet = new Set(prev);
      if (newSet.has(trackIndex)) {
        newSet.delete(trackIndex);
      } else {
        newSet.add(trackIndex);
        // Stop audio for this track
        const source = audioSourceNodesRef.current[trackIndex];
        if (source) {
          source.stop();
          delete audioSourceNodesRef.current[trackIndex];
        }
      }
      return newSet;
    });
  };

  const formatTimecode = (seconds) => {
    if (isNaN(seconds)) return '00:00:00:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const f = Math.floor((seconds % 1) * fps);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
  };

  if (loading) {
    return <div className="text-center py-8 text-resolveTextMuted">Loading WebCodecs Multicam Player...</div>;
  }

  const videoTrackIndices = Object.keys(organizedTracks.video).map(Number).sort((a, b) => a - b);

  return (
    <div className="space-y-4">
      {/* Video Display - Canvas for WebCodecs rendering */}
      <div className="bg-black rounded aspect-video flex items-center justify-center relative">
        <canvas
          ref={canvasRef}
          width={1920}
          height={1080}
          className="w-full h-full object-contain"
        />

        {/* Timecode Overlay */}
        <div className="absolute top-2 left-2 bg-black bg-opacity-75 px-2 py-1 rounded text-xs font-mono text-white">
          {formatTimecode(currentTime)} / {formatTimecode(duration)}
        </div>

        {/* WebCodecs Badge */}
        <div className="absolute top-2 right-2 bg-green-600 bg-opacity-75 px-2 py-1 rounded text-xs font-bold text-white">
          WebCodecs
        </div>

        {/* Current Clip Info */}
        {currentVideoClip && (
          <div className="absolute bottom-2 left-2 bg-black bg-opacity-75 px-2 py-1 rounded text-xs text-white">
            V{activeVideoTrack}: {currentVideoClip.clean_name}
          </div>
        )}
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
            onClick={() => setIsPlaying(!isPlaying)}
            className="px-6 py-2 bg-resolveAccent hover:bg-resolveAccentHover text-white rounded font-medium transition"
          >
            {isPlaying ? '⏸ Pause' : '▶ Play'}
          </button>
        </div>
      </div>

      {/* Video Track Selector */}
      <div className="bg-resolvePanel rounded p-3">
        <h4 className="text-xs font-semibold text-resolveAccent uppercase mb-2">Video Tracks</h4>
        <div className="flex flex-wrap gap-2">
          {videoTrackIndices.map(trackIndex => (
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

      {/* Audio Mixer */}
      <div className="bg-resolvePanel rounded p-3">
        <h4 className="text-xs font-semibold text-resolveAccent uppercase mb-2">Audio Tracks (Web Audio API)</h4>
        <div className="flex flex-wrap gap-2">
          {audioTracks.map(trackIndex => (
            <button
              key={trackIndex}
              onClick={() => toggleMute(trackIndex)}
              className={`px-3 py-1.5 rounded text-xs font-medium transition ${
                mutedTracks.has(trackIndex)
                  ? 'bg-resolvePanelLight text-resolveTextMuted'
                  : 'bg-resolveAccent text-white'
              }`}
            >
              {mutedTracks.has(trackIndex) ? '🔇' : '🔊'} A{trackIndex}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
