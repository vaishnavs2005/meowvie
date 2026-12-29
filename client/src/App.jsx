import React, { useState, useEffect, useRef, useCallback } from 'react';
import { flushSync } from 'react-dom';
import Header from './components/Header';
import VideoPlayer from './components/VideoPlayer';
import ChatPanel from './components/ChatPanel';
import SyncStatusBar from './components/SyncStatusBar';
import RoomModal from './components/RoomModal';
import FileMismatchModal from './components/FileMismatchModal';
import InfoModal from './components/InfoModal';
import BrowserWarningModal, { isGoogleChrome } from './components/BrowserWarningModal';
import AppPreloader from './components/AppPreloader';
import CinemaTransition from './components/CinemaTransition';
import { syncEngine } from './services/syncEngine';
import { unlockFilmAudioContext } from './vlc/vlcAudioEngine';

function formatTime(seconds) {
  if (!isFinite(seconds) || seconds === null || seconds < 0) return '00:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

function RemoteAudio({ stream, userId }) {
  const audioRef = useRef(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !stream) return;

    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    el.muted = false;
    el.volume = 1.0;

    const playStream = () => {
      const playPromise = el.play();
      if (playPromise !== undefined) {
        playPromise.then(() => {
          console.log(`🔊 [RemoteAudio] Playing audio from peer: ${userId}`);
        }).catch(err => {
          console.warn(`⚠️ [RemoteAudio] Autoplay blocked for ${userId}, waiting for user gesture:`, err);
          const resumeAudio = () => {
            el.play().catch(() => {});
            window.removeEventListener('click', resumeAudio);
            window.removeEventListener('keydown', resumeAudio);
            window.removeEventListener('touchstart', resumeAudio);
          };
          window.addEventListener('click', resumeAudio, { once: true });
          window.addEventListener('keydown', resumeAudio, { once: true });
          window.addEventListener('touchstart', resumeAudio, { once: true });
        });
      }
    };

    const handleTrackUnmute = () => {
      if (el.paused) playStream();
    };
    stream.getAudioTracks().forEach((t) => {
      t.addEventListener('unmute', handleTrackUnmute);
    });
    stream.addEventListener('addtrack', playStream);

    playStream();

    return () => {
      stream.getAudioTracks().forEach((t) => {
        t.removeEventListener('unmute', handleTrackUnmute);
      });
      stream.removeEventListener('addtrack', playStream);
    };
  }, [stream, userId]);

  return <audio ref={audioRef} autoPlay playsInline style={{ position: 'fixed', top: -9999, left: -9999, width: 1, height: 1, opacity: 0.001, pointerEvents: 'none' }} />;
}

export default function App() {
  const [isAppReady, setIsAppReady] = useState(false);
  const [showPreloader, setShowPreloader] = useState(true);

  // Theme State (Light / Dark Mode - Default is light)
  const [theme, setTheme] = useState(() => {
    try {
      const saved = localStorage.getItem('meowvie-theme');
      if (saved === 'dark' || saved === 'light') return saved;
      return 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('meowvie-theme', theme);
    } catch {}
  }, [theme]);

  const handleToggleTheme = useCallback((e) => {
    const nextTheme = theme === 'dark' ? 'light' : 'dark';

    // Get origin coordinates from button or click position
    const rect = e?.currentTarget?.getBoundingClientRect?.();
    const x = rect ? rect.left + rect.width / 2 : (e?.clientX ?? window.innerWidth / 2);
    const y = rect ? rect.top + rect.height / 2 : (e?.clientY ?? 0);

    // Furthest distance to screen corner
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );

    // Native circular View Transition
    if (typeof document.startViewTransition === 'function') {
      const transition = document.startViewTransition(() => {
        flushSync(() => {
          setTheme(nextTheme);
        });
        document.documentElement.setAttribute('data-theme', nextTheme);
      });

      transition.ready.then(() => {
        document.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${endRadius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: 480,
            easing: 'ease-in-out',
            pseudoElement: '::view-transition-new(root)',
          }
        );
      });
      return;
    }

    // Fallback expanding circular ripple overlay for older browsers
    const overlay = document.createElement('div');
    overlay.className = 'theme-transition-ripple';
    overlay.style.backgroundColor = nextTheme === 'dark' ? '#0C0B0A' : '#F0DFC9';
    overlay.style.clipPath = `circle(0px at ${x}px ${y}px)`;
    document.body.appendChild(overlay);

    const anim = overlay.animate(
      [
        { clipPath: `circle(0px at ${x}px ${y}px)` },
        { clipPath: `circle(${endRadius}px at ${x}px ${y}px)` },
      ],
      {
        duration: 450,
        easing: 'ease-in-out',
      }
    );

    anim.onfinish = () => {
      setTheme(nextTheme);
      document.documentElement.setAttribute('data-theme', nextTheme);
      overlay.style.opacity = '0';
      overlay.style.transition = 'opacity 0.15s ease';
      setTimeout(() => overlay.remove(), 150);
    };
  }, [theme]);


  const [roomId, setRoomId] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  const [users, setUsers] = useState([]);
  const [isConnected, setIsConnected] = useState(false);
  const [controlMode, setControlMode] = useState('co-op');
  const [roomMovieName, setRoomMovieName] = useState('');
  const [ratingStatus, setRatingStatus] = useState('hidden'); // 'hidden' | 'popup' | 'deferred' | 'submitted'
  const [ratingMovieTitle, setRatingMovieTitle] = useState('');

  // Retro Cinema Transition State
  const [transitionData, setTransitionData] = useState(null);
  const [isTransitionComplete, setIsTransitionComplete] = useState(false);

  const [messages, setMessages] = useState([]);
  const [reactions, setReactions] = useState([]);

  const [myFileInfo, setMyFileInfo] = useState(null);
  const [partnerFileInfo, setPartnerFileInfo] = useState(null);
  const [isMismatchDismissed, setIsMismatchDismissed] = useState(false);

  const [currentVideoTime, setCurrentVideoTime] = useState(0);
  const [remoteAction, setRemoteAction] = useState(null);
  const [drift, setDrift] = useState(0);
  const [isResyncing, setIsResyncing] = useState(false);

  const [isChatCollapsed, setIsChatCollapsed] = useState(false);
  const [isInfoModalOpen, setIsInfoModalOpen] = useState(false);
  const [showBrowserWarning, setShowBrowserWarning] = useState(() => {
    try {
      if (sessionStorage.getItem('meowvie-browser-warn-dismissed') === '1') return false;
    } catch (_) {}
    return !isGoogleChrome();
  });
  const [toasts, setToasts] = useState([]);
  const [insecureContextNotice, setInsecureContextNotice] = useState(null);

  // Walkie-Talkie State
  const [activeSpeakers, setActiveSpeakers] = useState(new Set());
  const [peerStreams, setPeerStreams] = useState({}); // { userId: stream }
  const [voiceMode, setVoiceMode] = useState('ptt');
  const [isOpenMicActive, setIsOpenMicActive] = useState(false);
  const isMicActiveRef = useRef(false);
  const voiceModeRef = useRef(voiceMode);
  const isOpenMicActiveRef = useRef(isOpenMicActive);

  useEffect(() => { voiceModeRef.current = voiceMode; }, [voiceMode]);
  useEffect(() => { isOpenMicActiveRef.current = isOpenMicActive; }, [isOpenMicActive]);
  useEffect(() => {
    return () => {
      syncEngine.cleanupVoiceChat();
    };
  }, []);

  const videoRef = useRef(null);
  const changeVideoTriggerRef = useRef(null);
  const driftHandlerRef = useRef(null);
  const currentUserRef = useRef(null);
  const usersRef = useRef([]);
  const resyncTimerRef = useRef(null);

  useEffect(() => { currentUserRef.current = currentUser; }, [currentUser]);
  useEffect(() => { usersRef.current = users; }, [users]);

  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const isDocFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      const isWindowFs = (
        window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
        (window.innerWidth >= window.screen.width - 2 && window.innerHeight >= window.screen.height - 2)
      );
      setIsFullscreen(isDocFs || isWindowFs);
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    window.addEventListener('resize', handleFullscreenChange);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      window.removeEventListener('resize', handleFullscreenChange);
    };
  }, []);

  const toastTimersRef = useRef(new Map());

  const dismissToast = useCallback((id) => {
    if (toastTimersRef.current.has(id)) {
      clearTimeout(toastTimersRef.current.get(id));
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback((msg, options = {}) => {
    const category = typeof options === 'string' ? options : options.category || (
      typeof msg === 'string' && (msg.includes('seeked to') || msg.includes('jumped to')) ? 'seek' :
      typeof msg === 'string' && (msg.includes('paused') || msg.includes('resumed playback')) ? 'playback' :
      undefined
    );
    const duration = (typeof options === 'object' && options.duration) || (category === 'seek' ? 2200 : 2800);
    const id = Date.now() + Math.random();

    setToasts((prev) => {
      // 1. If this notification has a category (e.g., 'seek' or 'playback'), remove any existing notification of the same category immediately
      let filtered = category
        ? prev.filter((t) => {
            if (t.category === category) {
              if (toastTimersRef.current.has(t.id)) {
                clearTimeout(toastTimersRef.current.get(t.id));
                toastTimersRef.current.delete(t.id);
              }
              return false;
            }
            return true;
          })
        : prev;

      // 2. Limit total notifications on screen: at most 3 visible.
      // When a new notification arrives, older ones are dismissed so it stays within limit.
      const MAX_TOASTS = 3;
      if (filtered.length >= MAX_TOASTS) {
        const dropCount = filtered.length - (MAX_TOASTS - 1);
        const toDrop = filtered.slice(0, dropCount);
        toDrop.forEach((t) => {
          if (toastTimersRef.current.has(t.id)) {
            clearTimeout(toastTimersRef.current.get(t.id));
            toastTimersRef.current.delete(t.id);
          }
        });
        filtered = filtered.slice(dropCount);
      }

      return [...filtered, { id, text: msg, category }];
    });

    const timer = setTimeout(() => {
      dismissToast(id);
    }, duration);

    toastTimersRef.current.set(id, timer);
  }, [dismissToast]);

  useEffect(() => {
    return () => {
      toastTimersRef.current.forEach((timer) => clearTimeout(timer));
      toastTimersRef.current.clear();
    };
  }, []);

  // Check URL parameter on first mount (?room=xyz)
  const initialRoomQuery = new URLSearchParams(window.location.search).get('room') || '';

  // Setup Sync Engine callbacks
  useEffect(() => {
    syncEngine.setCallbacks({
      onConnect: () => {
        setIsConnected(true);
      },
      onDisconnect: () => {
        setIsConnected(false);
        showToast('Disconnected from server. Reconnecting...');
      },
      onPresenceUpdate: (updatedUsers, count) => {
        setUsers(updatedUsers || []);
        const myUser = updatedUsers?.find((u) => u.id === syncEngine.socket?.id);
        if (myUser) {
          setCurrentUser((prev) => (prev ? { ...prev, ...myUser } : myUser));
        }
        // Find partner's file info if available
        const partner = updatedUsers?.find((u) => u.id !== syncEngine.socket?.id);
        if (partner && partner.fileInfo) {
          setPartnerFileInfo(partner.fileInfo);
        } else if (!partner) {
          setPartnerFileInfo(null);
        }
      },
      onUserJoined: (user) => {
        showToast(`${user.username} joined the room! 🎉`);
        setMessages((prev) => [
          ...prev,
          {
            id: `sys_${Date.now()}`,
            sender: 'System',
            text: `${user.username} entered the room`,
            timestamp: Date.now(),
          },
        ]);
      },
      onUserLeft: (data) => {
        showToast(`${data.username} left the room`);
        setPeerStreams(prev => {
          const next = { ...prev };
          delete next[data.userId];
          return next;
        });
        setActiveSpeakers(prev => {
          const next = new Set(prev);
          next.delete(data.userId);
          return next;
        });
        setMessages((prev) => [
          ...prev,
          {
            id: `sys_${Date.now()}`,
            sender: 'System',
            text: `${data.username} left the room`,
            timestamp: Date.now(),
          },
        ]);
      },
      onVideoAction: (action) => {
        const stamped = action.actionId
          ? action
          : { ...action, actionId: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };
        setRemoteAction(stamped);
        const name = action.senderName || 'Partner';
        const formatted = formatTime(action.time);
        if (action.isResync) {
          showToast(`🔄 Synced with ${name} at ${formatted}`, { category: 'seek', duration: 2200 });
        } else if (action.type === 'play') {
          showToast(`${name} resumed playback`, { category: 'playback' });
        } else if (action.type === 'pause') {
          showToast(`${name} paused at ${formatted}`, { category: 'playback' });
        } else if (action.type === 'seek') {
          showToast(`${name} seeked to ${formatted}`, { category: 'seek', duration: 2200 });
        } else {
          showToast(`${name} updated playback at ${formatted}`);
        }
      },
      onHeartbeat: (data) => {
        const video = videoRef.current;
        if (!video || (!video.currentSrc && !video.src) || !data?.hasVideo) return;

        const localTime = video.currentTime;
        const currentDiff = localTime - data.time;
        setDrift(currentDiff);

        // Single-authority lock: prevent two viewers from ping-pong chasing each other!
        // Guests follow the host's clock; if no host has a video loaded, peers follow the smallest socketId.
        const myUser = currentUserRef.current;
        const amHost = Boolean(myUser?.isHost);
        const hostUser = usersRef.current.find((u) => u.isHost);
        const hostHasVideo = Boolean(hostUser?.fileInfo);
        const shouldFollow =
          !amHost && (data.isHost || (!hostHasVideo && syncEngine.socket?.id > data.senderId));

        if (shouldFollow && data.playing && !video.paused && driftHandlerRef.current) {
          syncEngine.runProgrammaticUpdate(() => {
            driftHandlerRef.current(data.time, currentDiff);
          });
        }
      },
      onPartnerFileInfo: (data) => {
        setPartnerFileInfo(data.fileInfo);
        setIsMismatchDismissed(false);
        showToast(`${data.senderName} loaded: ${data.fileInfo.fileName}`);
      },
      onChatMessage: (msg) => {
        setMessages((prev) => [...prev, msg]);
      },
      onReaction: (reaction) => {
        setReactions((prev) => [...prev, reaction]);
      },
      onControlModeChanged: (data) => {
        setControlMode(data.mode);
        showToast(`Control mode switched to ${data.mode === 'host-only' ? 'Host Only' : 'Co-op'}`);
      },
      onMovieNameUpdated: (data) => {
        const nextName = data?.movieName || '';
        setRoomMovieName(nextName);
        if (nextName) {
          setRatingMovieTitle(nextName);
          showToast(`🎬 Movie set to: ${nextName}`);
        } else {
          showToast('🎬 Movie title cleared');
        }
      },
      onActionRejected: (data) => {
        showToast(`⚠️ ${data.reason || 'Action rejected'}`);
      },
      onVoiceStart: (senderId) => {
        setActiveSpeakers(prev => new Set([...prev, senderId]));
      },
      onVoiceEnd: (senderId) => {
        setActiveSpeakers(prev => {
          const next = new Set(prev);
          next.delete(senderId);
          return next;
        });
      },
      onVoiceStream: (senderId, stream) => {
        setPeerStreams(prev => ({ ...prev, [senderId]: stream }));
      },
      onVoiceNotice: (notice) => {
        if (notice.type === 'unsupported_context') {
          setInsecureContextNotice(notice.httpsUrl);
        } else if (notice.type === 'permission_denied') {
          showToast('Microphone permission was denied by browser settings.');
        }
      },
      onResyncNotice: (msg) => {
        setIsResyncing(false);
        if (resyncTimerRef.current) {
          clearTimeout(resyncTimerRef.current);
          resyncTimerRef.current = null;
        }
        if (msg) showToast(`🔄 ${msg}`);
      },
      onResyncApplied: () => {
        setIsResyncing(false);
        if (resyncTimerRef.current) {
          clearTimeout(resyncTimerRef.current);
          resyncTimerRef.current = null;
        }
      },
    });

    // Provide local state on peer resync request (only if a video is actually loaded)
    syncEngine.onLocalStateRequested = () => {
      const v = videoRef.current;
      if (!v || (!v.currentSrc && !v.src) || v.readyState === 0) return null;
      return {
        time: v.currentTime,
        playing: !v.paused,
      };
    };

    // Global user gesture listener to silently pre-unlock Web Audio API & film AudioContext
    const unlockAudio = () => {
      syncEngine.resumeAudio();
      unlockFilmAudioContext();
    };
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('click', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });
    window.addEventListener('touchstart', unlockAudio, { passive: true });

    return () => {
      if (resyncTimerRef.current) clearTimeout(resyncTimerRef.current);
      window.removeEventListener('pointerdown', unlockAudio);
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
    };
  }, [showToast]);

  // Walkie-Talkie 'M' Key handling
  useEffect(() => {
    const handleKeyDown = async (e) => {
      if (e.repeat) return; // Ignore hold repetition
      const tag = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA'].includes(tag) || document.activeElement?.isContentEditable) {
        return;
      }
      
      if ((e.key === 'Control' || e.code === 'ControlLeft' || e.code === 'ControlRight') && roomId) {
        e.preventDefault();
        
        if (voiceModeRef.current === 'ptt') {
          handlePttStart();
        } else if (voiceModeRef.current === 'open') {
          // Toggle Open Mic state
          const nextState = !isOpenMicActiveRef.current;
          try {
            if (nextState) {
              if (!syncEngine.localAudioStream) {
                await syncEngine.acquireLocalMedia();
              }
              const ok = await syncEngine.setMicEnabled(true);
              if (ok) {
                setActiveSpeakers(prev => new Set([...prev, 'local']));
                setIsOpenMicActive(true);
              } else {
                showToast('Microphone not available.');
              }
            } else {
              syncEngine.setMicEnabled(false);
              setActiveSpeakers(prev => { const next = new Set(prev); next.delete('local'); return next; });
              setIsOpenMicActive(false);
            }
          } catch(err) {
            showToast('Microphone access required.');
          }
        }
      }
    };

    const handleKeyUp = (e) => {
      const tag = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA'].includes(tag) || document.activeElement?.isContentEditable) {
        return;
      }

      if (e.key === 'Control' || e.code === 'ControlLeft' || e.code === 'ControlRight') {
        e.preventDefault();
        if (voiceModeRef.current === 'ptt') {
          handlePttEnd();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [roomId, users, showToast]);

  // Voice Chat UI Handlers
  const handlePttStart = useCallback(async () => {
    if (!roomId) return;
    if (voiceModeRef.current !== 'ptt') return;
    if (!isMicActiveRef.current) {
      if (!syncEngine.hasMediaDeviceSupport()) {
        const switchUrl = syncEngine.getHttpsSwitchUrl();
        setInsecureContextNotice(switchUrl);
        showToast('🔒 Microphone requires HTTPS on network devices.');
        return;
      }

      isMicActiveRef.current = true;
      try {
        if (!syncEngine.localAudioStream) {
          await syncEngine.acquireLocalMedia();
        }
        // User may have released Ctrl/button while browser permission prompt was open
        if (!isMicActiveRef.current) return;
        const ok = await syncEngine.setMicEnabled(true);
        if (ok) {
          if (!isMicActiveRef.current) {
            syncEngine.setMicEnabled(false);
            return;
          }
          setActiveSpeakers(prev => new Set([...prev, 'local']));
        } else {
          showToast('Microphone access required to speak.');
          isMicActiveRef.current = false;
        }
      } catch (err) {
        showToast('Microphone access required for voice chat.');
        isMicActiveRef.current = false;
      }
    }
  }, [roomId, showToast]);

  const handlePttEnd = useCallback(() => {
    if (voiceModeRef.current !== 'ptt') return;
    if (isMicActiveRef.current) {
      isMicActiveRef.current = false;
      syncEngine.setMicEnabled(false);
      setActiveSpeakers(prev => {
        const next = new Set(prev);
        next.delete('local');
        return next;
      });
    }
  }, []);

  const handleToggleVoiceMode = () => {
    setVoiceMode(prev => prev === 'ptt' ? 'open' : 'ptt');
    if (isMicActiveRef.current || isOpenMicActive) {
      syncEngine.setMicEnabled(false);
      isMicActiveRef.current = false;
      setIsOpenMicActive(false);
      setActiveSpeakers(prev => { const next = new Set(prev); next.delete('local'); return next; });
    }
  };

  const handleSetVoiceMode = (mode) => {
    if (mode === voiceMode) return;
    setVoiceMode(mode);
    if (isMicActiveRef.current || isOpenMicActive) {
      syncEngine.setMicEnabled(false);
      isMicActiveRef.current = false;
      setIsOpenMicActive(false);
      setActiveSpeakers(prev => { const next = new Set(prev); next.delete('local'); return next; });
    }
  };

  const handleToggleMic = async () => {
    if (voiceMode === 'ptt') return; // Mic button only toggles in Open Mic mode
    const nextState = !isOpenMicActive;
    try {
      if (nextState) {
        if (!syncEngine.hasMediaDeviceSupport()) {
          const switchUrl = syncEngine.getHttpsSwitchUrl();
          setInsecureContextNotice(switchUrl);
          showToast('🔒 Microphone requires HTTPS on network devices.');
          return;
        }

        if (!syncEngine.localAudioStream) {
          await syncEngine.acquireLocalMedia();
        }
        const ok = await syncEngine.setMicEnabled(true);
        if (ok) {
          setActiveSpeakers(prev => new Set([...prev, 'local']));
          setIsOpenMicActive(true);
        } else {
          showToast('Microphone not available.');
        }
      } else {
        syncEngine.setMicEnabled(false);
        setActiveSpeakers(prev => { const next = new Set(prev); next.delete('local'); return next; });
        setIsOpenMicActive(false);
      }
    } catch(err) {
      showToast('Microphone access required.');
    }
  };

  // Join Room Handler
  const handleJoinRoom = async (targetRoomId, username, initialMode = null, movieName = null) => {
    try {
      // Pre-unlock film & voice AudioContexts during the real Create/Join Room click gesture
      unlockFilmAudioContext();
      syncEngine.resumeAudio();
      const response = await syncEngine.joinRoom(targetRoomId, username, initialMode, movieName);
      setRoomId(response.roomId);
      setCurrentUser(response.currentUser);
      setUsers(response.users);
      setControlMode(response.mode);
      setRoomMovieName(response.movieName || '');
      setRatingStatus('hidden');
      setRatingMovieTitle('');
      if (response.messages) setMessages(response.messages);

      // Trigger Retro Cinema Curtain Transition
      setTransitionData({
        roomId: response.roomId,
        username: response.currentUser?.username || username,
        isHost: !!response.currentUser?.isHost,
        movieName: response.movieName || '',
      });

      // Update URL query without reload
      const newUrl = `${window.location.pathname}?room=${response.roomId}`;
      window.history.pushState({ path: newUrl }, '', newUrl);

      // Start periodic heartbeat (every 2s, includes whether a video is loaded)
      syncEngine.startHeartbeat(() => {
        const v = videoRef.current;
        if (!v || (!v.currentSrc && !v.src)) return null;
        return {
          time: v.currentTime,
          playing: !v.paused,
          hasVideo: v.readyState > 0,
        };
      });

      // Check if context is insecure on LAN, and alert user with switch link
      if (!syncEngine.isSecureContext() && !syncEngine.hasMediaDeviceSupport()) {
        setInsecureContextNotice(syncEngine.getHttpsSwitchUrl());
      }

      // Initialize voice chat connection with users in the room (lazy mic avoids Bluetooth A2DP->HFP audio drop in PTT mode!)
      syncEngine.initVoiceChat(response.users, { eagerMic: voiceModeRef.current === 'open' }).catch(err => {
        console.warn('Voice chat initialization notice:', err);
      });

      showToast(`Joined room: ${response.roomId.toUpperCase()}`);
    } catch (err) {
      console.error('Join room failed:', err);
      showToast(`Error joining room: ${err.message}`);
      throw err;
    }
  };

  // Local Playback Action (user clicks play/pause/scrubs)
  const handleLocalPlaybackAction = (type, time) => {
    syncEngine.emitVideoAction(type, time);
  };

  // Local Video Metadata Loaded (user loads file)
  const handleLocalMetadataLoaded = (fileInfo) => {
    setMyFileInfo(fileInfo);
    syncEngine.sendFileMetadata(fileInfo.fileName, fileInfo.duration, fileInfo.fileSize);
  };

  // Send Chat Message (optionally carrying a movie rating card)
  const handleSendMessage = (text, rating = null) => {
    syncEngine.sendChatMessage(text, currentVideoTime, rating);
  };

  // Send Reaction
  const handleSendReaction = (emoji) => {
    syncEngine.sendReaction(emoji);
  };

  // Seek Video to specific timestamp
  const handleSeekToTime = (time) => {
    if (videoRef.current) {
      videoRef.current.currentTime = time;
      syncEngine.emitVideoAction('seek', time);
    }
  };

  // Toggle Host / Co-op mode
  const handleToggleControlMode = (mode) => {
    syncEngine.setControlMode(mode);
  };

  // Manual Resync
  const partnerPresent = users.some((u) => u.id !== currentUser?.id);
  const handleManualResync = () => {
    if (!partnerPresent) {
      showToast('Waiting for your partner to join the room before resyncing.');
      return;
    }
    setIsResyncing(true);
    if (resyncTimerRef.current) clearTimeout(resyncTimerRef.current);
    resyncTimerRef.current = setTimeout(() => {
      setIsResyncing(false);
      resyncTimerRef.current = null;
    }, 1800);
    showToast('🔄 Syncing playback with partner...');
    syncEngine.requestResync();
  };

  const isHost = currentUser?.isHost;

  return (
    <div className="app-container">
      {/* Full App Asset Preloader (Google Fonts, Brand Logos, 12 Falling Emoji Heads) */}
      {showPreloader && (
        <AppPreloader
          onReady={() => setIsAppReady(true)}
          onLoaded={() => setShowPreloader(false)}
        />
      )}

      {/* Main App Layout - Only mounted once every font, logo, and falling head image is 100% loaded */}
      {isAppReady && (
        <>
          {/* Top Navigation Bar */}
          <Header
            roomId={roomId}
            movieName={roomMovieName}
            onUpdateMovieName={(name) => syncEngine.setMovieName(name)}
            users={users}
            currentUser={currentUser}
            usersCount={users.length}
            isConnected={isConnected}
            controlMode={controlMode}
            isHost={isHost}
            onToggleControlMode={handleToggleControlMode}
            onShowToast={showToast}
            onOpenInfo={() => setIsInfoModalOpen(true)}
            onChangeVideo={() => changeVideoTriggerRef.current?.()}
            voiceMode={voiceMode}
            isOpenMicActive={isOpenMicActive}
            isSpeaking={activeSpeakers.has('local')}
            activeSpeakers={activeSpeakers}
            onToggleVoiceMode={handleToggleVoiceMode}
            onSetVoiceMode={handleSetVoiceMode}
            onToggleMic={handleToggleMic}
            onPttStart={handlePttStart}
            onPttEnd={handlePttEnd}
            className={transitionData ? 'cinema-header-enter' : ''}
            theme={theme}
            onToggleTheme={handleToggleTheme}
          />

          {/* Main Cinema Workspace */}
          <main className={`main-workspace ${transitionData ? 'cinema-workspace-enter' : ''}`}>
            <section className="cinema-stage">
              {/* File Mismatch Warning Banner */}
              {!isMismatchDismissed && (
                <FileMismatchModal
                  myFileInfo={myFileInfo}
                  partnerFileInfo={partnerFileInfo}
                  onDismiss={() => setIsMismatchDismissed(true)}
                />
              )}

              {/* Video Player */}
              <VideoPlayer
                videoRefExternal={videoRef}
                onPlaybackAction={handleLocalPlaybackAction}
                onMetadataLoaded={handleLocalMetadataLoaded}
                onTimeUpdate={setCurrentVideoTime}
                remoteAction={remoteAction}
                reactions={reactions}
                onShowToast={showToast}
                messages={messages}
                currentUser={currentUser}
                isHost={isHost}
                controlMode={controlMode}
                onToggleControlMode={handleToggleControlMode}
                onRegisterChangeVideoTrigger={(fn) => { changeVideoTriggerRef.current = fn; }}
                onRegisterDriftHandler={(fn) => { driftHandlerRef.current = fn; }}
                onSendMessage={handleSendMessage}
                onSendReaction={handleSendReaction}
                onSeekToTime={handleSeekToTime}
                onManualResync={handleManualResync}
                isResyncing={isResyncing}
                partnerPresent={partnerPresent}
                roomId={roomId}
                roomMovieName={roomMovieName}
                onRatingReset={() => {
                  setRatingStatus('hidden');
                  setRatingMovieTitle('');
                }}
                onRatingPrompt={(title) => {
                  if (title) setRatingMovieTitle(title);
                  setRatingStatus('popup');
                }}
                onRatingDismiss={() => setRatingStatus('deferred')}
                onRatingSubmitted={() => setRatingStatus('submitted')}
                toasts={toasts}
                onDismissToast={dismissToast}
                onFullscreenChange={setIsFullscreen}
                activeSpeakers={activeSpeakers}
                users={users}
              />

              {/* Sync Status & Resync Controls Bar */}
              <SyncStatusBar
                isConnected={isConnected}
                drift={drift}
                partnerFileInfo={partnerFileInfo}
                myFileInfo={myFileInfo}
                partnerPresent={partnerPresent}
                onManualResync={handleManualResync}
                isResyncing={isResyncing}
                onChangeVideo={() => changeVideoTriggerRef.current?.()}
              />
            </section>

            {/* Live Chat Sidebar */}
            <ChatPanel
              messages={messages}
              currentUser={currentUser}
              currentVideoTime={currentVideoTime}
              onSendMessage={handleSendMessage}
              onSendReaction={handleSendReaction}
              onSeekToTime={handleSeekToTime}
              showDeferredRating={ratingStatus === 'deferred'}
              ratingMovieTitle={ratingMovieTitle || roomMovieName || myFileInfo?.fileName || 'this movie'}
              onSubmitRating={({ score, movieTitle, comment }) => {
                handleSendMessage(comment || '', { score, movieTitle });
                setRatingStatus('submitted');
                showToast(`⭐ Rated ${movieTitle} ${score.toFixed(1)}/5!`);
              }}
              isCollapsed={isChatCollapsed}
              onToggleCollapse={() => setIsChatCollapsed(!isChatCollapsed)}
            />
          </main>

          {/* Initial Entry Room Modal */}
          {(!roomId || !isTransitionComplete) && (
            <RoomModal
              initialRoomId={initialRoomQuery}
              onJoinRoom={handleJoinRoom}
              onOpenInfo={() => setIsInfoModalOpen(true)}
              isLeaving={!!transitionData}
            />
          )}

          {/* Retro Cinema Premiere Curtain & Projector Transition */}
          {transitionData && (
            <CinemaTransition
              roomId={transitionData.roomId}
              username={transitionData.username}
              isHost={transitionData.isHost}
              movieName={transitionData.movieName}
              onComplete={() => {
                setIsTransitionComplete(true);
                setTransitionData(null);
              }}
            />
          )}

      {/* How It Works Info Modal */}
      <InfoModal
        isOpen={isInfoModalOpen}
        onClose={() => setIsInfoModalOpen(false)}
      />

      {/* Non-Chrome Browser Warning Modal */}
      <BrowserWarningModal
        isOpen={showBrowserWarning}
        onEnterAnyway={() => {
          try {
            sessionStorage.setItem('meowvie-browser-warn-dismissed', '1');
          } catch (_) {}
          setShowBrowserWarning(false);
        }}
      />

      {/* Render Remote Audio Streams */}
      {Object.entries(peerStreams).map(([userId, stream]) => (
        <RemoteAudio key={userId} userId={userId} stream={stream} />
      ))}

      {/* Insecure Context (HTTP on LAN) Voice Chat Notice */}
      {insecureContextNotice && (
        <div className="insecure-context-banner" role="alert">
          <div className="insecure-context-content">
            <span className="insecure-icon">🎙️</span>
            <div className="insecure-text">
              <strong>Microphone Notice:</strong> Browsers block microphone access on local network IPs over HTTP. To speak with your partner from this laptop, switch to the secure HTTPS link.
            </div>
            <div className="insecure-actions">
              <button
                className="btn-switch-https"
                onClick={() => { window.location.href = insecureContextNotice; }}
              >
                Switch to Secure Mode (HTTPS) ➜
              </button>
              <button
                className="btn-dismiss-notice"
                onClick={() => setInsecureContextNotice(null)}
                title="Dismiss notice"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notifications (Standard non-fullscreen view; fullscreen toasts render inside VideoPlayer) */}
      {!isFullscreen && (
        <div className="toast-container" aria-live="polite">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className="toast"
              onClick={() => dismissToast(toast.id)}
              title="Click to dismiss"
            >
              <span>{toast.text}</span>
            </div>
          ))}
        </div>
      )}
        </>
      )}
    </div>
  );
}
