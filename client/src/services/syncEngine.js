import { io } from 'socket.io-client';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun4.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

class SyncEngine {
  constructor() {
    this.socket = null;
    this.roomId = null;
    this.currentUser = null;
    this.isApplyingRemoteAction = false;
    this.heartbeatTimer = null;
    this.lastKnownDrift = 0;
    this.iceServers = ICE_SERVERS;
    
    // WebRTC properties
    this.peers = new Map(); // targetId -> RTCPeerConnection
    this.pendingIceCandidates = new Map(); // targetId -> Array<candidate>
    this.makingOffer = new Map(); // targetId -> boolean
    this.ignoreOffer = new Map(); // targetId -> boolean
    this.localAudioStream = null;
    this.isVoiceChatStarted = false;
    this.hasMicPermission = false;

    // Dual-Engine Voice Audio properties (WebRTC P2P primary + RTP-verified Socket.IO Relay fallback)
    this.isMicActive = false;
    this.micActivatedAt = 0;
    this.captureCtx = null;
    this.playbackCtx = null;
    this.mediaSource = null;
    this.processorNode = null;
    this.dummyGain = null;
    this._isRelayCapturing = false;
    this.peerNextPlayTime = {};
    this.activeRtcAudioReceivers = new Set();
    this.peerRtcHealth = new Map(); // targetId -> { inBytes, inAt, outBytes, outAt, forceRelay }
    this._healthTimer = null;
    this._hasConnectedOnce = false;
    this._lastJoinMeta = null;

    this.callbacks = {
      onConnect: () => {},
      onDisconnect: () => {},
      onPresenceUpdate: () => {},
      onUserJoined: () => {},
      onUserLeft: () => {},
      onVideoAction: () => {},
      onHeartbeat: () => {},
      onDrift: () => {},
      onChatMessage: () => {},
      onReaction: () => {},
      onPartnerFileInfo: () => {},
      onControlModeChanged: () => {},
      onMovieNameUpdated: () => {},
      onActionRejected: () => {},
      onVoiceStart: () => {},
      onVoiceEnd: () => {},
      onVoiceStream: () => {},
      onVoiceNotice: () => {},
      onResyncNotice: () => {},
      onResyncApplied: () => {},
    };
    this._resyncRequestedAt = 0;
    this._pendingResyncMap = new Map(); // requestId -> sentPerfMs
    this._halfRttSec = 0;
    this._pingTimer = null;
  }

  init(serverUrl = '') {
    if (this.socket) return;

    // Fetch dynamic ICE servers from server (for Render & NAT traversal)
    fetch('/api/ice-servers')
      .then((res) => res.json())
      .then((data) => {
        if (data.iceServers && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          this.iceServers = data.iceServers;
          console.log(`[SyncEngine] 🌐 Loaded ${this.iceServers.length} ICE servers for WebRTC`);
        }
      })
      .catch((err) => {
        console.warn('[SyncEngine] Could not fetch server ICE config, using defaults:', err.message);
      });

    // Use current origin or default port 3001 in dev
    const targetUrl = serverUrl || (window.location.port === '5173' ? 'http://localhost:3001' : window.location.origin);

    this.socket = io(targetUrl, {
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
    });

    if (typeof window !== 'undefined') {
      window.__meowvieVoiceDiag = async () => this.getVoiceDiagnostics();
    }

    this.socket.on('connect', () => {
      console.log('⚡ Socket connected:', this.socket.id);
      const isReconnect = this._hasConnectedOnce;
      this._hasConnectedOnce = true;

      // Clear stale PeerConnections from any prior socket session on reconnect
      if (this.peers.size > 0) {
        for (const [, pc] of this.peers.entries()) {
          try { pc.close(); } catch (_) {}
        }
        this.peers.clear();
        this.pendingIceCandidates.clear();
        this.makingOffer.clear();
        this.ignoreOffer.clear();
        this.activeRtcAudioReceivers.clear();
        this.peerRtcHealth.clear();
        this.peerNextPlayTime = {};
      }
      this.callbacks.onConnect(this.socket.id);
      this.measureRtt();
      if (this._pingTimer) clearInterval(this._pingTimer);
      this._pingTimer = setInterval(() => this.measureRtt(), 10000);

      // Rejoin the room & rebuild voice peers seamlessly after a transient network blip
      if (isReconnect && this._lastJoinMeta && this.roomId) {
        const { username, mode, movieName } = this._lastJoinMeta;
        this.socket.emit('join_room', { roomId: this.roomId, username, mode, movieName: movieName || undefined }, (res) => {
          if (res && !res.error) {
            this.currentUser = res.currentUser;
            this.callbacks.onPresenceUpdate(res.users, res.count ?? res.users?.length ?? 1);
            if (this.isVoiceChatStarted && Array.isArray(res.users)) {
              for (const user of res.users) {
                if (user.id !== this.socket.id) {
                  this._ensurePeerConnection(user.id);
                }
              }
            }
          }
        });
      }
    });

    this.socket.on('sync_pong', ({ clientSentAt } = {}) => {
      if (typeof clientSentAt === 'number') {
        const rttMs = Math.max(0, performance.now() - clientSentAt);
        const sampleHalfSec = Math.min(0.6, rttMs / 2000);
        // Light EMA smoothing for stable latency compensation
        this._halfRttSec = this._halfRttSec > 0
          ? this._halfRttSec * 0.65 + sampleHalfSec * 0.35
          : sampleHalfSec;
      }
    });

    this.socket.on('disconnect', () => {
      console.log('⚡ Socket disconnected');
      if (this._pingTimer) {
        clearInterval(this._pingTimer);
        this._pingTimer = null;
      }
      this.callbacks.onDisconnect();
    });

    this.socket.on('presence_update', (data) => {
      this.callbacks.onPresenceUpdate(data.users, data.count);
    });

    this.socket.on('user_joined', (data) => {
      console.log('⚡ User joined room:', data.user);
      if (this.isVoiceChatStarted && data.user.id !== this.socket.id) {
        this._ensurePeerConnection(data.user.id);
      }
      this.callbacks.onUserJoined(data.user);
    });

    this.socket.on('user_left', (data) => {
      this._removePeerConnection(data.userId);
      this.callbacks.onUserLeft(data);
    });

    this.socket.on('video_action', (data) => {
      this.callbacks.onVideoAction(data);
    });

    this.socket.on('partner_heartbeat', (data) => {
      const compensatedTime = data?.playing
        ? Math.max(0, (Number(data.time) || 0) + (this._halfRttSec || 0))
        : Math.max(0, Number(data?.time) || 0);
      this.callbacks.onHeartbeat({
        ...data,
        time: compensatedTime,
        halfRttSec: this._halfRttSec || 0,
      });
    });

    this.socket.on('partner_file_info', (data) => {
      this.callbacks.onPartnerFileInfo(data);
    });

    this.socket.on('resync_requested_by_peer', (data) => {
      // Reply with active playback state, or signal if this peer hasn't loaded a video yet
      if (this.onLocalStateRequested) {
        const state = this.onLocalStateRequested();
        if (state) {
          this.socket.emit('resync_broadcast_state', {
            roomId: this.roomId,
            targetUserId: data.requesterId,
            requestId: data.requestId,
            time: state.time,
            playing: state.playing,
          });
        } else {
          this.socket.emit('resync_broadcast_state', {
            roomId: this.roomId,
            targetUserId: data.requesterId,
            requestId: data.requestId,
            noVideo: true,
          });
        }
      }
    });

    this.socket.on('resync_apply_state', (data) => {
      const reqId = data?.requestId;
      const sentAt = (reqId && this._pendingResyncMap.get(reqId)) || this._resyncRequestedAt || 0;
      if (reqId) this._pendingResyncMap.delete(reqId);
      this._resyncRequestedAt = 0;

      if (data?.solo) {
        this.callbacks.onResyncApplied({ solo: true });
        this.callbacks.onResyncNotice('Waiting for your partner to join the room before resyncing.');
        return;
      }

      if (data?.noVideo) {
        this.callbacks.onResyncApplied({ noVideo: true });
        this.callbacks.onResyncNotice('Partner has not loaded a video file yet.');
        return;
      }

      const rttHalfSec = (sentAt && data.playing)
        ? Math.min(0.75, Math.max(0, (performance.now() - sentAt) / 2000))
        : (data.playing ? (this._halfRttSec || 0) : 0);
      const targetTime = Math.max(0, (Number(data.time) || 0) + rttHalfSec);
      const actionId = `resync_${reqId || Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      this.callbacks.onResyncApplied({ time: targetTime, playing: Boolean(data.playing), fromName: data.fromName });
      this.callbacks.onVideoAction({
        type: data.playing ? 'play' : 'pause',
        time: targetTime,
        isResync: true,
        actionId,
        senderName: data.fromName || 'Partner',
      });
    });

    this.socket.on('chat_message', (msg) => {
      this.callbacks.onChatMessage(msg);
    });

    this.socket.on('reaction', (reaction) => {
      this.callbacks.onReaction(reaction);
    });

    this.socket.on('control_mode_changed', (data) => {
      this.callbacks.onControlModeChanged(data);
    });

    this.socket.on('movie_name_updated', (data) => {
      this.callbacks.onMovieNameUpdated(data);
    });

    this.socket.on('action_rejected', (data) => {
      this.callbacks.onActionRejected(data);
    });

    // WebRTC Signaling (W3C Perfect Negotiation + guaranteed single sendrecv audio transceiver)
    this.socket.on('webrtc_offer', async ({ senderId, offer }) => {
      console.log(`[SyncEngine] 📩 Received webrtc_offer from ${senderId}`);
      try {
        let pc = this.peers.get(senderId);
        if (!pc) {
          pc = this._createPeerConnection(senderId, false);
        }

        const polite = Boolean(this.socket && this.socket.id > senderId);
        const offerCollision =
          offer.type === 'offer' &&
          (this.makingOffer.get(senderId) || pc.signalingState !== 'stable');
        const ignoring = !polite && offerCollision;
        this.ignoreOffer.set(senderId, ignoring);
        if (ignoring) {
          console.log(`[SyncEngine] Ignoring colliding offer from ${senderId} (impolite peer)`);
          return;
        }

        if (offerCollision) {
          await pc.setLocalDescription({ type: 'rollback' });
        }
        await pc.setRemoteDescription(new RTCSessionDescription(offer));

        // Reuse the offer-created audio transceiver (never create a duplicate unassociated transceiver!)
        await this._syncAudioTransceiverOnPeer(pc, { forceSendRecv: true });

        await this._flushIceCandidates(senderId, pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.socket.emit('webrtc_answer', { targetId: senderId, answer: pc.localDescription });
        console.log(`[SyncEngine] 📤 Sent webrtc_answer to ${senderId}`);
      } catch (err) {
        console.error(`[SyncEngine] Error handling offer from ${senderId}:`, err);
      }
    });

    this.socket.on('webrtc_answer', async ({ senderId, answer }) => {
      console.log(`[SyncEngine] 📩 Received webrtc_answer from ${senderId}`);
      try {
        const pc = this.peers.get(senderId);
        if (pc && pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(new RTCSessionDescription(answer));
          await this._flushIceCandidates(senderId, pc);
        }
      } catch (err) {
        console.error(`[SyncEngine] Error handling answer from ${senderId}:`, err);
      }
    });

    this.socket.on('webrtc_ice_candidate', async ({ senderId, candidate }) => {
      try {
        if (this.ignoreOffer.get(senderId)) return;
        const pc = this.peers.get(senderId);
        if (pc && pc.remoteDescription && pc.remoteDescription.type) {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } else {
          if (!this.pendingIceCandidates.has(senderId)) {
            this.pendingIceCandidates.set(senderId, []);
          }
          this.pendingIceCandidates.get(senderId).push(candidate);
        }
      } catch (err) {
        if (!this.ignoreOffer.get(senderId)) {
          console.warn(`[SyncEngine] Error adding ICE candidate from ${senderId}:`, err);
        }
      }
    });

    this.socket.on('voice_start', ({ senderId }) => {
      const h = this._getPeerHealth(senderId);
      h.remoteSpeakingSince = Date.now();
      this.callbacks.onVoiceStart(senderId);
    });

    this.socket.on('voice_end', ({ senderId }) => {
      const h = this._getPeerHealth(senderId);
      h.remoteSpeakingSince = 0;
      this.callbacks.onVoiceEnd(senderId);
    });

    this.socket.on('voice_relay_needed', ({ senderId, needed }) => {
      if (!senderId) return;
      const h = this._getPeerHealth(senderId);
      h.remoteNeedsRelay = Boolean(needed);
      this._syncRelayCaptureState();
    });

    // Dual-Engine: Socket.IO Voice Audio Chunk Relay
    // Only drop fallback chunks when REAL WebRTC inbound RTP audio bytes are flowing from that peer!
    this.socket.on('voice_audio_chunk', ({ senderId, chunk, sampleRate }) => {
      if (!this.socket || senderId === this.socket.id) return;

      if (this._isRtcInboundFlowing(senderId)) {
        // Reset fallback playhead so stale timestamps never accumulate an echo tail
        delete this.peerNextPlayTime[senderId];
        return;
      }

      this._playVoiceChunk(senderId, chunk, sampleRate);
    });
  }

  setCallbacks(cbs) {
    this.callbacks = { ...this.callbacks, ...cbs };
  }

  joinRoom(roomId, username, mode = null, movieName = null) {
    return new Promise((resolve, reject) => {
      if (!this.socket) this.init();

      this.roomId = roomId.trim().toLowerCase();
      const cleanMovieName = typeof movieName === 'string' && movieName.trim() ? movieName.trim() : null;
      this._lastJoinMeta = { username, mode, movieName: cleanMovieName };
      this.socket.emit('join_room', { roomId: this.roomId, username, mode, movieName: cleanMovieName || undefined }, (response) => {
        if (response && response.error) {
          reject(new Error(response.error));
        } else {
          this.currentUser = response.currentUser;
          resolve(response);
        }
      });
    });
  }

  emitVideoAction(type, time) {
    if (!this.socket || !this.roomId || this.isApplyingRemoteAction) return;

    this.socket.emit('video_action', {
      roomId: this.roomId,
      type,
      time: Math.max(0, Number(time) || 0),
    });
  }

  measureRtt() {
    if (!this.socket || !this.socket.connected) return;
    this.socket.emit('sync_ping', { clientSentAt: performance.now() });
  }

  startHeartbeat(getTimeAndPlayState) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.socket || !this.roomId) return;
      const state = getTimeAndPlayState();
      if (state) {
        this.socket.emit('video_heartbeat', {
          roomId: this.roomId,
          time: state.time,
          playing: state.playing,
          hasVideo: state.hasVideo !== false,
        });
      }
    }, 2000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  sendChatMessage(text, timecode = null, rating = null) {
    const safeText = typeof text === 'string' ? text : '';
    if (!this.socket || !this.roomId || (!safeText.trim() && !rating)) return;
    this.socket.emit('chat_message', {
      roomId: this.roomId,
      text: safeText,
      timecode,
      rating: rating || undefined,
    });
  }

  sendReaction(emoji) {
    if (!this.socket || !this.roomId) return;
    this.socket.emit('reaction', {
      roomId: this.roomId,
      emoji,
    });
  }

  sendFileMetadata(fileName, duration, fileSize) {
    if (!this.socket || !this.roomId) return;
    this.socket.emit('file_metadata', {
      roomId: this.roomId,
      fileName,
      duration,
      fileSize,
    });
  }

  requestResync() {
    if (!this.socket || !this.roomId) return null;
    const requestId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = performance.now();
    this._resyncRequestedAt = now;
    this._pendingResyncMap.set(requestId, now);
    // Prune stale entries older than 10s
    for (const [id, ts] of this._pendingResyncMap.entries()) {
      if (now - ts > 10000) this._pendingResyncMap.delete(id);
    }
    this.socket.emit('resync_request', { roomId: this.roomId, requestId });
    return requestId;
  }

  setControlMode(mode) {
    if (!this.socket || !this.roomId) return;
    this.socket.emit('set_control_mode', { roomId: this.roomId, mode });
  }

  setMovieName(movieName) {
    if (!this.socket || !this.roomId) return;
    this.socket.emit('set_movie_name', { roomId: this.roomId, movieName });
  }

  // Guard to prevent local DOM video events from triggering remote emit loops
  runProgrammaticUpdate(actionFn) {
    this.isApplyingRemoteAction = true;
    try {
      actionFn();
    } finally {
      setTimeout(() => {
        this.isApplyingRemoteAction = false;
      }, 350);
    }
  }

  // Context Security & Media Support Helpers
  isSecureContext() {
    return Boolean(
      window.isSecureContext ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    );
  }

  hasMediaDeviceSupport() {
    return Boolean(
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
    );
  }

  getHttpsSwitchUrl() {
    const currentPort = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
    const httpsPort = currentPort === '3001' ? '3002' : (currentPort === '80' || !currentPort ? '3002' : '3002');
    return `https://${window.location.hostname}:${httpsPort}${window.location.pathname}${window.location.search}`;
  }

  resumeAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx && (!this.playbackCtx || this.playbackCtx.state === 'closed')) {
        this.playbackCtx = new AudioCtx();
      }
    } catch (_) {}
    if (this.playbackCtx && (this.playbackCtx.state === 'suspended' || this.playbackCtx.state === 'interrupted')) {
      this.playbackCtx.resume().catch(() => {});
    }
    if (this.captureCtx && (this.captureCtx.state === 'suspended' || this.captureCtx.state === 'interrupted')) {
      this.captureCtx.resume().catch(() => {});
    }
  }

  // --- Voice Chat & Audio Streaming Methods ---

  _findAssociatedAudioTransceiver(pc) {
    const transceivers = pc && typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
    // Prefer an already-negotiated (mid !== null) non-stopped audio transceiver so we never attach to an orphan!
    const isAudio = (t) =>
      t.receiver?.track?.kind === 'audio' ||
      t.sender?.track?.kind === 'audio' ||
      (!t.sender?.track && !t.receiver?.track);
    return (
      transceivers.find((t) => !t.stopped && t.mid !== null && isAudio(t)) ||
      transceivers.find((t) => !t.stopped && isAudio(t)) ||
      null
    );
  }

  async _syncAudioTransceiverOnPeer(pc, { forceSendRecv = false } = {}) {
    const audioTrack = this.localAudioStream?.getAudioTracks().find((t) => t.readyState === 'live') || null;
    const tx = this._findAssociatedAudioTransceiver(pc);
    if (tx) {
      if (audioTrack && tx.sender.track !== audioTrack) {
        await tx.sender.replaceTrack(audioTrack);
      }
      if ((forceSendRecv || audioTrack) && tx.direction !== 'sendrecv') {
        tx.direction = 'sendrecv';
      }
      return tx;
    }
    if (audioTrack) {
      pc.addTrack(audioTrack, this.localAudioStream);
      return this._findAssociatedAudioTransceiver(pc);
    }
    return null;
  }

  async _sendOfferToPeer(targetId, pc, { iceRestart = false } = {}) {
    if (!this.socket || !pc || pc.signalingState !== 'stable') return;
    this.makingOffer.set(targetId, true);
    try {
      const offer = await pc.createOffer({
        offerToReceiveAudio: true,
        ...(iceRestart ? { iceRestart: true } : {}),
      });
      if (pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);
      if (this.socket && pc.localDescription) {
        this.socket.emit('webrtc_offer', { targetId, offer: pc.localDescription });
        console.log(`[SyncEngine] 📤 Sent webrtc_offer to ${targetId}`);
      }
    } catch (err) {
      console.error(`[SyncEngine] Error creating offer for ${targetId}:`, err);
    } finally {
      this.makingOffer.set(targetId, false);
    }
  }

  async acquireLocalMedia() {
    // Re-acquire cleanly if a previous mic track ended (e.g. headset unplugged/reconnected)
    if (this.localAudioStream) {
      const hasLiveTrack = this.localAudioStream.getAudioTracks().some((t) => t.readyState === 'live');
      if (hasLiveTrack) return this.localAudioStream;
      this.localAudioStream = null;
    }

    // Check secure context and getUserMedia support
    if (!this.hasMediaDeviceSupport()) {
      const isSecure = this.isSecureContext();
      console.warn(`[SyncEngine] Microphone is not available. Secure context: ${isSecure}`);
      this.hasMicPermission = false;
      this.callbacks.onVoiceNotice({
        type: 'unsupported_context',
        isSecure,
        httpsUrl: this.getHttpsSwitchUrl(),
      });
      return null;
    }

    try {
      this.localAudioStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      // Start muted until user explicitly speaks
      this.localAudioStream.getAudioTracks().forEach(track => {
        track.enabled = false;
      });
      this.hasMicPermission = true;

      // Only start Socket.IO relay capture if a peer lacks live WebRTC audio
      this._syncRelayCaptureState();

      // Attach live mic track onto the single negotiated audio transceiver on every peer
      const audioTrack = this.localAudioStream.getAudioTracks()[0];
      if (audioTrack) {
        for (const [targetId, pc] of this.peers.entries()) {
          const tx = this._findAssociatedAudioTransceiver(pc);
          let needsRenegotiation = false;

          if (tx) {
            await tx.sender.replaceTrack(audioTrack);
            if (tx.direction !== 'sendrecv') {
              tx.direction = 'sendrecv';
              needsRenegotiation = true;
            }
            // Also renegotiate if currentDirection is null (unassociated) or recvonly/inactive!
            if (
              tx.mid === null ||
              (tx.currentDirection !== 'sendrecv' && tx.currentDirection !== 'sendonly')
            ) {
              needsRenegotiation = true;
            }
          } else {
            pc.addTrack(audioTrack, this.localAudioStream);
            needsRenegotiation = true;
          }

          if (needsRenegotiation && pc.signalingState === 'stable') {
            await this._sendOfferToPeer(targetId, pc);
          }
        }
      }
      return this.localAudioStream;
    } catch (err) {
      console.warn('[SyncEngine] Microphone permission not granted or unavailable:', err);
      this.hasMicPermission = false;
      this.callbacks.onVoiceNotice({
        type: 'permission_denied',
        error: err.message,
      });
      return null;
    }
  }

  async initVoiceChat(existingUsers = [], { eagerMic = false } = {}) {
    if (!this.socket) return;
    this.isVoiceChatStarted = true;

    // Avoid grabbing the microphone on room join in Push-To-Talk mode:
    // eager getUserMedia switches Bluetooth headsets from A2DP stereo to HFP mono
    // or triggers OS communication ducking, silently cutting film audio!
    if (eagerMic) {
      await this.acquireLocalMedia();
    }

    // Connect to all existing users in the room using sendrecv audio transceivers
    // so remote voices are heard immediately even before local mic is pressed.
    for (const user of existingUsers) {
      if (user.id !== this.socket.id) {
        this._ensurePeerConnection(user.id);
      }
    }
  }

  _ensurePeerConnection(targetId) {
    if (this.peers.has(targetId)) return this.peers.get(targetId);
    // Deterministic initiator: lexicographically smaller socket ID initiates to avoid glare
    const isInitiator = !this.socket ? false : this.socket.id < targetId;
    return this._createPeerConnection(targetId, isInitiator);
  }

  async setMicEnabled(enabled) {
    this.resumeAudio();

    if (!this.localAudioStream && enabled) {
      // Lazy-acquire mic on user action if not already acquired
      await this.acquireLocalMedia();
    }

    if (!this.localAudioStream) {
      console.warn('[SyncEngine] Cannot toggle mic: localAudioStream is not active');
      if (!this.hasMediaDeviceSupport()) {
        this.callbacks.onVoiceNotice({
          type: 'unsupported_context',
          isSecure: this.isSecureContext(),
          httpsUrl: this.getHttpsSwitchUrl(),
        });
      }
      return false;
    }

    this.isMicActive = Boolean(enabled);
    if (enabled) {
      this.micActivatedAt = Date.now();
    }
    this.localAudioStream.getAudioTracks().forEach(track => {
      track.enabled = Boolean(enabled);
    });

    if (enabled) {
      this._ensureHealthMonitor();
      this._pollRtcHealth();
    }
    this._syncRelayCaptureState();

    console.log(`[SyncEngine] 🎤 Microphone ${enabled ? 'ENABLED' : 'MUTED'}`);

    if (this.socket && this.roomId) {
      this.socket.emit(enabled ? 'voice_start' : 'voice_end', { roomId: this.roomId });
    }
    return true;
  }

  _getPeerHealth(targetId) {
    let h = this.peerRtcHealth.get(targetId);
    if (!h) {
      h = { inBytes: 0, inAt: 0, outBytes: 0, outAt: 0, forceRelay: false, remoteSpeakingSince: 0, remoteNeedsRelay: false, sentNeedRelay: null };
      this.peerRtcHealth.set(targetId, h);
    }
    return h;
  }

  _isRtcInboundFlowing(senderId) {
    const pc = this.peers.get(senderId);
    if (!pc) return false;
    const rtcUp =
      pc.connectionState === 'connected' ||
      pc.iceConnectionState === 'connected' ||
      pc.iceConnectionState === 'completed';
    if (!rtcUp) return false;
    const h = this.peerRtcHealth.get(senderId);
    return Boolean(h && h.inBytes > 0 && Date.now() - h.inAt < 3500);
  }

  _ensureHealthMonitor() {
    if (this._healthTimer) return;
    this._healthTimer = setInterval(() => {
      this._pollRtcHealth();
    }, 1000);
  }

  async _pollRtcHealth() {
    if (this.peers.size === 0) {
      if (this._healthTimer) {
        clearInterval(this._healthTimer);
        this._healthTimer = null;
      }
      return;
    }
    const now = Date.now();
    for (const [targetId, pc] of this.peers.entries()) {
      if (!pc || typeof pc.getStats !== 'function') continue;
      try {
        const stats = await pc.getStats();
        let inBytes = 0;
        let outBytes = 0;
        stats.forEach((s) => {
          if (s.type === 'inbound-rtp' && s.kind === 'audio') inBytes += s.bytesReceived || 0;
          if (s.type === 'outbound-rtp' && s.kind === 'audio') outBytes += s.bytesSent || 0;
        });

        const h = this._getPeerHealth(targetId);
        if (inBytes > h.inBytes) {
          h.inBytes = inBytes;
          h.inAt = now;
          if (h.sentNeedRelay !== false && this.socket) {
            h.sentNeedRelay = false;
            this.socket.emit('voice_relay_needed', { targetId, needed: false });
          }
        } else if (
          h.remoteSpeakingSince > 0 &&
          now - Math.max(h.remoteSpeakingSince, h.inAt) > 1400 &&
          h.sentNeedRelay !== true &&
          this.socket
        ) {
          // Partner is actively speaking yet we received 0 new WebRTC audio bytes -> ask partner to send relay!
          h.sentNeedRelay = true;
          this.socket.emit('voice_relay_needed', { targetId, needed: true });
        }
        if (outBytes > h.outBytes) {
          h.outBytes = outBytes;
          h.outAt = now;
          h.forceRelay = false;
        } else if (this.isMicActive && now - Math.max(this.micActivatedAt, h.outAt) > 1200) {
          // Mic has been live >1.2s yet WebRTC outbound bytes aren't advancing -> turn on relay fallback!
          h.forceRelay = true;
        }
      } catch (_) {}
    }
    this._syncRelayCaptureState();
  }

  async getVoiceDiagnostics() {
    const peers = {};
    for (const [id, pc] of this.peers.entries()) {
      const stats = { outBytes: 0, outPkts: 0, inBytes: 0, inPkts: 0, audioEnergy: 0, candPair: null };
      try {
        const st = await pc.getStats();
        st.forEach((s) => {
          if (s.type === 'outbound-rtp' && s.kind === 'audio') {
            stats.outBytes += s.bytesSent || 0;
            stats.outPkts += s.packetsSent || 0;
          }
          if (s.type === 'inbound-rtp' && s.kind === 'audio') {
            stats.inBytes += s.bytesReceived || 0;
            stats.inPkts += s.packetsReceived || 0;
            stats.audioEnergy += s.totalAudioEnergy || 0;
          }
          if (s.type === 'candidate-pair' && s.nominated) {
            stats.candPair = { state: s.state, bytesSent: s.bytesSent, bytesReceived: s.bytesReceived };
          }
        });
      } catch (_) {}
      peers[id] = {
        connState: pc.connectionState,
        iceState: pc.iceConnectionState,
        sigState: pc.signalingState,
        transceivers: pc.getTransceivers?.().map((t) => ({
          mid: t.mid,
          dir: t.direction,
          cur: t.currentDirection,
          txEnabled: t.sender.track?.enabled,
          txReady: t.sender.track?.readyState,
          rxMuted: t.receiver.track?.muted,
          rxReady: t.receiver.track?.readyState,
        })) || [],
        health: this.peerRtcHealth.get(id) || null,
        stats,
      };
    }
    return {
      socketId: this.socket?.id || null,
      roomId: this.roomId,
      isMicActive: this.isMicActive,
      relayCapturing: this._isRelayCapturing,
      hasLocalStream: Boolean(this.localAudioStream),
      localTracks: this.localAudioStream?.getAudioTracks().map((t) => ({
        enabled: t.enabled,
        muted: t.muted,
        readyState: t.readyState,
        label: t.label,
      })) || [],
      playbackCtxState: this.playbackCtx?.state || null,
      peers,
      audioEls: typeof document !== 'undefined'
        ? [...document.querySelectorAll('audio')].map((a) => ({
            paused: a.paused,
            muted: a.muted,
            vol: a.volume,
            readyState: a.readyState,
            tracks: a.srcObject?.getAudioTracks().map((t) => ({
              enabled: t.enabled,
              muted: t.muted,
              readyState: t.readyState,
            })) || [],
          }))
        : [],
    };
  }

  _hasLiveRemoteAudioReceiver(pc) {
    if (!pc || typeof pc.getTransceivers !== 'function') return false;
    return pc.getTransceivers().some(
      (t) =>
        !t.stopped &&
        t.receiver?.track?.kind === 'audio' &&
        t.receiver.track.readyState === 'live' &&
        (t.currentDirection === 'sendrecv' || t.currentDirection === 'recvonly')
    );
  }

  _needsSocketRelayFallback() {
    if (this.peers.size === 0) return false;
    for (const [targetId, pc] of this.peers.entries()) {
      const rtcUp =
        pc.connectionState === 'connected' ||
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed';
      const h = this.peerRtcHealth.get(targetId);
      if (!rtcUp || h?.forceRelay || h?.remoteNeedsRelay) return true;
    }
    return false;
  }

  _syncRelayCaptureState() {
    if (this.isMicActive && this._needsSocketRelayFallback()) {
      this._startVoiceStreaming();
    } else {
      this._stopVoiceStreaming();
    }
  }

  _stopVoiceStreaming() {
    if (!this._isRelayCapturing) return;
    this._isRelayCapturing = false;
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try { this.processorNode.disconnect(); } catch (_) {}
      this.processorNode = null;
    }
    if (this.mediaSource) {
      try { this.mediaSource.disconnect(); } catch (_) {}
      this.mediaSource = null;
    }
    if (this.dummyGain) {
      try { this.dummyGain.disconnect(); } catch (_) {}
      this.dummyGain = null;
    }
  }

  _startVoiceStreaming() {
    if (this._isRelayCapturing || !this.localAudioStream) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.captureCtx || this.captureCtx.state === 'closed') {
        this.captureCtx = new AudioCtx();
      }
      if (this.captureCtx.state === 'suspended') {
        this.captureCtx.resume().catch(() => {});
      }

      this.mediaSource = this.captureCtx.createMediaStreamSource(this.localAudioStream);
      // 2048 samples at ~48kHz gives ~42ms audio frames for fallback relay transmission
      this.processorNode = this.captureCtx.createScriptProcessor(2048, 1, 1);

      this.dummyGain = this.captureCtx.createGain();
      this.dummyGain.gain.value = 0;

      this.processorNode.onaudioprocess = (e) => {
        if (!this.isMicActive || !this.socket || !this.roomId || !this._needsSocketRelayFallback()) return;
        const channelData = e.inputBuffer.getChannelData(0);
        const len = channelData.length;

        // Convert Float32 (-1..1) to Int16 PCM for 50% payload compression and zero overhead
        let peak = 0;
        const pcmData = new Int16Array(len);
        for (let i = 0; i < len; i++) {
          const s = Math.max(-1, Math.min(1, channelData[i]));
          pcmData[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
          const abs = Math.abs(s);
          if (abs > peak) peak = abs;
        }

        // Noise gate: only send when actual voice/sound is present (> 0.004)
        if (peak > 0.004) {
          this.socket.emit('voice_audio_chunk', {
            roomId: this.roomId,
            chunk: pcmData.buffer,
            sampleRate: this.captureCtx.sampleRate || 48000,
          });
        }
      };

      this.mediaSource.connect(this.processorNode);
      this.processorNode.connect(this.dummyGain);
      this.dummyGain.connect(this.captureCtx.destination);
      this._isRelayCapturing = true;
      console.log('[SyncEngine] 🎙️ Fallback audio chunk relay capture started');
    } catch (err) {
      console.warn('[SyncEngine] Voice streaming capture warning:', err);
    }
  }

  _playVoiceChunk(senderId, chunk, sampleRate) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.playbackCtx || this.playbackCtx.state === 'closed') {
        this.playbackCtx = new AudioCtx();
      }
      if (this.playbackCtx.state === 'suspended') {
        this.playbackCtx.resume().catch(() => {});
      }

      let int16;
      if (chunk instanceof ArrayBuffer) {
        int16 = new Int16Array(chunk);
      } else if (ArrayBuffer.isView(chunk)) {
        const copy = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
        int16 = new Int16Array(copy);
      } else {
        return;
      }
      if (int16.length === 0) return;

      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / (int16[i] < 0 ? 0x8000 : 0x7FFF);
      }

      const effectiveRate = sampleRate || this.playbackCtx.sampleRate || 48000;
      const audioBuffer = this.playbackCtx.createBuffer(1, float32.length, effectiveRate);
      audioBuffer.copyToChannel(float32, 0);

      const source = this.playbackCtx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.playbackCtx.destination);

      const now = this.playbackCtx.currentTime;
      // Clamp jitter drift so fallback audio never builds up a delayed echo tail
      if (
        !this.peerNextPlayTime[senderId] ||
        this.peerNextPlayTime[senderId] < now ||
        this.peerNextPlayTime[senderId] - now > 0.16
      ) {
        this.peerNextPlayTime[senderId] = now + 0.025;
      }

      source.start(this.peerNextPlayTime[senderId]);
      this.peerNextPlayTime[senderId] += audioBuffer.duration;
    } catch (err) {
      console.warn('[SyncEngine] Error playing voice chunk:', err);
    }
  }

  _createPeerConnection(targetId, isInitiator) {
    if (this.peers.has(targetId)) return this.peers.get(targetId);

    console.log(`[SyncEngine] 🛠️ Creating PeerConnection with ${targetId} (initiator: ${isInitiator})`);
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers || ICE_SERVERS,
      iceCandidatePoolSize: 10,
    });

    pc.onicecandidate = (event) => {
      if (event.candidate && this.socket) {
        this.socket.emit('webrtc_ice_candidate', { targetId, candidate: event.candidate });
      }
    };

    pc.ontrack = (event) => {
      console.log(`[SyncEngine] 🎧 Received remote audio track from ${targetId}`, event);
      const stream = (event.streams && event.streams[0]) || new MediaStream([event.track]);
      
      const audioTrack = event.track;
      if (audioTrack) {
        // Mark receiver active immediately; do NOT delete on transient silence/DTX onmute so fallback relay never echoes over WebRTC
        this.activeRtcAudioReceivers.add(targetId);
        audioTrack.onunmute = () => {
          this.activeRtcAudioReceivers.add(targetId);
          this._syncRelayCaptureState();
        };
        audioTrack.onended = () => {
          this.activeRtcAudioReceivers.delete(targetId);
          this._syncRelayCaptureState();
        };
      }

      this._syncRelayCaptureState();
      this.callbacks.onVoiceStream(targetId, stream);
    };

    pc.onconnectionstatechange = () => {
      console.log(`[SyncEngine] 📡 Peer ${targetId} connectionState: ${pc.connectionState}`);
      if (pc.connectionState === 'connected') {
        console.log(`[SyncEngine] 🎉 WebRTC Audio Connected with peer ${targetId}!`);
        this._syncRelayCaptureState();
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.activeRtcAudioReceivers.delete(targetId);
        this._syncRelayCaptureState();
        if (pc.connectionState === 'failed') {
          console.warn(`[SyncEngine] Peer connection failed with ${targetId}, attempting ICE restart...`);
          if (typeof pc.restartIce === 'function') {
            pc.restartIce();
          }
          this._sendOfferToPeer(targetId, pc, { iceRestart: true });
        }
      } else if (pc.connectionState === 'disconnected') {
        this._syncRelayCaptureState();
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log(`[SyncEngine] 🧊 Peer ${targetId} iceConnectionState: ${pc.iceConnectionState}`);
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        this._syncRelayCaptureState();
      } else if (pc.iceConnectionState === 'failed') {
        this.activeRtcAudioReceivers.delete(targetId);
        this._syncRelayCaptureState();
        console.warn(`[SyncEngine] ⚠️ ICE connection failed for ${targetId}, restarting ICE...`);
        if (typeof pc.restartIce === 'function') {
          pc.restartIce();
        }
        this._sendOfferToPeer(targetId, pc, { iceRestart: true });
      }
    };

    // IMPORTANT (Unified Plan):
    // Only the INITIATOR adds an audio transceiver before creating the offer.
    // The ANSWERER must NOT call addTransceiver()/addTrack() before setRemoteDescription(offer),
    // otherwise Chromium creates a duplicate orphaned (mid: null) transceiver and sends recvonly
    // in the answer, breaking two-way audio in one random direction!
    // The answerer reuses the offer-created m-line via _syncAudioTransceiverOnPeer() right after setRemoteDescription().
    if (isInitiator) {
      if (this.localAudioStream && this.localAudioStream.getAudioTracks().some((t) => t.readyState === 'live')) {
        this.localAudioStream.getAudioTracks().forEach((track) => {
          pc.addTrack(track, this.localAudioStream);
        });
      } else {
        try {
          pc.addTransceiver('audio', { direction: 'sendrecv' });
        } catch (err) {
          console.warn('[SyncEngine] addTransceiver error:', err);
        }
      }
    }

    this.peers.set(targetId, pc);
    this._ensureHealthMonitor();

    if (isInitiator) {
      this._sendOfferToPeer(targetId, pc);
    }

    return pc;
  }

  async _flushIceCandidates(targetId, pc) {
    const queue = this.pendingIceCandidates.get(targetId);
    if (queue && queue.length > 0) {
      console.log(`[SyncEngine] Flushing ${queue.length} queued ICE candidates for ${targetId}`);
      while (queue.length > 0) {
        const candidate = queue.shift();
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
          console.warn(`[SyncEngine] Error adding queued ICE candidate for ${targetId}:`, err);
        }
      }
    }
    this.pendingIceCandidates.delete(targetId);
  }

  _removePeerConnection(targetId) {
    const pc = this.peers.get(targetId);
    if (pc) {
      try {
        pc.close();
      } catch (err) {
        console.warn(err);
      }
      this.peers.delete(targetId);
    }
    this.activeRtcAudioReceivers.delete(targetId);
    this.peerRtcHealth.delete(targetId);
    delete this.peerNextPlayTime[targetId];
    this.pendingIceCandidates.delete(targetId);
    this.makingOffer.delete(targetId);
    this.ignoreOffer.delete(targetId);
    this._syncRelayCaptureState();
  }

  cleanupVoiceChat() {
    this.isVoiceChatStarted = false;
    this.isMicActive = false;
    this._isRelayCapturing = false;
    this.peerNextPlayTime = {};
    this.activeRtcAudioReceivers.clear();

    if (this.localAudioStream) {
      this.localAudioStream.getTracks().forEach(track => track.stop());
      this.localAudioStream = null;
    }
    if (this.processorNode) {
      try { this.processorNode.disconnect(); } catch (e) {}
      this.processorNode = null;
    }
    if (this.mediaSource) {
      try { this.mediaSource.disconnect(); } catch (e) {}
      this.mediaSource = null;
    }
    if (this.captureCtx) {
      try { this.captureCtx.close(); } catch (e) {}
      this.captureCtx = null;
    }
    if (this.playbackCtx) {
      try { this.playbackCtx.close(); } catch (e) {}
      this.playbackCtx = null;
    }
    for (const [targetId, pc] of this.peers.entries()) {
      try {
        pc.close();
      } catch (err) {
        console.warn(err);
      }
    }
    if (this._healthTimer) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
    this.peerRtcHealth.clear();
    this.peers.clear();
    this.pendingIceCandidates.clear();
    this.makingOffer.clear();
    this.ignoreOffer.clear();
    this.hasMicPermission = false;
  }
}

export const syncEngine = new SyncEngine();
