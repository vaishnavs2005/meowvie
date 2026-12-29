import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  Volume1,
  VolumeX,
  Maximize,
  Minimize,
  Upload,
  Film,
  Lock,
  Crown,
  AlertTriangle,
  Headphones,
  Subtitles,
  Cpu,
  Loader2,
  Sparkles,
  MessageSquare,
  MessageSquareOff,
} from 'lucide-react';
import FloatingReactions from './FloatingReactions';
import FullscreenChatOverlay from './FullscreenChatOverlay';
import MovieRatingPopup from './MovieRatingPopup';
import ProjectorStartupOverlay from './ProjectorStartupOverlay';
import VlcSubtitleOverlay, { DEFAULT_SUBTITLE_STYLE } from './VlcSubtitleOverlay';
import { VlcAudioMenu, VlcSubtitleMenu } from './VlcTrackMenu';
import { generateSampleMovieBlob } from '../services/sampleVideoGenerator';
import { demuxMkvHeader, extractMkvSubtitleTrack } from '../vlc/vlcMkvDemuxer';
import { parseVlcSubtitles } from '../vlc/vlcSubtitleParser';
import { vlcWasmCore } from '../vlc/vlcWasmCore';
import { VlcAudioEngine, unlockFilmAudioContext } from '../vlc/vlcAudioEngine';
import { VlcMseVideoEngine } from '../vlc/vlcMseVideoEngine';
import { videoStreamBridge } from '../services/videoStreamBridge';

const SUBTITLE_FILE_REGEX = /\.(srt|vtt|ass|ssa|sub|sbv)$/i;
const MAX_AUTO_REMUX_BYTES = 750 * 1024 * 1024; // 750 MB safety bound for full-file WASM remux
const RATING_WINDOW_SEC = 420; // Last 7 minutes of the movie

function formatTime(seconds) {
  if (!isFinite(seconds) || seconds === null || seconds < 0) return '00:00';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export default function VideoPlayer({
  onPlaybackAction, // (type: 'play' | 'pause' | 'seek', time: number)
  onMetadataLoaded, // (fileInfo: { fileName, duration, fileSize })
  onTimeUpdate,     // (currentTime: number)
  remoteAction,     // { type, time, timestamp }
  reactions = [],
  onShowToast,
  videoRefExternal,
  messages = [],
  currentUser,
  isHost,
  controlMode = 'co-op',
  onToggleControlMode,
  onRegisterChangeVideoTrigger,
  onRegisterDriftHandler,
  onSendMessage,
  onSendReaction,
  onSeekToTime,
  onManualResync,
  isResyncing = false,
  partnerPresent = false,
  roomId = null,
  roomMovieName = '',
  onRatingReset,
  onRatingPrompt,
  onRatingDismiss,
  onRatingSubmitted,
  toasts = [],
  onDismissToast,
  onFullscreenChange,
  activeSpeakers,
  users = [],
}) {
  const localVideoRef = useRef(null);
  const videoRef = videoRefExternal || localVideoRef;
  const containerRef = useRef(null);
  const seekerRef = useRef(null);
  const fileInputRef = useRef(null);
  const subtitleInputRef = useRef(null);
  const sampleDurationRef = useRef(null);
  const currentFileNameRef = useRef('Local Video');
  const activeObjectUrlRef = useRef(null);

  // VLC WASM Audio Engine & MSE Streaming Video Engine singletons
  const vlcAudioEngineRef = useRef(null);
  if (!vlcAudioEngineRef.current) {
    vlcAudioEngineRef.current = new VlcAudioEngine();
  }
  const vlcMseEngineRef = useRef(null);
  if (!vlcMseEngineRef.current) {
    vlcMseEngineRef.current = new VlcMseVideoEngine();
  }
  const mediaInfoPromiseRef = useRef(null);
  const activeFileRef = useRef(null);
  const [isMseMode, setIsMseMode] = useState(false);
  const [isPartnerVideoStream, setIsPartnerVideoStream] = useState(false);
  const [isRequestingPartnerStream, setIsRequestingPartnerStream] = useState(false);
  const [unsupportedVideoCodec, setUnsupportedVideoCodec] = useState(false);
  const [showNoVisualBanner, setShowNoVisualBanner] = useState(false);
  const videoCheckTimerRef = useRef(null);
  const partnerVideoStreamRef = useRef(null);

  const [currentFileObj, setCurrentFileObj] = useState(null);
  const [videoSrc, setVideoSrc] = useState(null);
  const [videoName, setVideoName] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isGeneratingDemo, setIsGeneratingDemo] = useState(false);
  const [videoError, setVideoError] = useState(null);
  const [showRatingPopup, setShowRatingPopup] = useState(false);
  const ratingSessionRef = useRef(0);
  const ratingHandledSessionRef = useRef(-1);

  // VLC Media Metadata & Audio Engine State
  const [mediaInfo, setMediaInfo] = useState(null);
  const [selectedAudioTrackIndex, setSelectedAudioTrackIndex] = useState(0);
  const [audioEngineMode, setAudioEngineMode] = useState('native'); // 'native' | 'vlc-wasm'
  const audioEngineModeRef = useRef('native');
  const [audioGain, setAudioGain] = useState(1.0); // 0.5 -> 2.0 VLC preamp boost
  const [isAudioDecoding, setIsAudioDecoding] = useState(false);
  const isMutedRef = useRef(false);
  const mediaInfoRef = useRef(null);
  const audioFallbackBlockedRef = useRef(false);
  const pendingAutoplayUnmuteRef = useRef(false);
  const lastRemoteActionIdRef = useRef(null);

  const setAudioModeSync = useCallback((mode) => {
    audioEngineModeRef.current = mode;
    setAudioEngineMode(mode);
  }, []);

  useEffect(() => {
    audioEngineModeRef.current = audioEngineMode;
  }, [audioEngineMode]);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    mediaInfoRef.current = mediaInfo;
  }, [mediaInfo]);

  // VLC Remux State (when container/video isn't natively accepted by <video>)
  const [remuxState, setRemuxState] = useState({ active: false, progress: 0, message: '' });
  const hasAttemptedRemuxRef = useRef(false);

  // VLC Subtitle (SPU) State (MKV Embedded + Local Imports)
  const embeddedSubCacheRef = useRef(new Map());
  const [importedSubtitles, setImportedSubtitles] = useState([]);
  const [activeSubtitleId, setActiveSubtitleId] = useState('off'); // 'off' | 'emb:idx' | 'loc:id'
  const [activeSubtitleCues, setActiveSubtitleCues] = useState([]);
  const [subtitleDelayMs, setSubtitleDelayMs] = useState(0);
  const [subtitleStyle, setSubtitleStyle] = useState(() => {
    try {
      const saved = localStorage.getItem('meowvie-subtitle-style');
      if (saved) return { ...DEFAULT_SUBTITLE_STYLE, ...JSON.parse(saved) };
    } catch (_) { }
    return DEFAULT_SUBTITLE_STYLE;
  });
  const [subLoadProgress, setSubLoadProgress] = useState({ key: null, progress: 0 });

  useEffect(() => {
    try {
      localStorage.setItem('meowvie-subtitle-style', JSON.stringify(subtitleStyle));
    } catch (_) { }
  }, [subtitleStyle]);

  // Fullscreen floating chat icon visibility toggle
  const [showFullscreenChatIcon, setShowFullscreenChatIcon] = useState(() => {
    try {
      const saved = localStorage.getItem('meowvie-fs-chat-icon');
      return saved === null ? true : saved === 'true';
    } catch (_) {
      return true;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('meowvie-fs-chat-icon', String(showFullscreenChatIcon));
    } catch (_) { }
  }, [showFullscreenChatIcon]);

  // Active Track/Subtitle Popover Menu ('audio' | 'subtitle' | null)
  const [activeMenu, setActiveMenu] = useState(null);

  // Cinema Projector Startup Animation state (triggers when movie loads)
  const [showProjectorStartup, setShowProjectorStartup] = useState(false);
  const [projectorAnimKey, setProjectorAnimKey] = useState(0);
  const isProjectorActiveRef = useRef(false);

  const triggerProjectorStartup = useCallback(() => {
    if (isProjectorActiveRef.current) return;
    isProjectorActiveRef.current = true;
    setShowProjectorStartup(true);
    setProjectorAnimKey((k) => k + 1);
  }, []);

  const handleProjectorComplete = useCallback(() => {
    isProjectorActiveRef.current = false;
    setShowProjectorStartup(false);
  }, []);

  // OSD states
  const [showVolumePopup, setShowVolumePopup] = useState(false);
  const [volumePopupLevel, setVolumePopupLevel] = useState(1);
  const [volumePopupMuted, setVolumePopupMuted] = useState(false);
  const volumePopupTimerRef = useRef(null);

  const [showSeekPopup, setShowSeekPopup] = useState(false);
  const [seekPopupDirection, setSeekPopupDirection] = useState('forward');
  const [seekAnimKey, setSeekAnimKey] = useState(0);
  const seekPopupTimerRef = useRef(null);

  const [playPausePopup, setPlayPausePopup] = useState(null);
  const [playPauseAnimKey, setPlayPauseAnimKey] = useState(0);
  const playPauseTimerRef = useRef(null);

  // Seeker hover tooltip state
  const [hoverTime, setHoverTime] = useState(null);
  const [hoverPosition, setHoverPosition] = useState(0);

  // Controls hover state
  const [isTopBarHovered, setIsTopBarHovered] = useState(false);
  const [isBottomBarHovered, setIsBottomBarHovered] = useState(false);
  const [isCursorActive, setIsCursorActive] = useState(true);

  const hideTopBarTimerRef = useRef(null);
  const hideBottomBarTimerRef = useRef(null);
  const idleCursorTimerRef = useRef(null);
  const isDirectHoverTopRef = useRef(false);
  const isDirectHoverBottomRef = useRef(false);
  const isApplyingRemote = useRef(false);

  // Connect VLC Audio Engine decoding status + silent fallback recovery + live video clock + cleanup
  useEffect(() => {
    const engine = vlcAudioEngineRef.current;
    const mseEngine = vlcMseEngineRef.current;
    engine.onStateChange = ({ decoding }) => {
      if (typeof decoding === 'boolean') setIsAudioDecoding(decoding);
    };
    engine.onFatalError = (err, { audioIndex }) => {
      console.warn('[VLC Core] Audio WASM decode repeatedly failed:', err);
      const track = mediaInfoRef.current?.audioTracks?.[audioIndex];
      const video = videoRef.current;
      // Only fall back to native if track 0 might be natively decodable (never leave video permanently muted)
      if (audioIndex === 0 && track?.browserNativeAudio !== false && !audioFallbackBlockedRef.current) {
        audioFallbackBlockedRef.current = true;
        engine.configure({ enabled: false });
        setAudioModeSync('native');
        if (video) {
          video.muted = pendingAutoplayUnmuteRef.current ? true : isMutedRef.current;
        }
      }
    };
    engine.setLiveVideoTimeProvider(() => videoRef.current?.currentTime ?? 0);
    return () => {
      if (videoCheckTimerRef.current) clearTimeout(videoCheckTimerRef.current);
      engine.onFatalError = null;
      engine.setLiveVideoTimeProvider(null);
      engine.destroy();
      mseEngine.destroy();
      videoStreamBridge.stopReceiving(true);
      videoStreamBridge.stopSending(true);
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
      }
    };
  }, [setAudioModeSync]);

  // Attach isolated Partner Video Stream Bridge when inside a room
  useEffect(() => {
    if (!roomId) return;
    let active = true;
    import('../services/syncEngine').then(({ syncEngine }) => {
      if (!active || !syncEngine.socket) return;
      videoStreamBridge.attach(syncEngine.socket, roomId, syncEngine.iceServers, {
        getLocalVideoStream: () => {
          const video = videoRef.current;
          if (!video || !video.src || video.readyState < 2 || video.videoWidth === 0) {
            return { reason: 'Partner does not have a playable video loaded right now.' };
          }
          const captureFn = video.captureStream || video.mozCaptureStream;
          if (typeof captureFn !== 'function') {
            return { reason: 'Partner browser does not support video capture streaming.' };
          }
          const captured = captureFn.call(video);
          const videoTracks = captured.getVideoTracks();
          if (videoTracks.length === 0) {
            return { reason: 'Partner video has no active visual track to stream.' };
          }
          const outStream = new MediaStream(videoTracks);
          if (audioEngineModeRef.current === 'vlc-wasm') {
            const audioStream = vlcAudioEngineRef.current.getCaptureAudioStream();
            audioStream?.getAudioTracks().forEach((t) => outStream.addTrack(t));
          } else {
            captured.getAudioTracks().forEach((t) => outStream.addTrack(t));
          }
          return { stream: outStream };
        },
        onRemoteStream: (stream) => {
          const video = videoRef.current;
          if (!video) return;
          partnerVideoStreamRef.current = stream;
          vlcMseEngineRef.current.destroy();
          setIsMseMode(false);
          vlcAudioEngineRef.current.configure({ enabled: false });
          setAudioModeSync('native');
          setRemuxState({ active: false, progress: 0, message: '' });
          setVideoError(null);
          setUnsupportedVideoCodec(false);
          setShowNoVisualBanner(false);
          setIsRequestingPartnerStream(false);
          setIsPartnerVideoStream(true);
          setVideoSrc('partner-stream://live');
          setVideoName((prev) => prev || 'Partner Live Stream');
          // Wait one tick in case <video> just mounted
          setTimeout(() => {
            const v = videoRef.current;
            if (!v || !partnerVideoStreamRef.current) return;
            v.srcObject = partnerVideoStreamRef.current;
            v.muted = isMutedRef.current;
            v.play().then(() => setIsPlaying(true)).catch(() => { });
          }, 0);
          if (onShowToast) onShowToast('📺 Connected to partner’s live video stream!');
        },
        onStreamUnavailable: (reason) => {
          setIsRequestingPartnerStream(false);
          if (onShowToast) onShowToast(`⚠️ ${reason}`);
        },
        onStreamStopped: () => {
          partnerVideoStreamRef.current = null;
          setIsPartnerVideoStream(false);
          setIsRequestingPartnerStream(false);
          if (videoRef.current) {
            videoRef.current.srcObject = null;
          }
        },
      });
    });
    return () => {
      active = false;
    };
  }, [roomId, videoRef, setAudioModeSync, onShowToast]);

  // Keep VLC Audio Engine volume synchronized
  useEffect(() => {
    vlcAudioEngineRef.current.setVolume(volume * audioGain, isMuted);
    if (videoRef.current) {
      if (audioEngineMode === 'vlc-wasm') {
        videoRef.current.muted = true;
      } else {
        videoRef.current.muted = pendingAutoplayUnmuteRef.current ? true : isMuted;
        videoRef.current.volume = Math.min(1, Math.max(0, volume));
      }
    }
  }, [volume, audioGain, isMuted, audioEngineMode, videoRef]);

  // Seamless silent audio recovery on natural user interactions (NEVER restarts healthy live audio!)
  const recoverFilmAudioSilently = useCallback(() => {
    unlockFilmAudioContext();
    const video = videoRef.current;
    if (!video) return;
    const mode = audioEngineModeRef.current;

    if (pendingAutoplayUnmuteRef.current) {
      pendingAutoplayUnmuteRef.current = false;
      video.muted = mode === 'vlc-wasm' ? true : isMutedRef.current;
    }

    if (mode === 'vlc-wasm') {
      const eng = vlcAudioEngineRef.current;
      if (!eng.enabled) return;
      const needsResume = Boolean(eng.ctx && eng.ctx.state !== 'running');
      if (needsResume) {
        eng.ensureResumed().then(() => {
          if (!video.paused && eng.enabled && eng.activeSources.size === 0 && !eng.isPumping && !eng.awaitingSeekDecode) {
            eng.startAt(video.currentTime, video.playbackRate);
          }
        });
      } else if (!video.paused && eng.activeSources.size === 0 && !eng.isPumping && !eng.awaitingSeekDecode) {
        eng.startAt(video.currentTime, video.playbackRate);
      }
    }
  }, [videoRef]);

  useEffect(() => {
    if (!videoSrc) return;
    window.addEventListener('pointerdown', recoverFilmAudioSilently, { passive: true });
    window.addEventListener('keydown', recoverFilmAudioSilently, { passive: true });
    window.addEventListener('touchstart', recoverFilmAudioSilently, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', recoverFilmAudioSilently);
      window.removeEventListener('keydown', recoverFilmAudioSilently);
      window.removeEventListener('touchstart', recoverFilmAudioSilently);
    };
  }, [videoSrc, recoverFilmAudioSilently]);

  // Register smooth drift lock handler (pitch-preserved playbackRate micro-sync + clean snap)
  useEffect(() => {
    if (!onRegisterDriftHandler) return;
    onRegisterDriftHandler((targetTime, currentDiff) => {
      const video = videoRef.current;
      if (!video || video.paused || !video.currentSrc) return;
      const absDiff = Math.abs(currentDiff);

      if (absDiff > 1.15) {
        video.playbackRate = 1.0;
        video.currentTime = targetTime;
        setCurrentTime(targetTime);
        if (audioEngineModeRef.current === 'vlc-wasm') {
          vlcAudioEngineRef.current.startAt(targetTime, 1.0, true);
        }
      } else if (absDiff > 0.16) {
        // Gentle ±4% pitch-preserved speed nudge brings both viewers into lockstep with zero audio stutter
        const targetRate = currentDiff > 0 ? 0.96 : 1.04;
        if (Math.abs(video.playbackRate - targetRate) > 0.005) {
          video.playbackRate = targetRate;
        }
      } else if (Math.abs(video.playbackRate - 1.0) > 0.005) {
        video.playbackRate = 1.0;
      }
    });
    return () => onRegisterDriftHandler(null);
  }, [onRegisterDriftHandler, videoRef]);

  // Silent native audio safety net: detect if Chromium silently dropped unsupported audio (e.g. unknown MKV/MP4 codec)
  useEffect(() => {
    if (!isPlaying || audioEngineMode !== 'native' || !currentFileObj) return;
    const hasAudioTrack = (mediaInfo?.audioTracks?.length || 0) > 0;
    if (!hasAudioTrack || audioFallbackBlockedRef.current) return;

    const timer = setTimeout(() => {
      const video = videoRef.current;
      if (!video || video.paused || video.muted || isMutedRef.current || pendingAutoplayUnmuteRef.current || video.currentTime < 0.35) return;
      if (audioEngineModeRef.current !== 'native' || activeFileRef.current !== currentFileObj) return;
      if (typeof video.webkitAudioDecodedByteCount === 'number' && video.webkitAudioDecodedByteCount === 0) {
        console.log('[VLC Core] Browser decoded 0 audio bytes; engaging VLC WASM Audio Decoder automatically');
        setAudioModeSync('vlc-wasm');
        video.muted = true;
        vlcAudioEngineRef.current.configure({
          file: currentFileObj,
          audioIndex: selectedAudioTrackIndex,
          duration: duration || video.duration || 0,
          enabled: true,
        });
        vlcAudioEngineRef.current.ensureResumed().then(() => {
          if (videoRef.current && !videoRef.current.paused && audioEngineModeRef.current === 'vlc-wasm') {
            vlcAudioEngineRef.current.startAt(videoRef.current.currentTime, videoRef.current.playbackRate);
          }
        });
      }
    }, 1800);

    return () => clearTimeout(timer);
  }, [isPlaying, audioEngineMode, currentFileObj, mediaInfo, selectedAudioTrackIndex, duration, videoRef, setAudioModeSync]);

  // Register external change video trigger
  useEffect(() => {
    if (onRegisterChangeVideoTrigger) {
      onRegisterChangeVideoTrigger(() => {
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
          fileInputRef.current.click();
        }
      });
    }
  }, [onRegisterChangeVideoTrigger]);

  const bumpCursorActivity = useCallback(() => {
    setIsCursorActive(true);
    if (idleCursorTimerRef.current) clearTimeout(idleCursorTimerRef.current);
    idleCursorTimerRef.current = setTimeout(() => {
      setIsCursorActive(false);
      idleCursorTimerRef.current = null;
      if (isFullscreen && !activeMenu) {
        isDirectHoverTopRef.current = false;
        isDirectHoverBottomRef.current = false;
        setIsTopBarHovered(false);
        setIsBottomBarHovered(false);
      }
    }, 2500);
  }, [isFullscreen, activeMenu]);

  // Auto-hide cursor & bars after inactivity whenever entering fullscreen or starting playback
  useEffect(() => {
    if (!videoSrc) return;
    if (isFullscreen || isPlaying) {
      bumpCursorActivity();
    } else {
      setIsCursorActive(true);
      if (idleCursorTimerRef.current) {
        clearTimeout(idleCursorTimerRef.current);
        idleCursorTimerRef.current = null;
      }
    }
  }, [isFullscreen, isPlaying, videoSrc, bumpCursorActivity]);

  const handleContainerMouseMove = (e) => {
    bumpCursorActivity();

    if (!containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const mouseY = e.clientY - rect.top;
    const containerHeight = rect.height;

    const TOP_THRESHOLD = 75;
    const BOTTOM_THRESHOLD = containerHeight - 115;

    if (mouseY <= TOP_THRESHOLD) {
      if (hideTopBarTimerRef.current) {
        clearTimeout(hideTopBarTimerRef.current);
        hideTopBarTimerRef.current = null;
      }
      setIsTopBarHovered(true);
    } else if (!isDirectHoverTopRef.current) {
      if (!hideTopBarTimerRef.current) {
        hideTopBarTimerRef.current = setTimeout(() => {
          setIsTopBarHovered(false);
          hideTopBarTimerRef.current = null;
        }, 250);
      }
    }

    if (mouseY >= BOTTOM_THRESHOLD) {
      if (hideBottomBarTimerRef.current) {
        clearTimeout(hideBottomBarTimerRef.current);
        hideBottomBarTimerRef.current = null;
      }
      setIsBottomBarHovered(true);
    } else if (!isDirectHoverBottomRef.current && !activeMenu) {
      if (!hideBottomBarTimerRef.current) {
        hideBottomBarTimerRef.current = setTimeout(() => {
          setIsBottomBarHovered(false);
          hideBottomBarTimerRef.current = null;
        }, 250);
      }
    }
  };

  const handleContainerMouseLeave = () => {
    if (hideTopBarTimerRef.current) clearTimeout(hideTopBarTimerRef.current);
    if (hideBottomBarTimerRef.current) clearTimeout(hideBottomBarTimerRef.current);
    isDirectHoverTopRef.current = false;
    isDirectHoverBottomRef.current = false;
    setIsTopBarHovered(false);
    if (!activeMenu) {
      setIsBottomBarHovered(false);
    }
    setIsCursorActive(false);
  };

  const handleContainerClick = () => {
    bumpCursorActivity();
    if (activeMenu) setActiveMenu(null);
  };

  useEffect(() => {
    return () => {
      if (hideTopBarTimerRef.current) clearTimeout(hideTopBarTimerRef.current);
      if (hideBottomBarTimerRef.current) clearTimeout(hideBottomBarTimerRef.current);
      if (idleCursorTimerRef.current) clearTimeout(idleCursorTimerRef.current);
    };
  }, []);

  // Load an embedded MKV or container subtitle track on demand
  const handleSelectEmbeddedSubtitle = useCallback(async (trackIdx, fileArg = null, infoArg = null) => {
    const file = fileArg || currentFileObj;
    const info = infoArg || mediaInfo;
    const track = info?.subtitleTracks?.[trackIdx];
    if (!file || !track) return;

    if (track.textBasedSubtitle === false) {
      if (onShowToast) {
        onShowToast('⚠️ Bitmap subtitles (PGS/VobSub) cannot render as text. Import a local .srt or .ass file!');
      }
      return;
    }

    const key = `emb:${trackIdx}`;

    if (embeddedSubCacheRef.current.has(trackIdx)) {
      const cached = embeddedSubCacheRef.current.get(trackIdx);
      setActiveSubtitleId(key);
      setActiveSubtitleCues(cached);
      setActiveMenu(null);
      if (onShowToast) onShowToast(`💬 Subtitles: ${track.name} (${cached.length} lines)`);
      return;
    }

    try {
      setSubLoadProgress({ key, progress: 5 });
      if (onShowToast) onShowToast(`Extracting embedded subtitles: ${track.name}...`);

      let parsed = null;
      if (info?.isMkv) {
        parsed = await extractMkvSubtitleTrack(
          file,
          track,
          info.timecodeScale || 1000000,
          (pct) => setSubLoadProgress({ key, progress: pct })
        );
      }

      // Fallback to VLC FFmpeg WASM extractor for compressed MKV tracks or MP4/MOV/TS streams
      if (!parsed || !parsed.cues || parsed.cues.length === 0) {
        const streamIdx = typeof track.streamIndex === 'number' ? track.streamIndex : trackIdx;
        parsed = await vlcWasmCore.extractSubtitleStream(
          file,
          streamIdx,
          (pct) => setSubLoadProgress({ key, progress: pct })
        );
      }

      if (parsed && parsed.cues && parsed.cues.length > 0) {
        embeddedSubCacheRef.current.set(trackIdx, parsed.cues);
        setMediaInfo((prev) => {
          if (!prev) return prev;
          const nextSubs = prev.subtitleTracks.map((t, i) =>
            i === trackIdx ? { ...t, loadedCueCount: parsed.cues.length } : t
          );
          return { ...prev, subtitleTracks: nextSubs };
        });
        setActiveSubtitleId(key);
        setActiveSubtitleCues(parsed.cues);
        setActiveMenu(null);
        if (onShowToast) onShowToast(`💬 Loaded ${parsed.cues.length} subtitle lines (${track.name})`);
      } else if (onShowToast) {
        onShowToast(`No text cues found in subtitle track "${track.name}"`);
      }
    } catch (err) {
      console.warn('[VLC Subtitles] Failed to load embedded track:', err);
      if (onShowToast) onShowToast('Failed to extract embedded subtitle track. Try importing a local .srt/.ass file.');
    } finally {
      setSubLoadProgress({ key: null, progress: 0 });
    }
  }, [currentFileObj, mediaInfo, onShowToast]);

  // Import local subtitle file (.srt, .vtt, .ass, .ssa, .sub, .sbv)
  const handleImportSubtitleFile = useCallback(async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      const { format, cues } = parseVlcSubtitles(text, file.name);
      if (!cues || cues.length === 0) {
        if (onShowToast) onShowToast(`No valid subtitle cues found in ${file.name}`);
        return;
      }

      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const newSub = { id, name: file.name, format, cues };
      setImportedSubtitles((prev) => [...prev, newSub]);
      setActiveSubtitleId(`loc:${id}`);
      setActiveSubtitleCues(cues);
      setActiveMenu(null);

      if (onShowToast) {
        onShowToast(`💬 Imported ${cues.length} subtitle lines from ${file.name}`);
      }
    } catch (err) {
      console.error('Failed to import subtitle file:', err);
      if (onShowToast) onShowToast(`Could not read subtitle file: ${file.name}`);
    }
  }, [onShowToast]);

  // Switch Audio Track (using VLC WASM Audio Engine whenever needed!)
  const handleSelectAudioTrack = useCallback((index) => {
    const track = mediaInfo?.audioTracks?.[index];
    setSelectedAudioTrackIndex(index);
    setActiveMenu(null);

    const video = videoRef.current;
    const isNativeSupported = index === 0 && (track?.browserNativeAudio !== false);

    // Check if HTMLMediaElement.audioTracks is natively implemented (mainly Safari)
    const hasNativeApiSwitch = Boolean(video && video.audioTracks && video.audioTracks.length > index);
    if (hasNativeApiSwitch) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        video.audioTracks[i].enabled = (i === index);
      }
    }

    const useWasm = Boolean(currentFileObj) && (!isNativeSupported || (index > 0 && !hasNativeApiSwitch));

    if (useWasm) {
      audioFallbackBlockedRef.current = false;
      setAudioModeSync('vlc-wasm');
      if (video) video.muted = true;
      vlcAudioEngineRef.current.configure({
        file: currentFileObj,
        audioIndex: index,
        duration: duration || video?.duration || mediaInfo?.duration || 0,
        enabled: true,
      });
      if (video && !video.paused) {
        vlcAudioEngineRef.current.startAt(video.currentTime, video.playbackRate, true);
      } else {
        vlcAudioEngineRef.current.fetchChunk(video?.currentTime || 0).catch(() => { });
      }
    } else {
      setAudioModeSync('native');
      vlcAudioEngineRef.current.configure({ enabled: false });
      if (video) video.muted = pendingAutoplayUnmuteRef.current ? true : isMutedRef.current;
    }

    if (track && onShowToast) {
      onShowToast(
        `🔊 Audio: ${track.name} (${track.codecName} • ${track.channelString})${useWasm ? ' via VLC WASM' : ''}`
      );
    }
  }, [mediaInfo, currentFileObj, duration, videoRef, onShowToast, setAudioModeSync]);

  const handleToggleAudioEngineMode = useCallback(() => {
    if (!currentFileObj) return;
    const video = videoRef.current;
    const nextMode = audioEngineModeRef.current === 'vlc-wasm' ? 'native' : 'vlc-wasm';
    setAudioModeSync(nextMode);

    if (nextMode === 'vlc-wasm') {
      audioFallbackBlockedRef.current = false;
      if (video) video.muted = true;
      vlcAudioEngineRef.current.configure({
        file: currentFileObj,
        audioIndex: selectedAudioTrackIndex,
        duration: duration || video?.duration || mediaInfo?.duration || 0,
        enabled: true,
      });
      if (video && !video.paused) {
        vlcAudioEngineRef.current.startAt(video.currentTime, video.playbackRate, true);
      } else {
        vlcAudioEngineRef.current.fetchChunk(video?.currentTime || 0).catch(() => { });
      }
      if (onShowToast) onShowToast('🎧 Switched to VLC WASM Universal Audio Decoder');
    } else {
      vlcAudioEngineRef.current.configure({ enabled: false });
      if (video) video.muted = pendingAutoplayUnmuteRef.current ? true : isMutedRef.current;
      if (onShowToast) onShowToast('Switched to Browser Direct Audio Pass-Through');
    }
  }, [currentFileObj, selectedAudioTrackIndex, duration, mediaInfo, videoRef, onShowToast, setAudioModeSync]);

  // Streaming MSE Remux for multi-GB MKV files rejected natively (e.g. H.264/HEVC + E-AC-3/DTS/TrueHD)
  const startVlcMseStreaming = useCallback(async (file, info) => {
    const videoEl = videoRef.current;
    if (!file || !videoEl || !info?.isMkv || !VlcMseVideoEngine.isSupported()) {
      return false;
    }

    // Check if video track has browser-decodable codec
    if (info.videoTrack && info.videoTrack.browserNative === false && file.size > 250 * 1024 * 1024) {
      return false;
    }

    setVideoError(null);
    setIsMseMode(true);

    // Revoke previous raw file blob URL since MSE will manage its own MediaSource URL
    if (activeObjectUrlRef.current) {
      URL.revokeObjectURL(activeObjectUrlRef.current);
      activeObjectUrlRef.current = null;
    }

    // Ensure VLC WASM audio engine is enabled for the active audio track
    const audioIdx = selectedAudioTrackIndex || 0;
    if ((info.audioTracks?.length || 0) > 0) {
      setAudioModeSync('vlc-wasm');
      videoEl.muted = true;
      vlcAudioEngineRef.current.configure({
        file,
        audioIndex: audioIdx,
        duration: info.duration || 0,
        enabled: true,
      });
      vlcAudioEngineRef.current.fetchChunk(0).catch(() => { });
    }

    if (onShowToast) {
      onShowToast('🎬 Engaging VLC Streaming MKV Engine (hardware video + WASM audio)...');
    }

    return new Promise((resolve) => {
      vlcMseEngineRef.current.attach(videoEl, file, info, {
        onStatus: (msg) => {
          console.log('[VLC MSE]', msg);
        },
        onSourceUrlCreated: (mseUrl) => {
          setVideoSrc(mseUrl);
        },
        onReady: ({ duration: mseDur }) => {
          if (mseDur > 0) setDuration(mseDur);
          setVideoError(null);
          if (onShowToast) {
            onShowToast('✅ VLC MKV Streaming ready — press Play!');
          }
          resolve(true);
        },
        onError: (err) => {
          console.warn('[VLC MSE] Streaming setup fallback:', err);
          setIsMseMode(false);
          vlcAudioEngineRef.current.configure({ enabled: false });
          setAudioModeSync('native');
          resolve(err?.code === 'UNSUPPORTED_VIDEO_CODEC' ? 'UNSUPPORTED_VIDEO_CODEC' : false);
        },
      });
    });
  }, [videoRef, selectedAudioTrackIndex, onShowToast, setAudioModeSync]);

  // Run VLC Remux fallback if MSE is unavailable or container is non-MKV (.avi/.ts/.flv)
  const runVlcRemux = useCallback(async (file, knownInfo = null, forceTranscode = false) => {
    if (!file || remuxState.active) return;

    let info = knownInfo;
    if (!info && mediaInfoPromiseRef.current) {
      try { info = await mediaInfoPromiseRef.current; } catch (_) { }
    }

    // Try zero-copy segmented MSE streaming FIRST for MKV files of ANY size!
    if (!forceTranscode && info?.isMkv && VlcMseVideoEngine.isSupported()) {
      const mseResult = await startVlcMseStreaming(file, info);
      if (mseResult === true) return;
      if (mseResult === 'UNSUPPORTED_VIDEO_CODEC') {
        const codecLabel = info?.videoTrack?.codecName || 'this video codec';
        setUnsupportedVideoCodec(true);
        setShowNoVisualBanner(false);
        vlcAudioEngineRef.current.configure({ enabled: false });
        setAudioModeSync('native');
        setRemuxState({ active: false, progress: 0, message: '' });
        setVideoError(
          `Your browser cannot decode ${codecLabel} video locally (common on Microsoft Edge without the HEVC extension). Click "Stream Video from Partner" to watch right now, or open this same file in Google Chrome.`
        );
        return;
      }
    }

    // Probe stream codecs via VLC WASM BEFORE deciding whether stream-copy remux is possible!
    if (!info) {
      try {
        setVideoError(null);
        setRemuxState({ active: true, progress: 5, message: 'Inspecting media tracks with VLC Core...' });
        info = await vlcWasmCore.probeMediaFile(file);
        setMediaInfo(info);
      } catch (probeErr) {
        console.warn('[VLC Core] Probe failed:', probeErr);
        setRemuxState({ active: false, progress: 0, message: '' });
      }
    }

    const canCopyVideo = !forceTranscode && (
      !info?.videoTrack ||
      info.videoTrack.browserNative === true ||
      info.videoTrack.browserNative === 'maybe'
    );

    // Avoid trapping users in hours-long single-threaded WASM libx264 transcoding for unsupported codecs!
    if (!canCopyVideo && !forceTranscode) {
      const codecLabel = info?.videoTrack?.codecName || 'this video codec';
      setUnsupportedVideoCodec(true);
      setShowNoVisualBanner(false);
      vlcAudioEngineRef.current.configure({ enabled: false });
      setAudioModeSync('native');
      setRemuxState({ active: false, progress: 0, message: '' });
      setVideoError(
        `Your browser cannot decode ${codecLabel} video locally without converting the entire movie. Click "Stream Video from Partner" for instant visuals + audio, or open this file in Google Chrome.`
      );
      return;
    }

    if (file.size > MAX_AUTO_REMUX_BYTES && !forceTranscode) {
      setRemuxState({ active: false, progress: 0, message: '' });
      setVideoError(
        `Browser rejected this format directly (${file.name}). Full-file WASM remux is skipped automatically over 750MB to protect memory. You can stream live from your partner or open in Google Chrome.`
      );
      return;
    }

    try {
      setVideoError(null);
      setUnsupportedVideoCodec(false);
      setShowNoVisualBanner(false);
      setIsMseMode(false);
      vlcMseEngineRef.current.destroy();

      setRemuxState({
        active: true,
        progress: 12,
        message: canCopyVideo
          ? 'VLC Core remuxing video container + audio...'
          : 'VLC Core converting video & audio stream for browser playback...',
      });

      const remuxedUrl = await vlcWasmCore.remuxToPlayableMp4(
        file,
        selectedAudioTrackIndex || 0,
        canCopyVideo,
        (pct) => setRemuxState((prev) => ({
          ...prev,
          // Keep progress strictly monotonic so it never drops backward (e.g. 12% -> 0%)
          progress: Math.max(prev.progress, Math.min(99, pct)),
        }))
      );

      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
      }
      activeObjectUrlRef.current = remuxedUrl;
      setVideoSrc(remuxedUrl);
      setAudioModeSync('native');
      vlcAudioEngineRef.current.configure({ enabled: false });
      if (videoRef.current) videoRef.current.muted = pendingAutoplayUnmuteRef.current ? true : isMutedRef.current;
      setRemuxState({ active: false, progress: 100, message: '' });

      if (onShowToast) onShowToast('✅ VLC Core successfully prepared stream for playback!');
    } catch (err) {
      console.error('[VLC Remux] Failed:', err);
      setRemuxState({ active: false, progress: 0, message: '' });
      setVideoError(
        'VLC WASM could not convert this video stream in browser memory. Click "Stream Video from Partner" or open this file in Google Chrome.'
      );
    }
  }, [remuxState.active, selectedAudioTrackIndex, onShowToast, startVlcMseStreaming, setAudioModeSync, videoRef]);

  // Handle Loading Local Video File (MKV, MP4, WebM, AVI, MOV, TS, FLV, etc.)
  const handleFileSelect = useCallback(async (file) => {
    if (!file) return;

    // If user selected/dropped a subtitle file instead of a video
    if (SUBTITLE_FILE_REGEX.test(file.name)) {
      await handleImportSubtitleFile(file);
      return;
    }

    vlcMseEngineRef.current.destroy();
    videoStreamBridge.stopReceiving(true);
    setIsPartnerVideoStream(false);
    setIsRequestingPartnerStream(false);
    setUnsupportedVideoCodec(false);
    setShowNoVisualBanner(false);
    if (videoCheckTimerRef.current) clearTimeout(videoCheckTimerRef.current);
    partnerVideoStreamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setIsMseMode(false);
    activeFileRef.current = file;

    if (activeObjectUrlRef.current) {
      URL.revokeObjectURL(activeObjectUrlRef.current);
      activeObjectUrlRef.current = null;
    }

    // Pre-unlock film AudioContext inside the real file-picker / drop user activation
    unlockFilmAudioContext();
    hasAttemptedRemuxRef.current = false;
    audioFallbackBlockedRef.current = false;
    pendingAutoplayUnmuteRef.current = false;
    setVideoError(null);
    setRemuxState({ active: false, progress: 0, message: '' });
    sampleDurationRef.current = null;
    currentFileNameRef.current = file.name;
    setCurrentFileObj(file);

    // Reset track & subtitle state cleanly for new movie
    setMediaInfo(null);
    setSelectedAudioTrackIndex(0);
    setAudioModeSync('native');
    vlcAudioEngineRef.current.configure({ enabled: false });
    if (videoRef.current) {
      videoRef.current.muted = isMutedRef.current;
      videoRef.current.playbackRate = 1.0;
    }
    embeddedSubCacheRef.current.clear();
    setImportedSubtitles([]);
    setActiveSubtitleId('off');
    setActiveSubtitleCues([]);
    setSubtitleDelayMs(0);
    setActiveMenu(null);

    const objectUrl = URL.createObjectURL(file);
    activeObjectUrlRef.current = objectUrl;
    setVideoSrc(objectUrl);
    setVideoName(file.name);
    setIsPlaying(false);
    setCurrentTime(0);
    ratingSessionRef.current += 1;
    setShowRatingPopup(false);
    if (onRatingReset) onRatingReset();

    // Trigger Cinema Projector Startup Animation
    triggerProjectorStartup();

    setIsTopBarHovered(true);
    setIsBottomBarHovered(true);
    setTimeout(() => {
      if (!isDirectHoverTopRef.current) setIsTopBarHovered(false);
      if (!isDirectHoverBottomRef.current) setIsBottomBarHovered(false);
    }, 3500);

    // Inspect tracks with VLC MKV Demuxer first (stored in promise ref so onError awaits it cleanly)
    const parseTask = (async () => {
      try {
        let parsed = await demuxMkvHeader(file);

        // For non-MKV containers (.mp4, .mov, .avi, .ts, .flv) or if MKV tracks weren't found, probe via VLC WASM
        if (!parsed || (parsed.audioTracks.length === 0 && parsed.subtitleTracks.length === 0)) {
          try {
            parsed = await vlcWasmCore.probeMediaFile(file);
          } catch (probeErr) {
            console.warn('[VLC Core] FFprobe fallback skipped:', probeErr);
          }
        }

        if (activeFileRef.current !== file) return null;

        if (parsed) {
          setMediaInfo(parsed);
          const defaultAudioIdx = Math.max(0, parsed.audioTracks.findIndex((t) => t.isDefault));
          setSelectedAudioTrackIndex(defaultAudioIdx);
          const activeAudio = parsed.audioTracks[defaultAudioIdx];

          const needsWasmAudio = Boolean(
            activeAudio && (!activeAudio.browserNativeAudio || defaultAudioIdx > 0)
          );

          if (needsWasmAudio) {
            setAudioModeSync('vlc-wasm');
            const liveVideo = videoRef.current;
            if (liveVideo) liveVideo.muted = true;
            const resolvedDur = (liveVideo && isFinite(liveVideo.duration) && liveVideo.duration > 0)
              ? liveVideo.duration
              : (parsed.duration || 0);
            vlcAudioEngineRef.current.configure({
              file,
              audioIndex: defaultAudioIdx,
              duration: resolvedDur,
              enabled: true,
            });
            // If playback already started while header was parsing, lock audio in immediately!
            if (liveVideo && !liveVideo.paused) {
              vlcAudioEngineRef.current.startAt(liveVideo.currentTime, liveVideo.playbackRate, true);
            } else {
              // Pre-warm VLC WASM core and chunk 0 during projector startup animation!
              vlcAudioEngineRef.current.fetchChunk(0).catch(() => { });
            }
          }

          // Auto-load default/forced embedded text subtitle on small files only;
          // for multi-GB MKVs, keep startup instant and let the user load any embedded track on demand from Subtitles menu
          const autoSubIdx = parsed.subtitleTracks.findIndex(
            (s) => s.textBasedSubtitle !== false && (s.isDefault || s.isForced)
          );

          if (autoSubIdx >= 0 && parsed.isMkv && file.size <= 200 * 1024 * 1024) {
            handleSelectEmbeddedSubtitle(autoSubIdx, file, parsed).catch(() => { });
          }

          const audioSummary = parsed.audioTracks.length > 0
            ? `${parsed.audioTracks.length} audio (${activeAudio?.codecName || 'Audio'}${needsWasmAudio ? ' via VLC WASM' : ''})`
            : '';
          const subSummary = parsed.subtitleTracks.length > 0
            ? `${parsed.subtitleTracks.length} subtitle(s)`
            : '';
          const details = [audioSummary, subSummary].filter(Boolean).join(' • ');

          if (onShowToast) {
            onShowToast(details ? `Loaded ${file.name} — ${details}` : `Loaded: ${file.name}`);
          }
        } else if (onShowToast) {
          onShowToast(`Loaded: ${file.name}`);
        }
        return parsed;
      } catch (err) {
        console.warn('[VLC Core] Track inspection note:', err);
        if (onShowToast) onShowToast(`Loaded: ${file.name}`);
        return null;
      }
    })();

    mediaInfoPromiseRef.current = parseTask;
    await parseTask;
  }, [onShowToast, triggerProjectorStartup, handleImportSubtitleFile, handleSelectEmbeddedSubtitle, setAudioModeSync, videoRef]);

  // Drag & Drop (Supports dropping BOTH movies AND .srt/.ass/.vtt subtitle files!)
  const handleDrop = (e) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;

    const videoFile = files.find((f) => !SUBTITLE_FILE_REGEX.test(f.name));
    const subFiles = files.filter((f) => SUBTITLE_FILE_REGEX.test(f.name));

    if (videoFile) {
      handleFileSelect(videoFile).then(() => {
        if (subFiles[0]) handleImportSubtitleFile(subFiles[0]);
      });
    } else if (subFiles[0]) {
      handleImportSubtitleFile(subFiles[0]);
    }
  };

  const handleDragOver = (e) => {
    e.preventDefault();
  };

  // Sample video hook (kept intact)
  const handleGenerateSampleVideo = async () => {
    try {
      setIsGeneratingDemo(true);
      setVideoError(null);
      const sample = await generateSampleMovieBlob(10, 'Meowvie Cinema Reel');
      sampleDurationRef.current = sample.duration;
      currentFileNameRef.current = sample.name;

      setVideoSrc(sample.url);
      setVideoName(sample.name);
      setDuration(sample.duration);
      setIsPlaying(false);
      triggerProjectorStartup();
      if (onShowToast) onShowToast('Cinema test reel ready! Press play to test sync.');
    } catch (err) {
      console.error('Failed to generate sample video:', err);
      if (onShowToast) onShowToast('Failed to generate sample reel');
    } finally {
      setIsGeneratingDemo(false);
    }
  };
  void handleGenerateSampleVideo;
  void isGeneratingDemo;

  // Non-destructive check for genuine audio-only playback (ONLY after playback has actually
  // been running >= 2.5s at readyState >= 2 with zero video dimensions — never aborts normal loads!).
  const checkNoVisualDuringPlayback = useCallback((video) => {
    if (!video || isPartnerVideoStream || video.error) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      if (showNoVisualBanner) setShowNoVisualBanner(false);
      return;
    }
    if (!video.paused && video.readyState >= 2 && video.currentTime >= 2.5 && mediaInfoRef.current?.videoTrack) {
      setShowNoVisualBanner(true);
    }
  }, [isPartnerVideoStream, showNoVisualBanner]);

  // Video Metadata Loaded
  const handleLoadedMetadata = () => {
    const video = videoRef.current;
    if (!video) return;
    let dur = video.duration;
    if (!isFinite(dur) || isNaN(dur) || dur <= 0) {
      dur = sampleDurationRef.current || mediaInfo?.duration || 0;
    }
    setDuration(dur);
    setVideoError(null);
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setShowNoVisualBanner(false);
    }

    vlcAudioEngineRef.current.setDuration(dur);
    if (audioEngineModeRef.current === 'vlc-wasm' && currentFileObj) {
      vlcAudioEngineRef.current.configure({
        file: currentFileObj,
        audioIndex: selectedAudioTrackIndex,
        duration: dur,
        enabled: true,
      });
    }

    if (onMetadataLoaded) {
      onMetadataLoaded({
        fileName: currentFileNameRef.current || videoName || 'Local Video',
        duration: dur,
        fileSize: currentFileObj?.size || 0,
      });
    }
  };

  // Video Time & Clock Updates
  const handleNativeTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    const cur = video.currentTime;
    setCurrentTime(cur);
    if (onTimeUpdate) onTimeUpdate(cur);

    if (isMseMode) {
      vlcMseEngineRef.current.ensureBufferedAround(cur);
    }

    if (audioEngineModeRef.current === 'vlc-wasm') {
      vlcAudioEngineRef.current.syncWithVideoClock(cur, !video.paused, video.playbackRate);
    }

    checkNoVisualDuringPlayback(video);

    // Show rating prompt automatically during the last 7 minutes (or final 20% for shorter clips >= 30s)
    const effectiveDuration = (
      isFinite(video.duration) && video.duration > 0
        ? video.duration
        : (duration || sampleDurationRef.current || mediaInfoRef.current?.duration || 0)
    );
    if (
      videoSrc &&
      !videoError &&
      !remuxState.active &&
      effectiveDuration > 0 &&
      cur > 0 &&
      ratingHandledSessionRef.current !== ratingSessionRef.current
    ) {
      const remaining = effectiveDuration - cur;
      const inRatingWindow = effectiveDuration > RATING_WINDOW_SEC
        ? remaining <= RATING_WINDOW_SEC
        : effectiveDuration >= 30 && remaining <= effectiveDuration * 0.2;
      if (inRatingWindow) {
        if (!showRatingPopup) {
          setShowRatingPopup(true);
          if (onRatingPrompt) {
            onRatingPrompt(displayMovieTitle || currentFileNameRef.current || 'this movie');
          }
        }
      }
    }

    if (video.buffered.length > 0) {
      for (let i = video.buffered.length - 1; i >= 0; i--) {
        if (video.buffered.start(i) <= cur && cur <= video.buffered.end(i)) {
          setBuffered(video.buffered.end(i));
          break;
        }
      }
    }
  };

  const canControlPlayback = controlMode === 'co-op' || isHost;

  const triggerPlayPauseOverlay = useCallback((action) => {
    setPlayPausePopup(action);
    setPlayPauseAnimKey((k) => k + 1);
    if (playPauseTimerRef.current) clearTimeout(playPauseTimerRef.current);
    playPauseTimerRef.current = setTimeout(() => {
      setPlayPausePopup(null);
      playPauseTimerRef.current = null;
    }, 800);
  }, []);

  // Play / Pause
  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || !videoSrc) return;

    if (!canControlPlayback) {
      if (onShowToast) onShowToast('🔒 Host-Only Mode is active: Only the room host can control playback.');
      return;
    }

    if (video.paused) {
      unlockFilmAudioContext();
      video.playbackRate = 1.0;
      const mode = audioEngineModeRef.current;
      if (mode === 'vlc-wasm') {
        vlcAudioEngineRef.current.ensureContext();
      } else if (pendingAutoplayUnmuteRef.current) {
        pendingAutoplayUnmuteRef.current = false;
        video.muted = isMutedRef.current;
      }
      video.play()
        .then(() => {
          setIsPlaying(true);
          setVideoError(null);
          triggerPlayPauseOverlay('play');
          if (audioEngineModeRef.current === 'vlc-wasm') {
            vlcAudioEngineRef.current.startAt(video.currentTime, video.playbackRate);
          }
          if (!isApplyingRemote.current && onPlaybackAction) {
            onPlaybackAction('play', video.currentTime);
          }
        })
        .catch((err) => {
          console.warn('Playback play() failed:', err);
          if (err.name === 'NotAllowedError') {
            pendingAutoplayUnmuteRef.current = true;
            video.muted = true;
            video.play().then(() => setIsPlaying(true)).catch(() => { });
          } else if (currentFileObj && !hasAttemptedRemuxRef.current) {
            hasAttemptedRemuxRef.current = true;
            runVlcRemux(currentFileObj, mediaInfo);
          } else {
            setVideoError('Browser could not decode this video format.');
          }
        });
    } else {
      video.pause();
      video.playbackRate = 1.0;
      setIsPlaying(false);
      triggerPlayPauseOverlay('pause');
      if (audioEngineModeRef.current === 'vlc-wasm') {
        vlcAudioEngineRef.current.pause();
      }
      if (!isApplyingRemote.current && onPlaybackAction) {
        onPlaybackAction('pause', video.currentTime);
      }
    }
  }, [
    videoRef, videoSrc, canControlPlayback, onShowToast,
    onPlaybackAction, currentFileObj, mediaInfo, runVlcRemux, triggerPlayPauseOverlay
  ]);

  // OSD Triggers
  const triggerVolumeOverlay = useCallback((level, muted) => {
    setVolumePopupLevel(level);
    setVolumePopupMuted(muted);
    setShowVolumePopup(true);
    if (volumePopupTimerRef.current) clearTimeout(volumePopupTimerRef.current);
    volumePopupTimerRef.current = setTimeout(() => {
      setShowVolumePopup(false);
      volumePopupTimerRef.current = null;
    }, 1000);
  }, []);

  const triggerSeekOverlay = useCallback((direction) => {
    setSeekPopupDirection(direction);
    setSeekAnimKey((k) => k + 1);
    setShowSeekPopup(true);
    if (seekPopupTimerRef.current) clearTimeout(seekPopupTimerRef.current);
    seekPopupTimerRef.current = setTimeout(() => {
      setShowSeekPopup(false);
      seekPopupTimerRef.current = null;
    }, 1000);
  }, []);

  useEffect(() => {
    return () => {
      if (volumePopupTimerRef.current) clearTimeout(volumePopupTimerRef.current);
      if (seekPopupTimerRef.current) clearTimeout(seekPopupTimerRef.current);
      if (playPauseTimerRef.current) clearTimeout(playPauseTimerRef.current);
    };
  }, []);

  // Relative Seek
  const handleRelativeSeek = useCallback((delta) => {
    const video = videoRef.current;
    if (!video || !videoSrc) return;

    if (!canControlPlayback) {
      if (onShowToast) onShowToast('🔒 Host-Only Mode is active: Only the room host can seek.');
      return;
    }

    const maxDuration = isFinite(duration) && duration > 0 ? duration : (video.duration || 0);
    const newTime = Math.max(0, Math.min(maxDuration, (video.currentTime || 0) + delta));
    if (!isFinite(newTime)) return;

    setCurrentTime(newTime);
    video.playbackRate = 1.0;
    video.currentTime = newTime;

    if (audioEngineModeRef.current === 'vlc-wasm') {
      if (!video.paused) {
        vlcAudioEngineRef.current.startAt(newTime, 1.0, true);
      } else {
        vlcAudioEngineRef.current.fetchChunk(newTime).catch(() => { });
      }
    }

    triggerSeekOverlay(delta > 0 ? 'forward' : 'backward');

    if (!isApplyingRemote.current && onPlaybackAction) {
      onPlaybackAction('seek', newTime);
    }
  }, [videoRef, videoSrc, canControlPlayback, duration, onShowToast, onPlaybackAction, triggerSeekOverlay]);

  // Seeker Click
  const handleSeekClick = (e) => {
    const video = videoRef.current;
    const seeker = seekerRef.current;
    if (!video || !seeker || !duration || !isFinite(duration) || duration <= 0) return;

    if (!canControlPlayback) {
      if (onShowToast) onShowToast('🔒 Host-Only Mode: Only the room host can seek.');
      return;
    }

    const rect = seeker.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetTime = pos * duration;
    if (!isFinite(targetTime)) return;

    setCurrentTime(targetTime);
    video.playbackRate = 1.0;
    video.currentTime = targetTime;

    if (audioEngineModeRef.current === 'vlc-wasm') {
      if (!video.paused) {
        vlcAudioEngineRef.current.startAt(targetTime, 1.0, true);
      } else {
        vlcAudioEngineRef.current.fetchChunk(targetTime).catch(() => { });
      }
    }

    if (!isApplyingRemote.current && onPlaybackAction) {
      onPlaybackAction('seek', targetTime);
    }
  };

  const handleSeekerMouseMove = (e) => {
    const seeker = seekerRef.current;
    if (!seeker || !duration) return;
    const rect = seeker.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverPosition(e.clientX - rect.left);
    setHoverTime(pos * duration);
  };

  const handleSeekerMouseLeave = () => {
    setHoverTime(null);
  };

  // Volume & Mute
  const handleVolumeChange = (e) => {
    const val = parseFloat(e.target.value);
    pendingAutoplayUnmuteRef.current = false;
    setVolume(val);
    const muted = val === 0;
    setIsMuted(muted);
    triggerVolumeOverlay(val, muted);
  };

  const toggleMute = useCallback(() => {
    const newMuted = !isMuted;
    pendingAutoplayUnmuteRef.current = false;
    setIsMuted(newMuted);
    let targetVol = volume;
    if (!newMuted && volume === 0) {
      targetVol = 0.5;
      setVolume(0.5);
    }
    triggerVolumeOverlay(newMuted ? 0 : targetVol, newMuted);
  }, [isMuted, volume, triggerVolumeOverlay]);

  const adjustVolume = useCallback((delta) => {
    pendingAutoplayUnmuteRef.current = false;
    setVolume((prevVol) => {
      const current = isMuted ? 0 : prevVol;
      let newVol = Math.round((current + delta) * 100) / 100;
      newVol = Math.max(0, Math.min(1, newVol));
      const muted = newVol === 0;
      setIsMuted(muted);
      triggerVolumeOverlay(newVol, muted);
      return newVol;
    });
  }, [isMuted, triggerVolumeOverlay]);

  // Fullscreen
  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const isDocFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    const isWindowFs = (
      window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
      (window.innerWidth >= window.screen.width - 2 && window.innerHeight >= window.screen.height - 2)
    );
    const isCurrentlyFs = isDocFs || isWindowFs || isFullscreen;

    if (!isCurrentlyFs) {
      const opts = { navigationUI: 'hide' };
      if (container.requestFullscreen) {
        container.requestFullscreen(opts).catch(() => {
          document.documentElement.requestFullscreen?.(opts).catch(console.error);
        });
      } else if (container.webkitRequestFullscreen) {
        container.webkitRequestFullscreen();
      } else if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen(opts).catch(console.error);
      }
      setIsFullscreen(true);
      if (onFullscreenChange) onFullscreenChange(true);
    } else {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        if (document.exitFullscreen) document.exitFullscreen().catch(console.error);
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      }
      setIsFullscreen(false);
      if (onFullscreenChange) onFullscreenChange(false);
    }
  }, [isFullscreen, onFullscreenChange]);

  useEffect(() => {
    const checkFullscreen = () => {
      const isDocFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      const isWindowFs = (
        window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
        (window.innerWidth >= window.screen.width - 2 && window.innerHeight >= window.screen.height - 2)
      );
      const fs = isDocFs || isWindowFs;
      setIsFullscreen(fs);
      if (onFullscreenChange) onFullscreenChange(fs);
    };

    document.addEventListener('fullscreenchange', checkFullscreen);
    document.addEventListener('webkitfullscreenchange', checkFullscreen);
    window.addEventListener('resize', checkFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', checkFullscreen);
      document.removeEventListener('webkitfullscreenchange', checkFullscreen);
      window.removeEventListener('resize', checkFullscreen);
    };
  }, [onFullscreenChange]);

  // Remote Action Handling (never depend on audioEngineMode so switching tracks never replays stale actions!)
  useEffect(() => {
    if (!remoteAction || !videoRef.current) return;
    if (remoteAction.actionId && lastRemoteActionIdRef.current === remoteAction.actionId) return;
    lastRemoteActionIdRef.current = remoteAction.actionId || null;

    const video = videoRef.current;
    isApplyingRemote.current = true;
    const targetTime = Math.max(0, Number(remoteAction.time) || 0);
    const mode = audioEngineModeRef.current;
    const snapTolerance = remoteAction.isResync ? 0.08 : 0.35;

    video.playbackRate = 1.0;

    if (remoteAction.type === 'seek') {
      setCurrentTime(targetTime);
      video.currentTime = targetTime;
      if (mode === 'vlc-wasm' && !video.paused) {
        vlcAudioEngineRef.current.startAt(targetTime, 1.0, true);
      } else if (mode === 'vlc-wasm') {
        vlcAudioEngineRef.current.fetchChunk(targetTime).catch(() => { });
      }
    } else if (remoteAction.type === 'play') {
      if (Math.abs(video.currentTime - targetTime) > snapTolerance) {
        setCurrentTime(targetTime);
        video.currentTime = targetTime;
      }
      if (mode === 'vlc-wasm') {
        vlcAudioEngineRef.current.ensureContext();
      } else {
        video.muted = pendingAutoplayUnmuteRef.current ? true : isMutedRef.current;
      }
      video.play()
        .then(() => {
          setIsPlaying(true);
          triggerPlayPauseOverlay('play');
          if (audioEngineModeRef.current === 'vlc-wasm') {
            vlcAudioEngineRef.current.startAt(video.currentTime, 1.0, Boolean(remoteAction.isResync));
          }
        })
        .catch((err) => {
          console.warn('Remote play blocked by browser:', err);
          if (err.name === 'NotAllowedError') {
            // Silently keep video visually locked in sync and restore sound automatically on next interaction (zero pop-ups)
            pendingAutoplayUnmuteRef.current = true;
            video.muted = true;
            video.play().then(() => setIsPlaying(true)).catch(() => { });
          }
        });
    } else if (remoteAction.type === 'pause') {
      video.currentTime = targetTime;
      setCurrentTime(targetTime);
      video.pause();
      setIsPlaying(false);
      triggerPlayPauseOverlay('pause');
      if (mode === 'vlc-wasm') {
        vlcAudioEngineRef.current.pause();
      }
    }

    const t = setTimeout(() => {
      isApplyingRemote.current = false;
    }, 350);

    return () => clearTimeout(t);
  }, [remoteAction, videoRef, triggerPlayPauseOverlay]);

  // Keyboard Shortcuts: Space, Arrows, M, F, plus VLC G/H (Subtitle Sync), V (Cycle Subtitles), B (Cycle Audio)
  useEffect(() => {
    const handleKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      const isTextInput = (
        (tag === 'INPUT' && document.activeElement?.type !== 'range') ||
        tag === 'TEXTAREA' ||
        document.activeElement?.isContentEditable
      );
      if (isTextInput) return;

      if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        e.stopPropagation();
        if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
        togglePlay();
        setIsCursorActive(true);
      } else if (e.code === 'ArrowLeft' || e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        handleRelativeSeek(-5);
        setIsCursorActive(true);
      } else if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        handleRelativeSeek(5);
        setIsCursorActive(true);
      } else if (e.code === 'ArrowUp' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        adjustVolume(0.05);
        setIsCursorActive(true);
      } else if (e.code === 'ArrowDown' || e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        adjustVolume(-0.05);
        setIsCursorActive(true);
      } else if (e.code === 'KeyM' || e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        e.stopPropagation();
        toggleMute();
        setIsCursorActive(true);
      } else if (e.code === 'KeyF' || e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
        setIsCursorActive(true);
      } else if ((e.code === 'KeyG' || e.key === 'g' || e.key === 'G') && activeSubtitleId !== 'off') {
        e.preventDefault();
        setSubtitleDelayMs((prev) => {
          const next = prev - 250;
          if (onShowToast) onShowToast(`💬 Subtitle delay: ${(next / 1000).toFixed(2)}s`);
          return next;
        });
      } else if ((e.code === 'KeyH' || e.key === 'h' || e.key === 'H') && activeSubtitleId !== 'off') {
        e.preventDefault();
        setSubtitleDelayMs((prev) => {
          const next = prev + 250;
          if (onShowToast) onShowToast(`💬 Subtitle delay: ${(next / 1000).toFixed(2)}s`);
          return next;
        });
      } else if (e.code === 'KeyB' || e.key === 'b' || e.key === 'B') {
        const tracks = mediaInfo?.audioTracks || [];
        if (tracks.length > 1) {
          e.preventDefault();
          const nextIdx = (selectedAudioTrackIndex + 1) % tracks.length;
          handleSelectAudioTrack(nextIdx);
        }
      } else if (e.code === 'KeyV' || e.key === 'v' || e.key === 'V') {
        const embCount = mediaInfo?.subtitleTracks?.length || 0;
        if (embCount > 0 || importedSubtitles.length > 0) {
          e.preventDefault();
          const options = [
            'off',
            ...(mediaInfo?.subtitleTracks || []).map((_, i) => `emb:${i}`),
            ...importedSubtitles.map((s) => `loc:${s.id}`),
          ];
          const curIdx = options.indexOf(activeSubtitleId);
          const nextOpt = options[(curIdx + 1) % options.length];
          if (nextOpt === 'off') {
            setActiveSubtitleId('off');
            setActiveSubtitleCues([]);
            if (onShowToast) onShowToast('💬 Subtitles: Disabled');
          } else if (nextOpt.startsWith('emb:')) {
            handleSelectEmbeddedSubtitle(parseInt(nextOpt.slice(4), 10));
          } else if (nextOpt.startsWith('loc:')) {
            const sub = importedSubtitles.find((s) => `loc:${s.id}` === nextOpt);
            if (sub) {
              setActiveSubtitleId(nextOpt);
              setActiveSubtitleCues(sub.cues);
              if (onShowToast) onShowToast(`💬 Subtitles: ${sub.name}`);
            }
          }
        }
      } else if (e.code === 'Escape' && activeMenu) {
        setActiveMenu(null);
      } else if (e.code === 'F11' || e.key === 'F11') {
        setTimeout(() => {
          const isDocFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
          const isWindowFs = (
            window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
            (window.innerWidth >= window.screen.width - 2 && window.innerHeight >= window.screen.height - 2)
          );
          setIsFullscreen(isDocFs || isWindowFs);
        }, 150);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    togglePlay, handleRelativeSeek, adjustVolume, toggleMute, toggleFullscreen,
    activeSubtitleId, mediaInfo, selectedAudioTrackIndex, importedSubtitles,
    handleSelectAudioTrack, handleSelectEmbeddedSubtitle, activeMenu, onShowToast
  ]);

  const triggerOpenVideoPicker = () => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const triggerOpenSubtitlePicker = () => {
    if (subtitleInputRef.current) {
      subtitleInputRef.current.value = '';
      subtitleInputRef.current.click();
    }
  };

  const customMovieTitle = typeof roomMovieName === 'string' ? roomMovieName.trim() : '';
  const displayMovieTitle = customMovieTitle || videoName;
  const activeAudioTrack = mediaInfo?.audioTracks?.[selectedAudioTrackIndex];
  const totalSubCount = (mediaInfo?.subtitleTracks?.length || 0) + importedSubtitles.length;
  const controlsAreVisible = Boolean(activeMenu || (isBottomBarHovered && (!isFullscreen || isCursorActive)));
  const isTopBarVisible = Boolean(isTopBarHovered && (!isFullscreen || isCursorActive || activeMenu));
  const isControlsHidden = Boolean(
    !isCursorActive &&
    !activeMenu &&
    ((isFullscreen && videoSrc) || (isPlaying && !isTopBarHovered && !isBottomBarHovered))
  );

  return (
    <div className="player-wrapper" onDrop={handleDrop} onDragOver={handleDragOver}>
      <div
        className={`video-container ${isFullscreen ? 'is-fullscreen' : ''} ${isControlsHidden ? 'controls-hidden' : ''}`}
        ref={containerRef}
        onMouseMove={handleContainerMouseMove}
        onMouseLeave={handleContainerMouseLeave}
        onTouchStart={() => {
          setIsCursorActive(true);
          setIsBottomBarHovered((prev) => !prev);
        }}
        onClick={handleContainerClick}
      >
        <FloatingReactions reactions={reactions} />

        <FullscreenChatOverlay
          isFullscreen={isFullscreen}
          showChatButton={showFullscreenChatIcon}
          messages={messages}
          currentUser={currentUser}
          currentVideoTime={currentTime}
          onSendMessage={onSendMessage}
          onSendReaction={onSendReaction}
          onSeekToTime={onSeekToTime}
        />

        {showRatingPopup && videoSrc && !videoError && !remuxState.active && (
          <MovieRatingPopup
            movieTitle={displayMovieTitle || currentFileNameRef.current || 'this movie'}
            aboveChatIcon={isFullscreen}
            isDimmed={isFullscreen && !showFullscreenChatIcon}
            onSend={({ score, movieTitle, comment }) => {
              ratingHandledSessionRef.current = ratingSessionRef.current;
              setShowRatingPopup(false);
              if (onRatingSubmitted) onRatingSubmitted();
              if (onSendMessage) {
                onSendMessage(comment || '', { score, movieTitle });
              }
              if (onShowToast) {
                onShowToast(`⭐ Rated ${movieTitle} ${score.toFixed(1)}/5!`);
              }
            }}
            onDismiss={() => {
              ratingHandledSessionRef.current = ratingSessionRef.current;
              setShowRatingPopup(false);
              if (onRatingDismiss) onRatingDismiss();
            }}
          />
        )}

        {isFullscreen && toasts && toasts.length > 0 && (
          <div className="toast-container fullscreen-toast-container" aria-live="polite">
            {toasts.map((toast) => (
              <div
                key={toast.id}
                className="toast"
                onClick={() => onDismissToast && onDismissToast(toast.id)}
                title="Click to dismiss"
              >
                <span>{toast.text}</span>
              </div>
            ))}
          </div>
        )}

        {isFullscreen && activeSpeakers && activeSpeakers.size > 0 && (
          <div className="walkie-talkie-indicator video-player-speaker-indicator" aria-live="polite">
            <span style={{ fontSize: '1.2rem' }}>🎙️</span>
            <span>
              {Array.from(activeSpeakers).map((id) => {
                if (id === 'local') return 'You';
                const user = users?.find((u) => u.id === id);
                return user ? user.username : 'Someone';
              }).join(', ')} speaking...
            </span>
          </div>
        )}

        {/* Volume OSD */}
        <div className={`volume-osd-overlay ${showVolumePopup ? 'visible' : ''}`} aria-live="polite">
          <div className="volume-osd-icon">
            {volumePopupMuted || volumePopupLevel === 0 ? (
              <VolumeX size={22} />
            ) : volumePopupLevel < 0.5 ? (
              <Volume1 size={22} />
            ) : (
              <Volume2 size={22} />
            )}
          </div>
          <div className="volume-osd-bar-track">
            <div
              className="volume-osd-bar-fill"
              style={{ height: `${volumePopupMuted ? 0 : Math.round(volumePopupLevel * 100)}%` }}
            />
          </div>
          <span className="volume-osd-value">
            {volumePopupMuted || volumePopupLevel === 0
              ? '0%'
              : `${Math.round(volumePopupLevel * (audioEngineMode === 'vlc-wasm' ? audioGain : 1) * 100)}%`}
          </span>
        </div>

        {/* Seek OSD */}
        <div className={`seek-osd-overlay ${seekPopupDirection} ${showSeekPopup ? 'visible' : ''}`} aria-live="polite">
          <div key={seekAnimKey} className="seek-osd-badge">
            {seekPopupDirection === 'forward' ? (
              <>
                <span className="seek-osd-arrows">&gt;&gt;&gt;</span>
                <span className="seek-osd-text">+5</span>
              </>
            ) : (
              <>
                <span className="seek-osd-text">-5</span>
                <span className="seek-osd-arrows">&lt;&lt;&lt;</span>
              </>
            )}
          </div>
        </div>

        {/* Center Play/Pause OSD */}
        {playPausePopup && (
          <div key={playPauseAnimKey} className={`play-pause-osd-overlay ${playPausePopup}`} aria-hidden="true">
            <div className="play-pause-osd-badge">
              {playPausePopup === 'play' ? (
                <Play size={44} className="play-pause-osd-icon play-icon" />
              ) : (
                <Pause size={44} className="play-pause-osd-icon pause-icon" />
              )}
            </div>
          </div>
        )}

        {/* VLC SPU Subtitle Overlay */}
        {videoSrc && !videoError && !remuxState.active && (
          <VlcSubtitleOverlay
            cues={activeSubtitleCues}
            enabled={activeSubtitleId !== 'off'}
            videoRef={videoRef}
            isPlaying={isPlaying}
            delayMs={subtitleDelayMs}
            subtitleStyle={subtitleStyle}
            controlsVisible={controlsAreVisible}
          />
        )}

        {/* Cinema Projector Startup Animation */}
        {showProjectorStartup && videoSrc && !remuxState.active && (
          <ProjectorStartupOverlay
            key={projectorAnimKey}
            movieTitle={displayMovieTitle}
            isCustomTitle={Boolean(customMovieTitle)}
            duration={duration || videoRef.current?.duration || sampleDurationRef.current || mediaInfo?.duration || 0}
            onComplete={handleProjectorComplete}
          />
        )}

        {/* Top Bar inside Video Player */}
        {videoSrc && !videoError && (
          <div
            className={`player-top-bar ${isTopBarVisible ? 'visible' : ''}`}
            onMouseEnter={() => {
              isDirectHoverTopRef.current = true;
              if (hideTopBarTimerRef.current) {
                clearTimeout(hideTopBarTimerRef.current);
                hideTopBarTimerRef.current = null;
              }
              setIsTopBarHovered(true);
            }}
            onMouseLeave={() => {
              isDirectHoverTopRef.current = false;
              hideTopBarTimerRef.current = setTimeout(() => {
                setIsTopBarHovered(false);
                hideTopBarTimerRef.current = null;
              }, 250);
            }}
          >
            <div className="player-file-info">
              <Film size={15} color="#ff2a6d" />
              <span className="player-file-name" title={videoName}>{videoName}</span>
              {activeAudioTrack && (
                <span className="vlc-topbar-codec-chip" title="Active VLC Audio Stream">
                  <Cpu size={11} />
                  {activeAudioTrack.codecName}
                  {audioEngineMode === 'vlc-wasm' ? ' • WASM' : ''}
                </span>
              )}
            </div>

            <div className="player-top-actions">
              {controlMode === 'host-only' && (
                <div
                  className={`player-mode-badge ${isHost ? 'host' : 'guest'}`}
                  title={isHost ? 'You have full playback control' : 'Only the host can control playback'}
                >
                  {isHost ? <Crown size={13} color="#f59e0b" /> : <Lock size={13} color="#ff2a6d" />}
                  <span>{isHost ? 'Host Controls Active' : 'Host-Only Mode (Locked)'}</span>
                </div>
              )}

              <button
                type="button"
                className={`player-track-pill player-chat-toggle-btn ${!showFullscreenChatIcon ? 'is-hidden' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setShowFullscreenChatIcon((prev) => !prev);
                }}
                title={showFullscreenChatIcon ? 'Dim floating chat icon in fullscreen' : 'Show floating chat icon at full brightness in fullscreen'}
                aria-label={showFullscreenChatIcon ? 'Dim floating chat icon in fullscreen' : 'Show floating chat icon at full brightness in fullscreen'}
              >
                {showFullscreenChatIcon ? <MessageSquareOff size={13} color="#FF7A6B" /> : <MessageSquare size={13} color="#FFE8A3" />}
                <span>{showFullscreenChatIcon ? 'Hide Chat Icon' : 'Show Chat Icon'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Main Video Element */}
        {videoSrc && (
          <video
            ref={videoRef}
            src={isPartnerVideoStream ? undefined : videoSrc}
            playsInline
            muted={audioEngineMode === 'vlc-wasm' ? true : isMuted}
            className="video-element"
            onTimeUpdate={handleNativeTimeUpdate}
            onLoadedMetadata={handleLoadedMetadata}
            onCanPlay={() => {
              const v = videoRef.current;
              if (v && v.videoWidth > 0 && v.videoHeight > 0 && showNoVisualBanner) {
                setShowNoVisualBanner(false);
              }
            }}
            onPlay={() => {
              setIsPlaying(true);
              if (isMseMode && videoRef.current) {
                vlcMseEngineRef.current.ensureBufferedAround(videoRef.current.currentTime);
              }
              if (audioEngineModeRef.current === 'vlc-wasm' && videoRef.current) {
                vlcAudioEngineRef.current.startAt(videoRef.current.currentTime, videoRef.current.playbackRate);
              }
            }}
            onPause={() => {
              setIsPlaying(false);
              if (audioEngineModeRef.current === 'vlc-wasm') {
                vlcAudioEngineRef.current.pause();
              }
            }}
            onSeeking={() => {
              const v = videoRef.current;
              if (!v) return;
              if (isMseMode) {
                vlcMseEngineRef.current.ensureBufferedAround(v.currentTime, true);
              }
              if (audioEngineModeRef.current === 'vlc-wasm') {
                if (!v.paused) {
                  vlcAudioEngineRef.current.startAt(v.currentTime, v.playbackRate);
                } else {
                  vlcAudioEngineRef.current.fetchChunk(v.currentTime).catch(() => { });
                }
              }
            }}
            onSeeked={() => {
              const v = videoRef.current;
              if (!v) return;
              setCurrentTime(v.currentTime);
              if (isMseMode) {
                vlcMseEngineRef.current.ensureBufferedAround(v.currentTime, true);
              }
              if (audioEngineModeRef.current === 'vlc-wasm') {
                if (!v.paused) {
                  vlcAudioEngineRef.current.syncWithVideoClock(v.currentTime, true, v.playbackRate);
                } else {
                  vlcAudioEngineRef.current.fetchChunk(v.currentTime).catch(() => { });
                }
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (activeMenu) {
                setActiveMenu(null);
                return;
              }
              togglePlay();
            }}
            onDoubleClick={toggleFullscreen}
            onError={async (e) => {
              console.error('HTML5 video playback error:', e);
              if (isPartnerVideoStream) return;
              const file = activeFileRef.current || currentFileObj;
              if (file && !hasAttemptedRemuxRef.current) {
                hasAttemptedRemuxRef.current = true;
                let info = mediaInfoRef.current || mediaInfo;
                if (!info && mediaInfoPromiseRef.current) {
                  try { info = await mediaInfoPromiseRef.current; } catch (_) { }
                }
                runVlcRemux(file, info);
              } else {
                setVideoError(
                  'Browser could not decode this video/container format directly.'
                );
              }
            }}
          />
        )}

        {/* Non-blocking recovery pill shown ONLY if video plays >2.5s with zero visual frames */}
        {showNoVisualBanner && !videoError && !remuxState.active && !isPartnerVideoStream && (
          <div className="no-visual-recovery-pill" role="status">
            <span>No video? Your browser may not support {mediaInfo?.videoTrack?.codecName || 'this codec'}.</span>
            {partnerPresent && (
              <button
                type="button"
                className="no-visual-pill-btn"
                disabled={isRequestingPartnerStream}
                onClick={(e) => {
                  e.stopPropagation();
                  setIsRequestingPartnerStream(true);
                  videoStreamBridge.requestPartnerStream();
                  if (onShowToast) onShowToast('📡 Requesting live video stream from partner...');
                }}
              >
                {isRequestingPartnerStream ? 'Connecting...' : 'Stream from Partner'}
              </button>
            )}
            <button
              type="button"
              className="no-visual-pill-close"
              onClick={(e) => {
                e.stopPropagation();
                setShowNoVisualBanner(false);
              }}
              aria-label="Dismiss"
            >
              ✕
            </button>
          </div>
        )}

        {/* VLC Core Remux Progress Overlay */}
        {remuxState.active && (
          <div className="vlc-remux-overlay">
            <div className="vlc-remux-card">
              <Loader2 size={36} className="spin" color="#E7A227" />
              <h3>VLC Core Preparing Stream</h3>
              <p>{remuxState.message || 'Processing media tracks...'}</p>
              <div className="vlc-remux-bar">
                <div className="vlc-remux-fill" style={{ width: `${remuxState.progress}%` }} />
              </div>
              <span className="vlc-remux-pct">{remuxState.progress}%</span>
            </div>
          </div>
        )}

        {/* Error View */}
        {videoError && !remuxState.active && (
          <div className="video-error-overlay">
            <div className="video-error-icon">
              <AlertTriangle size={42} color="#f43f5e" />
            </div>
            <h3 className="video-error-title">Unable to Play Video Directly</h3>
            <p className="video-error-desc">{videoError}</p>

            {mediaInfo && (
              <div className="mkv-error-details">
                <strong>VLC Detected Tracks:</strong>
                <div className="mkv-tracks-preview">
                  {mediaInfo.videoTrack && (
                    <div>🎬 Video: {mediaInfo.videoTrack.codecName} ({mediaInfo.videoTrack.width}x{mediaInfo.videoTrack.height})</div>
                  )}
                  {mediaInfo.audioTracks.map((a, i) => (
                    <div key={i}>🔊 Audio {i + 1}: {a.name} ({a.codecName} • {a.channelString})</div>
                  ))}
                  {mediaInfo.subtitleTracks.map((s, i) => (
                    <div key={i}>💬 Sub {i + 1}: {s.name} ({s.codecName})</div>
                  ))}
                </div>
              </div>
            )}

            <div className="video-error-actions" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center' }}>
              {partnerPresent && (
                <button
                  type="button"
                  className="btn-file-select"
                  disabled={isRequestingPartnerStream}
                  onClick={() => {
                    setIsRequestingPartnerStream(true);
                    videoStreamBridge.requestPartnerStream();
                    if (onShowToast) onShowToast('📡 Requesting live video stream from partner...');
                  }}
                >
                  {isRequestingPartnerStream ? <Loader2 size={18} className="spin" /> : <Film size={18} />}
                  {isRequestingPartnerStream ? 'Connecting to Partner...' : 'Stream Video from Partner'}
                </button>
              )}
              <button className="btn-file-select" onClick={triggerOpenVideoPicker}>
                <Upload size={18} /> Choose Another Video File
              </button>
              {currentFileObj && (!unsupportedVideoCodec || currentFileObj.size <= 250 * 1024 * 1024) && (
                <button
                  type="button"
                  className="btn-file-select"
                  style={{ background: 'transparent', color: 'var(--text-dark)' }}
                  onClick={() => runVlcRemux(currentFileObj, mediaInfo, true)}
                >
                  <Sparkles size={18} /> Try Local Convert
                </button>
              )}
            </div>
          </div>
        )}

        {/* Dropzone View if no file loaded */}
        {!videoSrc && !remuxState.active && (
          <div className="dropzone-overlay">
            <div className="dropzone-icon">
              <Film size={36} />
            </div>
            <h3 className="dropzone-title">Load Movie File</h3>
            <p className="dropzone-desc">
              <strong>.mkv</strong>, <strong>.mp4</strong>, <strong>.webm</strong>, <strong>.mov</strong>, <strong>.avi</strong>, .m4v, .ts, .flv, .wmv &bull; Subtitles: <strong>.srt</strong>, <strong>.ass</strong>, <strong>.vtt</strong>
            </p>

            <button className="btn-file-select" onClick={triggerOpenVideoPicker}>
              <Upload size={18} /> Choose Video File
            </button>
          </div>
        )}

        {/* Hidden Video File Input */}
        <input
          type="file"
          ref={fileInputRef}
          style={{ display: 'none' }}
          accept="video/*,.mkv,.mp4,.webm,.mov,.m4v,.avi,.ts,.flv,.wmv"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleFileSelect(file);
          }}
        />

        {/* Hidden Subtitle File Input */}
        <input
          type="file"
          ref={subtitleInputRef}
          style={{ display: 'none' }}
          accept=".srt,.vtt,.ass,.ssa,.sub,.sbv,text/vtt,text/plain"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleImportSubtitleFile(file);
          }}
        />

        {/* Cinema Controls Bar */}
        {videoSrc && !videoError && !remuxState.active && (
          <div
            className={`cinema-controls ${controlsAreVisible ? 'visible' : ''}`}
            onMouseEnter={() => {
              isDirectHoverBottomRef.current = true;
              if (hideBottomBarTimerRef.current) {
                clearTimeout(hideBottomBarTimerRef.current);
                hideBottomBarTimerRef.current = null;
              }
              setIsBottomBarHovered(true);
            }}
            onMouseLeave={() => {
              isDirectHoverBottomRef.current = false;
              if (!activeMenu) {
                hideBottomBarTimerRef.current = setTimeout(() => {
                  setIsBottomBarHovered(false);
                  hideBottomBarTimerRef.current = null;
                }, 250);
              }
            }}
          >
            {/* Seeker */}
            <div
              className={`seeker-wrapper ${!canControlPlayback ? 'locked' : ''}`}
              ref={seekerRef}
              onClick={handleSeekClick}
              onMouseMove={handleSeekerMouseMove}
              onMouseLeave={handleSeekerMouseLeave}
              title={!canControlPlayback ? 'Seek locked: Host-Only Mode is active' : ''}
            >
              <div className="seeker-track">
                <div
                  className="seeker-buffer"
                  style={{ width: `${isFinite(duration) && duration > 0 ? (buffered / duration) * 100 : 0}%` }}
                />
                <div
                  className="seeker-fill"
                  style={{ width: `${isFinite(duration) && duration > 0 ? (currentTime / duration) * 100 : 0}%` }}
                />
                <div
                  className="seeker-thumb"
                  style={{ left: `${isFinite(duration) && duration > 0 ? (currentTime / duration) * 100 : 0}%` }}
                />
              </div>

              {hoverTime !== null && canControlPlayback && (
                <div className="seeker-tooltip" style={{ left: `${hoverPosition}px` }}>
                  {formatTime(hoverTime)}
                </div>
              )}
            </div>

            {/* Controls Row */}
            <div className="controls-row">
              <div className="controls-left">
                <button
                  type="button"
                  className={`ctrl-btn play-pause-btn ${!canControlPlayback ? 'locked-btn' : ''}`}
                  onClick={togglePlay}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  title={!canControlPlayback ? 'Host-Only Mode (Only host can play/pause)' : (isPlaying ? 'Pause' : 'Play')}
                >
                  {!canControlPlayback ? (
                    <Lock size={18} color="#ff2a6d" />
                  ) : isPlaying ? (
                    <Pause size={20} />
                  ) : (
                    <Play size={20} style={{ marginLeft: '2px' }} />
                  )}
                </button>

                <button
                  type="button"
                  className={`ctrl-btn ${!canControlPlayback ? 'disabled' : ''}`}
                  onClick={() => handleRelativeSeek(-5)}
                  title={canControlPlayback ? 'Rewind 5 seconds (-5 <<<)' : 'Rewind locked to Host'}
                  disabled={!canControlPlayback}
                >
                  <RotateCcw size={17} />
                </button>

                <button
                  type="button"
                  className={`ctrl-btn ${!canControlPlayback ? 'disabled' : ''}`}
                  onClick={() => handleRelativeSeek(5)}
                  title={canControlPlayback ? 'Forward 5 seconds (>>> +5)' : 'Forward locked to Host'}
                  disabled={!canControlPlayback}
                >
                  <RotateCw size={17} />
                </button>

                <div className="volume-container">
                  <button type="button" className="ctrl-btn" onClick={toggleMute} title="Mute/Unmute (M)">
                    {isMuted || volume === 0 ? (
                      <VolumeX size={18} />
                    ) : volume < 0.5 ? (
                      <Volume1 size={18} />
                    ) : (
                      <Volume2 size={18} />
                    )}
                  </button>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={isMuted ? 0 : volume}
                    onChange={handleVolumeChange}
                    className="volume-slider"
                    style={{ '--volume-percent': `${isMuted ? 0 : Math.round(volume * 100)}%` }}
                    aria-label="Volume"
                  />
                </div>

                <div className="time-display">
                  <span className="time-current">{formatTime(currentTime)}</span>
                  <span> / </span>
                  <span>{formatTime(duration)}</span>
                </div>
              </div>

              <div className="controls-right">
                {/* Quick Resync Button (shown in fullscreen only; windowed mode uses SyncStatusBar) */}
                {isFullscreen && onManualResync && (
                  <button
                    type="button"
                    className={`ctrl-resync-pill ${isResyncing ? 'is-syncing' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onManualResync();
                    }}
                    title={partnerPresent ? 'Resync playback with your partner' : 'Resync with partner'}
                    aria-label="Resync playback with partner"
                  >
                    <RotateCw size={14} className={isResyncing ? 'spin' : ''} />
                    <span className="ctrl-resync-label">{isResyncing ? 'Syncing' : 'Resync'}</span>
                  </button>
                )}

                {/* VLC Audio Track & WASM Decoder Menu */}
                <div className="track-menu-wrapper">
                  <button
                    type="button"
                    className={`ctrl-btn ${activeMenu === 'audio' || audioEngineMode === 'vlc-wasm' || (mediaInfo?.audioTracks?.length > 1) ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMenu((prev) => (prev === 'audio' ? null : 'audio'));
                    }}
                    title="VLC Audio Tracks & Universal Codec Engine (B)"
                  >
                    <Headphones size={17} />
                    {(mediaInfo?.audioTracks?.length || 0) > 1 && (
                      <span className="ctrl-badge">{mediaInfo.audioTracks.length}</span>
                    )}
                  </button>

                  {activeMenu === 'audio' && (
                    <VlcAudioMenu
                      audioTracks={mediaInfo?.audioTracks || []}
                      selectedAudioIndex={selectedAudioTrackIndex}
                      onSelectAudioTrack={handleSelectAudioTrack}
                      audioEngineMode={audioEngineMode}
                      onToggleAudioEngineMode={handleToggleAudioEngineMode}
                      audioGain={audioGain}
                      onChangeAudioGain={setAudioGain}
                      isAudioDecoding={isAudioDecoding}
                      onClose={() => setActiveMenu(null)}
                    />
                  )}
                </div>

                {/* VLC Subtitle (MKV + Local Import) Menu */}
                <div className="track-menu-wrapper">
                  <button
                    type="button"
                    className={`ctrl-btn ${activeMenu === 'subtitle' || activeSubtitleId !== 'off' ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveMenu((prev) => (prev === 'subtitle' ? null : 'subtitle'));
                    }}
                    title="VLC Subtitles — Load MKV Embedded or Import Local (V)"
                  >
                    <Subtitles size={17} />
                    {totalSubCount > 0 && (
                      <span className="ctrl-badge">{totalSubCount}</span>
                    )}
                  </button>

                  {activeMenu === 'subtitle' && (
                    <VlcSubtitleMenu
                      embeddedTracks={mediaInfo?.subtitleTracks || []}
                      importedTracks={importedSubtitles}
                      activeSubtitleId={activeSubtitleId}
                      loadingTrackKey={subLoadProgress.key}
                      loadProgress={subLoadProgress.progress}
                      onSelectEmbeddedTrack={(idx) => handleSelectEmbeddedSubtitle(idx)}
                      onSelectImportedTrack={(id) => {
                        const sub = importedSubtitles.find((s) => s.id === id);
                        if (sub) {
                          setActiveSubtitleId(`loc:${sub.id}`);
                          setActiveSubtitleCues(sub.cues);
                          setActiveMenu(null);
                          if (onShowToast) onShowToast(`💬 Subtitles: ${sub.name}`);
                        }
                      }}
                      onDisableSubtitles={() => {
                        setActiveSubtitleId('off');
                        setActiveSubtitleCues([]);
                        setActiveMenu(null);
                      }}
                      onTriggerImportLocal={triggerOpenSubtitlePicker}
                      subtitleDelayMs={subtitleDelayMs}
                      onChangeDelayMs={setSubtitleDelayMs}
                      subtitleStyle={subtitleStyle}
                      onChangeSubtitleStyle={setSubtitleStyle}
                      onResetSubtitleStyle={() => {
                        setSubtitleStyle(DEFAULT_SUBTITLE_STYLE);
                        if (onShowToast) onShowToast('Reset subtitle style to defaults');
                      }}
                      onClose={() => setActiveMenu(null)}
                    />
                  )}
                </div>

                {/* Fullscreen (F) */}
                <button
                  type="button"
                  className={`ctrl-btn ${isFullscreen ? 'active' : ''}`}
                  onClick={toggleFullscreen}
                  title={isFullscreen ? 'Exit Fullscreen (F / Esc)' : 'Fullscreen (F)'}
                >
                  {isFullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
