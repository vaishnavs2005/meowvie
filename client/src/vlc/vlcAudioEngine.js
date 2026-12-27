/**
 * VLC WebAudio Output & Grid-Cached Parallel Decoder Engine
 * Mirrors VLC audio_output (aout) + clock sync design:
 *  - Runs on a dedicated parallel WASM worker (vlcAudioWasmCore) so seeks never wait on video remuxing
 *  - Fixed 8-second aligned grid blocks + range lookup so +/-5s seeks are 0ms cache hits
 *  - Anti-restart guard + live video clock anchor eliminates A/V delay after cold seeks
 *  - Built-in VLC Volume Preamp (0% to 200% boost via Web Audio GainNode + limiter)
 */

import { vlcAudioWasmCore } from './vlcWasmCore.js';

const GRID_SECONDS = 8;
const SAMPLE_RATE = 48000;
const MAX_CACHED_CHUNKS = 32; // ~4.2 minutes around playhead

export class VlcAudioEngine {
  constructor() {
    this.ctx = null;
    this.gainNode = null;
    this.compressorNode = null;

    this.file = null;
    this.audioIndex = 0;
    this.duration = 0;
    this.enabled = false;

    this.volume = 1.0; // Supports 0.0 to 2.0 (200% VLC boost)
    this.muted = false;
    this.audioDelaySec = 0;

    // Live <video> playhead reader injected by VideoPlayer
    this.getLiveVideoTime = null;

    // Playback clock & scheduling state
    this.isPlaying = false;
    this.playbackRate = 1.0;
    this.generation = 0;
    this.activeSources = new Set();
    this.anchorCtxTime = 0;
    this.anchorMediaTime = 0;
    this.nextBlockIdx = 0;
    this.scheduledUntilMediaTime = 0;
    this.isPumping = false;
    this.awaitingSeekDecode = false;
    this.pendingSeekBaseTime = 0;

    // Grid-aligned chunk cache: blockIdx -> { blockIdx, startSec, endSec, duration, audioBuffer }
    this.chunkCache = new Map();
    this.inFlightDecodes = new Map();

    this.onStateChange = null;
    this._recoveringCtx = false;
    this._boundDeviceChange = () => {
      this.handleAudioDeviceChange();
    };
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', this._boundDeviceChange);
    }
  }

  setLiveVideoTimeProvider(fn) {
    this.getLiveVideoTime = fn;
  }

  ensureContext() {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      const ctx = new AudioCtx({ sampleRate: SAMPLE_RATE });
      this.ctx = ctx;

      this.compressorNode = ctx.createDynamicsCompressor();
      this.compressorNode.threshold.setValueAtTime(-3, ctx.currentTime);
      this.compressorNode.knee.setValueAtTime(12, ctx.currentTime);
      this.compressorNode.ratio.setValueAtTime(8, ctx.currentTime);
      this.compressorNode.attack.setValueAtTime(0.003, ctx.currentTime);
      this.compressorNode.release.setValueAtTime(0.15, ctx.currentTime);

      this.gainNode = ctx.createGain();
      this.applyGain();

      this.gainNode.connect(this.compressorNode);
      this.compressorNode.connect(ctx.destination);

      ctx.onstatechange = () => {
        if (this.ctx !== ctx) return;
        if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && this.enabled && this.isPlaying) {
          ctx.resume().catch(() => {});
        }
        this.notifyState();
      };
    }
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      this.ctx.resume().catch(() => {});
    }
    this.notifyState();
    return this.ctx;
  }

  notifyState() {
    if (!this.onStateChange) return;
    this.onStateChange({
      decoding: this.inFlightDecodes.size > 0,
      suspended: Boolean(this.ctx && this.ctx.state !== 'running'),
    });
  }

  setDuration(dur) {
    if (isFinite(dur) && dur > 0) {
      this.duration = dur;
    }
  }

  async ensureResumed() {
    const ctx = this.ensureContext();
    if (!ctx) return null;
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try {
        await ctx.resume();
      } catch (_) {}
    }
    this.notifyState();
    return ctx;
  }

  async handleAudioDeviceChange() {
    if (!this.enabled || !this.ctx || this._recoveringCtx) return;
    this._recoveringCtx = true;
    try {
      const wasPlaying = this.isPlaying;
      const resumeSec = this.getLiveVideoTime ? this.getLiveVideoTime() : this.getEstimatedMediaTime();

      if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
        await this.ctx.resume().catch(() => {});
      }

      // Rebuild AudioContext cleanly on hardware route switch (e.g. Bluetooth/mic activation) while keeping decoded PCM in cache!
      if (this.ctx.state !== 'running') {
        this.generation++;
        this.stopAllSources();
        this.isPumping = false;
        this.awaitingSeekDecode = false;
        for (const entry of this.chunkCache.values()) {
          entry.audioBuffer = null;
        }
        try {
          await this.ctx.close();
        } catch (_) {}
        this.ctx = null;
        this.gainNode = null;
        this.compressorNode = null;
        await this.ensureResumed();
        if (wasPlaying) {
          await this.startAt(resumeSec, 1.0);
        }
      } else if (wasPlaying && this.activeSources.size === 0 && !this.isPumping) {
        await this.startAt(resumeSec, 1.0);
      }
    } finally {
      this._recoveringCtx = false;
    }
  }

  applyGain() {
    if (!this.gainNode || !this.ctx) return;
    const target = this.muted ? 0 : Math.max(0, Math.min(2.0, this.volume));
    try {
      this.gainNode.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
    } catch (_) {
      this.gainNode.gain.value = target;
    }
  }

  setVolume(vol, muted) {
    this.volume = vol;
    this.muted = muted;
    this.applyGain();
  }

  setAudioDelay(delaySec) {
    this.audioDelaySec = delaySec;
  }

  configure({ file, audioIndex = 0, duration = 0, enabled = false }) {
    const trackChanged = this.file !== file || this.audioIndex !== audioIndex;
    this.file = file;
    this.audioIndex = audioIndex;
    this.duration = duration || 0;
    this.enabled = enabled;

    if (trackChanged) {
      this.generation++;
      this.stopAllSources();
      this.chunkCache.clear();
      this.inFlightDecodes.clear();
      this.nextBlockIdx = 0;
      this.scheduledUntilMediaTime = 0;
      this.awaitingSeekDecode = false;
    }

    if (!enabled) {
      this.pause();
    }
  }

  stopAllSources() {
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch (_) {}
    }
    this.activeSources.clear();
  }

  getCacheKey(blockIdx) {
    return `${this.audioIndex}:${blockIdx}`;
  }

  setCachedChunk(key, chunk) {
    if (this.chunkCache.has(key)) {
      this.chunkCache.delete(key);
    } else if (this.chunkCache.size >= MAX_CACHED_CHUNKS) {
      const oldestKey = this.chunkCache.keys().next().value;
      this.chunkCache.delete(oldestKey);
    }
    this.chunkCache.set(key, chunk);
  }

  findCachedBlockForTime(targetSec) {
    const blockIdx = Math.max(0, Math.floor(targetSec / GRID_SECONDS));
    const direct = this.chunkCache.get(this.getCacheKey(blockIdx));
    if (direct && targetSec >= direct.startSec - 0.02 && targetSec < direct.endSec - 0.08) {
      return direct;
    }
    // Also scan nearby blocks in case of slight frame duration rounding
    for (const candidate of [blockIdx - 1, blockIdx + 1]) {
      if (candidate < 0) continue;
      const hit = this.chunkCache.get(this.getCacheKey(candidate));
      if (hit && targetSec >= hit.startSec - 0.02 && targetSec < hit.endSec - 0.08) {
        return hit;
      }
    }
    return null;
  }

  async fetchGridBlock(blockIdx, trackGen = this.generation) {
    if (!this.file || blockIdx < 0) return null;
    const startSec = blockIdx * GRID_SECONDS;
    if (this.duration > 0 && startSec >= this.duration - 0.05) {
      return null;
    }

    const key = this.getCacheKey(blockIdx);
    if (this.chunkCache.has(key)) {
      const hit = this.chunkCache.get(key);
      this.setCachedChunk(key, hit);
      return hit;
    }

    if (this.inFlightDecodes.has(key)) {
      const pending = await this.inFlightDecodes.get(key);
      if (pending) return pending;
      // If a prior generation's decode returned null, fall through to fresh decode for the active playhead
    }

    const trackIdentity = `${this.file.name}:${this.audioIndex}`;
    const promise = (async () => {
      this.notifyState();
      try {
        const decoded = await vlcAudioWasmCore.decodeAudioSegment(
          this.file,
          this.audioIndex,
          startSec,
          GRID_SECONDS,
          SAMPLE_RATE,
          () => {
            if (!this.enabled || `${this.file?.name}:${this.audioIndex}` !== trackIdentity) return true;
            // Cancel only if playhead seeked far away (> 24s) from this block
            if (this.isPlaying && Math.abs(startSec - this.pendingSeekBaseTime) > GRID_SECONDS * 3 && trackGen < this.generation) {
              return true;
            }
            return false;
          }
        );
        if (!decoded || decoded.frames === 0) {
          return null;
        }

        const ctx = this.ensureContext();
        let audioBuffer = null;
        if (ctx) {
          audioBuffer = ctx.createBuffer(2, decoded.frames, decoded.sampleRate);
          audioBuffer.copyToChannel(decoded.left, 0);
          audioBuffer.copyToChannel(decoded.right, 1);
        }

        const entry = {
          blockIdx,
          startSec,
          duration: decoded.duration,
          endSec: startSec + decoded.duration,
          audioBuffer,
          left: decoded.left,
          right: decoded.right,
          sampleRate: decoded.sampleRate,
          frames: decoded.frames,
        };
        this.setCachedChunk(key, entry);
        return entry;
      } finally {
        this.inFlightDecodes.delete(key);
        this.notifyState();
      }
    })();

    this.inFlightDecodes.set(key, promise);
    return promise;
  }

  /**
   * Pre-warm block at given timestamp (e.g. during ProjectorStartupOverlay)
   */
  async fetchChunk(startSec) {
    const blockIdx = Math.max(0, Math.floor(startSec / GRID_SECONDS));
    return this.fetchGridBlock(blockIdx, this.generation);
  }

  /**
   * Synchronize audio playback at exact media timestamp and playbackRate.
   * Deduplicates rapid duplicate calls for the same seek target so decodes aren't canceled mid-flight.
   */
  async startAt(mediaTimeSec, playbackRate = 1.0) {
    if (!this.enabled || !this.file) return;
    const ctx = await this.ensureResumed();
    if (!ctx) return;

    const targetStart = Math.max(0, mediaTimeSec + this.audioDelaySec);

    // If an in-flight decode is already resolving for basically this exact seek target, do NOT cancel it!
    if (
      this.isPlaying &&
      this.awaitingSeekDecode &&
      Math.abs(targetStart - this.pendingSeekBaseTime) < 0.35
    ) {
      return;
    }

    const myGen = ++this.generation;
    this.stopAllSources();
    this.isPlaying = true;
    this.playbackRate = playbackRate || 1.0;
    this.isPumping = false;
    this.pendingSeekBaseTime = targetStart;
    this.awaitingSeekDecode = !this.findCachedBlockForTime(targetStart);

    this.nextBlockIdx = Math.max(0, Math.floor(targetStart / GRID_SECONDS));
    this.scheduledUntilMediaTime = targetStart;
    this.anchorMediaTime = targetStart;
    this.anchorCtxTime = ctx.currentTime + 0.015;

    await this.pumpPipeline(myGen, playbackRate, targetStart);
  }

  async pumpPipeline(gen, playbackRate = 1.0, initialSeekTime = null) {
    if (!this.enabled || !this.isPlaying || gen !== this.generation || this.isPumping) {
      return;
    }
    this.isPumping = true;
    const rate = playbackRate || 1.0;

    try {
      let isFirstChunk = initialSeekTime !== null;

      while (this.enabled && this.isPlaying && gen === this.generation) {
        const ctx = this.ctx;
        if (!ctx) break;

        const currentPlayhead = this.getEstimatedMediaTime();
        const bufferedAhead = this.scheduledUntilMediaTime - currentPlayhead;

        // Keep ~16s (2 grid blocks) buffered ahead on Web Audio timeline
        if (!isFirstChunk && bufferedAhead >= 16) {
          break;
        }

        if (this.duration > 0 && this.nextBlockIdx * GRID_SECONDS >= this.duration - 0.05) {
          break;
        }

        const blockIdx = this.nextBlockIdx;
        const entry = await this.fetchGridBlock(blockIdx, gen);

        if (!entry || gen !== this.generation || !this.isPlaying) {
          break;
        }

        let buffer = entry.audioBuffer;
        if (!buffer) {
          buffer = ctx.createBuffer(2, entry.frames, entry.sampleRate);
          buffer.copyToChannel(entry.left, 0);
          buffer.copyToChannel(entry.right, 1);
          entry.audioBuffer = buffer;
        }

        const now = ctx.currentTime;
        let whenCtx = 0;
        let offsetIntoBuffer = 0;

        if (isFirstChunk) {
          isFirstChunk = false;
          this.awaitingSeekDecode = false;

          // Read LIVE <video> currentTime after WASM decode so lip-sync matches frame on screen!
          const liveVideoTime = this.getLiveVideoTime ? this.getLiveVideoTime() : initialSeekTime;
          const exactMediaTime = Math.max(0, liveVideoTime + this.audioDelaySec);

          // If video jumped beyond this block while WASM loaded on slow cold start, jump blockIdx
          if (exactMediaTime >= entry.endSec - 0.08) {
            this.nextBlockIdx = Math.max(blockIdx + 1, Math.floor(exactMediaTime / GRID_SECONDS));
            this.scheduledUntilMediaTime = exactMediaTime;
            this.anchorMediaTime = exactMediaTime;
            this.anchorCtxTime = now;
            isFirstChunk = true;
            initialSeekTime = exactMediaTime;
            continue;
          }

          offsetIntoBuffer = Math.max(0, exactMediaTime - entry.startSec);
          whenCtx = now + 0.015;
          this.anchorMediaTime = exactMediaTime;
          this.anchorCtxTime = whenCtx;
        } else {
          // Subsequent seamless chunk placement relative to live anchor
          const mediaOffsetFromAnchor = entry.startSec - this.anchorMediaTime;
          whenCtx = this.anchorCtxTime + (mediaOffsetFromAnchor / rate);

          if (whenCtx < now) {
            const lateSec = (now - whenCtx) * rate;
            if (lateSec < entry.duration - 0.05) {
              offsetIntoBuffer = lateSec;
              whenCtx = now;
              this.anchorMediaTime = entry.startSec + offsetIntoBuffer;
              this.anchorCtxTime = now;
            } else {
              this.nextBlockIdx = blockIdx + 1;
              this.scheduledUntilMediaTime = entry.endSec;
              continue;
            }
          }
        }

        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.playbackRate.value = rate;
        src.connect(this.gainNode);
        src.start(whenCtx, offsetIntoBuffer);

        this.activeSources.add(src);
        src.onended = () => {
          this.activeSources.delete(src);
          if (this.enabled && this.isPlaying && gen === this.generation) {
            this.pumpPipeline(gen, rate);
          }
        };

        this.nextBlockIdx = blockIdx + 1;
        this.scheduledUntilMediaTime = entry.endSec;
      }
    } catch (err) {
      console.warn('[VLC Audio Engine] Pipeline warning:', err);
    } finally {
      if (gen === this.generation) {
        this.isPumping = false;
        this.awaitingSeekDecode = false;
      }
    }
  }

  getEstimatedMediaTime() {
    if (!this.ctx || !this.isPlaying) return this.anchorMediaTime;
    return this.anchorMediaTime + Math.max(0, this.ctx.currentTime - this.anchorCtxTime) * (this.playbackRate || 1.0);
  }

  /**
   * Called continuously on video timeupdate to guarantee zero A/V drift
   */
  syncWithVideoClock(videoCurrentTime, videoIsPlaying, playbackRate = 1.0) {
    if (!this.enabled) return;

    if (!videoIsPlaying) {
      if (this.isPlaying) this.pause();
      return;
    }

    if (!this.isPlaying) {
      this.startAt(videoCurrentTime, playbackRate);
      return;
    }

    this.playbackRate = playbackRate || 1.0;
    if (this.ctx && (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted')) {
      this.ctx.resume().then(() => this.notifyState()).catch(() => {});
      this.notifyState();
    }

    // Recovery watchdog: if audio pipeline stalled silently with no active sources, restart cleanly
    if (this.activeSources.size === 0 && !this.isPumping && !this.awaitingSeekDecode) {
      this.startAt(videoCurrentTime, playbackRate);
      return;
    }

    const expected = videoCurrentTime + this.audioDelaySec;

    // Never cancel an active cold-seek decode while it's finishing unless user jumped far away (> 1.5s)
    if (this.awaitingSeekDecode) {
      if (Math.abs(expected - this.pendingSeekBaseTime) < 1.5) {
        return;
      }
    }

    const estimated = this.getEstimatedMediaTime();
    const drift = Math.abs(estimated - expected);

    // Re-sync if drifted > 180ms
    if (drift > 0.18) {
      this.startAt(videoCurrentTime, playbackRate);
      return;
    }

    // Keep decoding ahead
    if (this.scheduledUntilMediaTime - expected < 12 && !this.isPumping) {
      this.pumpPipeline(this.generation, playbackRate);
    }
  }

  pause() {
    this.isPlaying = false;
    this.awaitingSeekDecode = false;
    this.generation++;
    this.stopAllSources();
    this.isPumping = false;
  }

  destroy() {
    this.pause();
    this.chunkCache.clear();
    this.inFlightDecodes.clear();
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener && this._boundDeviceChange) {
      navigator.mediaDevices.removeEventListener('devicechange', this._boundDeviceChange);
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
