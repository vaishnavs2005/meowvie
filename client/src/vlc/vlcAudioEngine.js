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
const MAX_CACHED_CHUNKS = 20; // ~2.6 minutes around playhead (lean RAM across multi-hour movies)

// Shared silent film AudioContext pre-unlocked on early room/file user gestures
// so remote playback starts with sound immediately and zero pop-ups.
let sharedUnlockedCtx = null;

export function getFileIdentity(file) {
  if (!file) return '';
  return `${file.name}:${file.size}:${file.lastModified || 0}`;
}

export function unlockFilmAudioContext() {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    if (!sharedUnlockedCtx || sharedUnlockedCtx.state === 'closed') {
      sharedUnlockedCtx = new AudioCtx({ sampleRate: SAMPLE_RATE });
    }
    if (sharedUnlockedCtx.state === 'suspended' || sharedUnlockedCtx.state === 'interrupted') {
      sharedUnlockedCtx.resume().catch(() => {});
    }
    return sharedUnlockedCtx;
  } catch (_) {
    return null;
  }
}

export class VlcAudioEngine {
  constructor() {
    this.ctx = null;
    this.gainNode = null;
    this.compressorNode = null;

    this.file = null;
    this.fileIdentity = '';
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

    // Dead-sink / clock-stall watchdog state (e.g. Bluetooth HFP or OS audio route switch)
    this._lastWatchdogCtxTime = -1;
    this._lastWatchdogWallMs = 0;
    this._lastWatchdogVideoTime = -1;
    this._consecutiveDecodeErrors = 0;
    this._nextRetryAtMs = 0;

    // Grid-aligned chunk cache: `${audioIndex}:${blockIdx}` -> { blockIdx, startSec, endSec, duration, audioBuffer, left, right, sampleRate, frames }
    this.chunkCache = new Map();
    this.inFlightDecodes = new Map();

    this.onStateChange = null;
    this.onFatalError = null;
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

  _bindAudioGraph(ctx) {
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

  ensureContext() {
    if (!this.ctx || this.ctx.state === 'closed') {
      let ctx = null;
      if (sharedUnlockedCtx && sharedUnlockedCtx.state !== 'closed') {
        ctx = sharedUnlockedCtx;
      } else {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        ctx = new AudioCtx({ sampleRate: SAMPLE_RATE });
        sharedUnlockedCtx = ctx;
      }
      this._bindAudioGraph(ctx);
    }
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      this.ctx.resume().catch(() => {});
    }
    this.notifyState();
    return this.ctx;
  }

  /**
   * Tear down and recreate AudioContext while keeping all decoded PCM buffers in cache.
   * Heals dead/wedged OS audio sinks (common with Bluetooth HFP switches during voice calls).
   */
  async rebuildAudioContext() {
    if (this._recoveringCtx) return false;
    this._recoveringCtx = true;
    try {
      const wasPlaying = this.isPlaying;
      const savedRate = this.playbackRate || 1.0;
      const resumeSec = this.getLiveVideoTime ? this.getLiveVideoTime() : this.getEstimatedMediaTime();

      this.generation++;
      this.stopAllSources();
      this.isPumping = false;
      this.awaitingSeekDecode = false;
      this._lastWatchdogCtxTime = -1;
      this._lastWatchdogWallMs = 0;

      for (const entry of this.chunkCache.values()) {
        entry.audioBuffer = null;
      }

      const oldCtx = this.ctx;
      this.ctx = null;
      this.gainNode = null;
      this.compressorNode = null;
      this._captureDest = null;
      this._captureDestCtx = null;
      if (oldCtx === sharedUnlockedCtx) {
        sharedUnlockedCtx = null;
      }
      if (oldCtx && oldCtx.state !== 'closed') {
        try {
          await oldCtx.close();
        } catch (_) {}
      }

      const ctx = await this.ensureResumed();
      if (!ctx) return false;
      if (this.enabled && wasPlaying) {
        await this.startAt(resumeSec, savedRate, true);
      }
      return true;
    } finally {
      this._recoveringCtx = false;
    }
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
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
      await this.ctx.resume().catch(() => {});
    }

    // Rebuild AudioContext cleanly on hardware route switch (e.g. Bluetooth/mic activation) while keeping decoded PCM in cache!
    if (this.ctx.state !== 'running') {
      await this.rebuildAudioContext();
    } else if (this.isPlaying && this.activeSources.size === 0 && !this.isPumping && !this.awaitingSeekDecode) {
      const resumeSec = this.getLiveVideoTime ? this.getLiveVideoTime() : this.getEstimatedMediaTime();
      await this.startAt(resumeSec, this.playbackRate || 1.0, true);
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
    const nextFile = file === undefined ? this.file : file;
    const nextIdentity = getFileIdentity(nextFile);
    const trackChanged = this.fileIdentity !== nextIdentity || this.file !== nextFile || this.audioIndex !== audioIndex;
    this.file = nextFile;
    this.fileIdentity = nextIdentity;
    this.audioIndex = audioIndex;
    if (isFinite(duration) && duration > 0) {
      this.duration = duration;
    } else if (trackChanged) {
      this.duration = 0;
    }
    this.enabled = enabled;

    if (trackChanged) {
      this.generation++;
      this.stopAllSources();
      this.chunkCache.clear();
      this.inFlightDecodes.clear();
      this.nextBlockIdx = 0;
      this.scheduledUntilMediaTime = 0;
      this.awaitingSeekDecode = false;
      this._consecutiveDecodeErrors = 0;
      this._nextRetryAtMs = 0;
      this._lastWatchdogCtxTime = -1;
      this._lastWatchdogWallMs = 0;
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
      const oldest = this.chunkCache.get(oldestKey);
      if (oldest) {
        oldest.audioBuffer = null;
        oldest.left = null;
        oldest.right = null;
      }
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
    const flightKey = `${this.fileIdentity}:${key}`;
    if (this.chunkCache.has(key)) {
      const hit = this.chunkCache.get(key);
      this.setCachedChunk(key, hit);
      return hit;
    }

    if (this.inFlightDecodes.has(flightKey)) {
      try {
        const pending = await this.inFlightDecodes.get(flightKey);
        if (pending) return pending;
      } catch (_) {
        // Prior decode failed — fall through to fresh retry for active caller
      }
    }

    const trackIdentity = `${this.fileIdentity}:${this.audioIndex}`;
    const targetFile = this.file;
    const targetAudioIndex = this.audioIndex;
    const promise = (async () => {
      this.notifyState();
      try {
        let decoded = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!this.enabled || `${this.fileIdentity}:${this.audioIndex}` !== trackIdentity) {
            return null;
          }
          try {
            decoded = await vlcAudioWasmCore.decodeAudioSegment(
              targetFile,
              targetAudioIndex,
              startSec,
              GRID_SECONDS,
              SAMPLE_RATE,
              () => {
                if (!this.enabled || `${this.fileIdentity}:${this.audioIndex}` !== trackIdentity) return true;
                // Cancel only if playhead seeked far away (> 24s) from this block
                if (this.isPlaying && Math.abs(startSec - this.pendingSeekBaseTime) > GRID_SECONDS * 3 && trackGen < this.generation) {
                  return true;
                }
                return false;
              }
            );
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            console.warn(`[VLC Audio Engine] Decode attempt ${attempt + 1} failed for block ${blockIdx}:`, err);
            if (attempt === 0) {
              if (vlcAudioWasmCore.isFatalRuntimeError?.(err)) {
                vlcAudioWasmCore.reset?.();
              }
              await new Promise((r) => setTimeout(r, 150));
            }
          }
        }

        if (lastErr) {
          this._consecutiveDecodeErrors++;
          const backoffMs = Math.min(8000, 1500 * this._consecutiveDecodeErrors);
          this._nextRetryAtMs = Date.now() + backoffMs;
          if (this._consecutiveDecodeErrors === 2 && this.onFatalError) {
            this.onFatalError(lastErr, { blockIdx, audioIndex: targetAudioIndex });
          }
          return null;
        }

        this._consecutiveDecodeErrors = 0;
        this._nextRetryAtMs = 0;
        if (!decoded || decoded.frames === 0) {
          return null;
        }

        if (`${this.fileIdentity}:${this.audioIndex}` !== trackIdentity) {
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
        this.inFlightDecodes.delete(flightKey);
        this.notifyState();
      }
    })();

    this.inFlightDecodes.set(flightKey, promise);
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
   * Claims generation synchronously BEFORE awaiting AudioContext resume so back-to-back calls
   * (e.g. togglePlay + onPlay + remoteAction) never race or cut off active playback.
   */
  async startAt(mediaTimeSec, playbackRate = 1.0, force = false) {
    if (!this.enabled || !this.file) return;

    const rate = playbackRate || 1.0;
    const targetStart = Math.max(0, mediaTimeSec + this.audioDelaySec);

    if (!force && this.isPlaying) {
      // If an in-flight decode is already resolving for this exact seek target, do NOT cancel it!
      if (this.awaitingSeekDecode && Math.abs(targetStart - this.pendingSeekBaseTime) < 0.35) {
        return;
      }
      // If healthy audio is already playing within 200ms at the same rate, keep playing seamlessly!
      if (
        this.activeSources.size > 0 &&
        this.ctx &&
        this.ctx.state === 'running' &&
        Math.abs((this.playbackRate || 1.0) - rate) < 0.01 &&
        Math.abs(this.getEstimatedMediaTime() - targetStart) < 0.2
      ) {
        return;
      }
    }

    const myGen = ++this.generation;
    this.stopAllSources();
    this.isPlaying = true;
    this.playbackRate = rate;
    this.isPumping = false;
    this.pendingSeekBaseTime = targetStart;
    this.awaitingSeekDecode = !this.findCachedBlockForTime(targetStart);
    this.nextBlockIdx = Math.max(0, Math.floor(targetStart / GRID_SECONDS));
    this.scheduledUntilMediaTime = targetStart;
    this.anchorMediaTime = targetStart;

    const ctx = await this.ensureResumed();
    if (!ctx || !this.enabled || !this.isPlaying || myGen !== this.generation) {
      return;
    }

    this.anchorCtxTime = ctx.currentTime + 0.015;
    await this.pumpPipeline(myGen, rate, targetStart);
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
          const activeRate = this.playbackRate || rate;
          const mediaOffsetFromAnchor = entry.startSec - this.anchorMediaTime;
          whenCtx = this.anchorCtxTime + (mediaOffsetFromAnchor / activeRate);

          if (whenCtx < now) {
            const lateSec = (now - whenCtx) * activeRate;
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

        const liveRate = this.playbackRate || rate;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.playbackRate.value = liveRate;
        src.connect(this.gainNode);
        src.start(whenCtx, offsetIntoBuffer);

        this.activeSources.add(src);
        src.onended = () => {
          this.activeSources.delete(src);
          if (this.enabled && this.isPlaying && gen === this.generation) {
            this.pumpPipeline(gen, this.playbackRate || liveRate);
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

    // Keep playbackRate synced cleanly on live nodes when drift micro-sync adjusts rate
    const nextRate = playbackRate || 1.0;
    const prevRate = this.playbackRate || 1.0;
    if (Math.abs(nextRate - prevRate) > 0.005) {
      if (this.ctx) {
        const currentMedia = this.getEstimatedMediaTime();
        this.anchorMediaTime = currentMedia;
        this.anchorCtxTime = this.ctx.currentTime;
      }
      this.playbackRate = nextRate;
      for (const src of this.activeSources) {
        try {
          src.playbackRate.setValueAtTime(nextRate, this.ctx?.currentTime || 0);
        } catch (_) {
          src.playbackRate.value = nextRate;
        }
      }
    }

    if (this.ctx && (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted')) {
      this.ctx.resume().then(() => this.notifyState()).catch(() => {});
      this.notifyState();
    }

    // Dead-sink clock watchdog: if ctx reports 'running' yet currentTime stops advancing
    // while video moves forward (e.g. Bluetooth HFP or OS audio route glitch), rebuild silently!
    if (this.ctx && this.ctx.state === 'running' && (this.activeSources.size > 0 || this._lastWatchdogCtxTime >= 0) && !this._recoveringCtx) {
      const wallNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const ctxNow = this.ctx.currentTime;
      if (this._lastWatchdogCtxTime < 0) {
        this._lastWatchdogCtxTime = ctxNow;
        this._lastWatchdogWallMs = wallNow;
        this._lastWatchdogVideoTime = videoCurrentTime;
      } else {
        const wallElapsed = wallNow - this._lastWatchdogWallMs;
        const videoAdvanced = Math.abs(videoCurrentTime - this._lastWatchdogVideoTime);
        if (wallElapsed >= 650 && videoAdvanced >= 0.25) {
          const ctxAdvanced = ctxNow - this._lastWatchdogCtxTime;
          this._lastWatchdogCtxTime = ctxNow;
          this._lastWatchdogWallMs = wallNow;
          this._lastWatchdogVideoTime = videoCurrentTime;
          if (ctxAdvanced < 0.01) {
            console.warn('[VLC Audio Engine] Detected stalled AudioContext clock; rebuilding silently');
            this.rebuildAudioContext();
            return;
          }
        }
      }
    }

    // Recovery watchdog: if audio pipeline stalled silently with no active sources, restart cleanly.
    // Never give up permanently after transient/WASM errors — retry with bounded backoff after resetting worker!
    if (
      this.activeSources.size === 0 &&
      !this.isPumping &&
      !this.awaitingSeekDecode &&
      Date.now() >= (this._nextRetryAtMs || 0)
    ) {
      this.startAt(videoCurrentTime, nextRate);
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
    this._lastWatchdogCtxTime = -1;
    this._lastWatchdogWallMs = 0;
  }

  /**
   * Tap decoded WebAudio output into a MediaStream so Partner Video Stream Bridge
   * can relay both visuals and WASM-decoded audio when a partner's browser cannot decode a codec locally.
   */
  getCaptureAudioStream() {
    const ctx = this.ensureContext();
    if (!ctx || !this.compressorNode || typeof ctx.createMediaStreamDestination !== 'function') {
      return null;
    }
    if (!this._captureDest || this._captureDestCtx !== ctx) {
      this._captureDest = ctx.createMediaStreamDestination();
      this._captureDestCtx = ctx;
      this.compressorNode.connect(this._captureDest);
    }
    return this._captureDest.stream;
  }

  destroy() {
    this.pause();
    this.chunkCache.clear();
    this.inFlightDecodes.clear();
    this._captureDest = null;
    this._captureDestCtx = null;
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener && this._boundDeviceChange) {
      navigator.mediaDevices.removeEventListener('devicechange', this._boundDeviceChange);
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      const oldCtx = this.ctx;
      this.ctx = null;
      this.gainNode = null;
      this.compressorNode = null;
      // Keep sharedUnlockedCtx alive across VideoPlayer remounts unless closing explicitly
      if (oldCtx !== sharedUnlockedCtx) {
        oldCtx.close().catch(() => {});
      }
    }
  }
}
