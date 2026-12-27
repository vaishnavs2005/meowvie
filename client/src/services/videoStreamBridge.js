/**
 * Isolated Partner Video Stream Bridge (WebRTC)
 * Used strictly when one viewer's browser cannot decode a local movie codec (e.g. H.265/HEVC on Windows Edge
 * without the HEVC extension), while the partner's laptop already plays it natively.
 * Uses completely separate RTCPeerConnections and Socket.IO events so voice calling is never affected.
 */

export class VideoStreamBridge {
  constructor() {
    this.socket = null;
    this.roomId = null;
    this.iceServers = [];
    this.outgoingPcs = new Map(); // requesterId -> RTCPeerConnection
    this.incomingPc = null;
    this.incomingFromId = null;
    this.pendingIncomingIce = [];
    this.getLocalVideoStream = null; // () => { stream, errReason }
    this.onRemoteStream = null; // (stream, fromId) => void
    this.onStreamUnavailable = null; // (reason) => void
    this.onStreamStopped = null; // () => void
    this._bound = false;
  }

  attach(socket, roomId, iceServers, handlers = {}) {
    this.roomId = roomId;
    this.iceServers = Array.isArray(iceServers) && iceServers.length > 0
      ? iceServers
      : [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
    this.getLocalVideoStream = handlers.getLocalVideoStream || this.getLocalVideoStream;
    this.onRemoteStream = handlers.onRemoteStream || this.onRemoteStream;
    this.onStreamUnavailable = handlers.onStreamUnavailable || this.onStreamUnavailable;
    this.onStreamStopped = handlers.onStreamStopped || this.onStreamStopped;

    if (!socket || (this.socket === socket && this._bound)) return;
    this.detachSocketListeners();
    this.socket = socket;

    this._onRequested = async ({ requesterId }) => {
      if (!requesterId || !this.getLocalVideoStream) return;
      const result = this.getLocalVideoStream();
      if (!result || !result.stream) {
        this.socket?.emit('video_stream_unavailable', {
          targetId: requesterId,
          reason: result?.reason || 'Partner has not loaded a playable video file yet.',
        });
        return;
      }
      await this._startSendingTo(requesterId, result.stream);
    };

    this._onUnavailable = ({ reason }) => {
      this.stopReceiving(false);
      this.onStreamUnavailable?.(reason || 'Partner video stream is unavailable.');
    };

    this._onOffer = async ({ senderId, offer }) => {
      if (!senderId || !offer) return;
      try {
        this.stopReceiving(false);
        const pc = new RTCPeerConnection({ iceServers: this.iceServers });
        this.incomingPc = pc;
        this.incomingFromId = senderId;
        this.pendingIncomingIce = [];

        pc.onicecandidate = (e) => {
          if (e.candidate && this.socket) {
            this.socket.emit('video_stream_ice', { targetId: senderId, candidate: e.candidate });
          }
        };
        pc.ontrack = (e) => {
          const stream = e.streams?.[0] || this._incomingStream || new MediaStream();
          if (!e.streams?.[0]) {
            this._incomingStream = stream;
            if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
          }
          this.onRemoteStream?.(stream, senderId);
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
            this.stopReceiving(false);
            this.onStreamStopped?.();
          }
        };

        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        while (this.pendingIncomingIce.length > 0) {
          const c = this.pendingIncomingIce.shift();
          try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.socket?.emit('video_stream_answer', { targetId: senderId, answer: pc.localDescription });
      } catch (err) {
        console.warn('[VideoStreamBridge] Offer handling failed:', err);
        this.stopReceiving(false);
        this.onStreamUnavailable?.('Could not start partner video stream.');
      }
    };

    this._onAnswer = async ({ senderId, answer }) => {
      const pc = this.outgoingPcs.get(senderId);
      if (!pc || pc.signalingState !== 'have-local-offer') return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
      } catch (err) {
        console.warn('[VideoStreamBridge] Answer handling failed:', err);
      }
    };

    this._onIce = async ({ senderId, candidate }) => {
      if (!candidate) return;
      const outPc = this.outgoingPcs.get(senderId);
      if (outPc && outPc.remoteDescription?.type) {
        try { await outPc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (_) {}
        return;
      }
      if (this.incomingFromId === senderId && this.incomingPc) {
        if (this.incomingPc.remoteDescription?.type) {
          try { await this.incomingPc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (_) {}
        } else {
          this.pendingIncomingIce.push(candidate);
        }
      }
    };

    this._onStopped = ({ senderId }) => {
      if (this.incomingFromId === senderId) {
        this.stopReceiving(false);
        this.onStreamStopped?.();
      }
      const outPc = this.outgoingPcs.get(senderId);
      if (outPc) {
        try { outPc.close(); } catch (_) {}
        this.outgoingPcs.delete(senderId);
      }
    };

    socket.on('video_stream_requested', this._onRequested);
    socket.on('video_stream_unavailable', this._onUnavailable);
    socket.on('video_stream_offer', this._onOffer);
    socket.on('video_stream_answer', this._onAnswer);
    socket.on('video_stream_ice', this._onIce);
    socket.on('video_stream_stopped', this._onStopped);
    this._bound = true;
  }

  async _startSendingTo(requesterId, stream) {
    const existing = this.outgoingPcs.get(requesterId);
    if (existing) {
      try { existing.close(); } catch (_) {}
      this.outgoingPcs.delete(requesterId);
    }
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.outgoingPcs.set(requesterId, pc);

    pc.onicecandidate = (e) => {
      if (e.candidate && this.socket) {
        this.socket.emit('video_stream_ice', { targetId: requesterId, candidate: e.candidate });
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        try { pc.close(); } catch (_) {}
        this.outgoingPcs.delete(requesterId);
      }
    };

    stream.getTracks().forEach((track) => {
      pc.addTrack(track, stream);
    });

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.socket?.emit('video_stream_offer', { targetId: requesterId, offer: pc.localDescription });
    } catch (err) {
      console.warn('[VideoStreamBridge] Failed to offer stream:', err);
      try { pc.close(); } catch (_) {}
      this.outgoingPcs.delete(requesterId);
      this.socket?.emit('video_stream_unavailable', {
        targetId: requesterId,
        reason: 'Could not capture partner video stream in this browser.',
      });
    }
  }

  requestPartnerStream() {
    if (!this.socket || !this.roomId) return false;
    this.socket.emit('video_stream_request', { roomId: this.roomId });
    return true;
  }

  stopReceiving(notify = true) {
    if (notify && this.socket && this.incomingFromId) {
      this.socket.emit('video_stream_stop', { targetId: this.incomingFromId });
    }
    if (this.incomingPc) {
      try { this.incomingPc.close(); } catch (_) {}
      this.incomingPc = null;
    }
    this._incomingStream = null;
    this.incomingFromId = null;
    this.pendingIncomingIce = [];
  }

  stopSending(notify = true) {
    for (const [id, pc] of this.outgoingPcs.entries()) {
      if (notify && this.socket) {
        this.socket.emit('video_stream_stop', { targetId: id });
      }
      try { pc.close(); } catch (_) {}
    }
    this.outgoingPcs.clear();
  }

  detachSocketListeners() {
    if (!this.socket || !this._bound) return;
    this.socket.off('video_stream_requested', this._onRequested);
    this.socket.off('video_stream_unavailable', this._onUnavailable);
    this.socket.off('video_stream_offer', this._onOffer);
    this.socket.off('video_stream_answer', this._onAnswer);
    this.socket.off('video_stream_ice', this._onIce);
    this.socket.off('video_stream_stopped', this._onStopped);
    this._bound = false;
  }

  destroy() {
    this.stopReceiving(false);
    this.stopSending(false);
    this.detachSocketListeners();
    this.socket = null;
  }
}

export const videoStreamBridge = new VideoStreamBridge();
