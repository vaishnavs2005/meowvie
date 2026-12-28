/**
 * VLC MSE Streaming Video Engine
 * Enables instant, low-memory browser playback of multi-GB MKV files whose
 * container or audio codec (e.g., E-AC-3, AC-3, DTS, TrueHD) causes native
 * HTML5 <video src={blobUrl}> to fail, while keeping hardware GPU decoding
 * for H.264 / HEVC / VP9 / AV1 video!
 *
 * Pipeline:
 *  MKV File.slice(Cluster[i..j]) + minimalMkvHeader
 *   -> FFmpeg WASM stream-copy (-c:v copy -an -sn -> fMP4)
 *   -> MSE SourceBuffer ('segments' mode + timestampOffset)
 *   -> Paired with VlcAudioEngine for universal WebAudio playback
 */

import { buildMkvSegmentPlan, findFirstVideoKeyframeTimeSec } from './vlcMkvDemuxer.js';
import { vlcWasmCore } from './vlcWasmCore.js';

const TARGET_SEGMENT_SECONDS = 6;
const LOOKAHEAD_SECONDS = 24;
const KEEP_BEHIND_SECONDS = 35;
const KEEP_AHEAD_SECONDS = 90;

/**
 * Split a fragmented MP4 byte buffer into its init segment (ftyp+moov) and media segment (moof+mdat...).
 */
export function splitFmp4InitAndMedia(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    if (type === 'moof') {
      return {
        initSegment: bytes.slice(0, offset),
        mediaSegment: bytes.slice(offset),
      };
    }
    if (size === 1) {
      if (offset + 16 > bytes.byteLength) break;
      const hi = view.getUint32(offset + 8);
      const lo = view.getUint32(offset + 12);
      size = hi * 4294967296 + lo;
    } else if (size === 0) {
      break;
    }
    if (size < 8 || offset + size > bytes.byteLength) break;
    offset += size;
  }
  return { initSegment: null, mediaSegment: bytes };
}

/**
 * Patch every moof/traf/tfdt baseMediaDecodeTime to 0 so independent remuxed slices
 * always start cleanly at 0 before SourceBuffer.timestampOffset places them on the timeline.
 */
function zeroTfdtInMedia(bytes) {
  const out = bytes.slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const walk = (start, end) => {
    let off = start;
    while (off + 8 <= end) {
      let size = view.getUint32(off);
      const hdr = size === 1 ? 16 : 8;
      if (size === 1) {
        if (off + 16 > end) break;
        size = view.getUint32(off + 8) * 4294967296 + view.getUint32(off + 12);
      } else if (size === 0) {
        size = end - off;
      }
      if (size < hdr || off + size > end) break;
      const type = String.fromCharCode(out[off + 4], out[off + 5], out[off + 6], out[off + 7]);
      if (type === 'moof' || type === 'traf') {
        walk(off + hdr, off + size);
      } else if (type === 'tfdt' && off + hdr + 8 <= off + size) {
        const version = out[off + hdr];
        if (version === 0) {
          view.setUint32(off + hdr + 4, 0);
        } else if (version === 1 && off + hdr + 12 <= off + size) {
          view.setUint32(off + hdr + 4, 0);
          view.setUint32(off + hdr + 8, 0);
        }
      }
      off += size;
    }
  };
  walk(0, out.byteLength);
  return out;
}

export class VlcMseVideoEngine {
  constructor() {
    this.videoEl = null;
    this.file = null;
    this.mediaInfo = null;
    this.segments = [];
    this.minimalHeader = null;
    this.copyVideo = true;

    this.mediaSource = null;
    this.sourceBuffer = null;
    this.objectUrl = null;
    this.mimeCodec = null;

    // Optional @hevcjs/core software HEVC -> WebCodecs H.264 bridge (for laptops without hardware HEVC!)
    this.hevcBridge = null;
    this.useHevcSoftwareBridge = false;
    this.hevcInitAppended = false;
    this.hevcH264Init = null;

    this.destroyed = false;
    this.generation = 0;
    this.sbQueue = Promise.resolve();
    this.remuxPromises = new Map();
    this.segmentCache = new Map(); // Bounded LRU of recent fMP4 segments (max 12)
    this.isFeeding = false;
    this.activeFeedTarget = null;
    this.pendingTargetTime = null;
  }

  static isSupported() {
    return typeof window !== 'undefined' && typeof window.MediaSource !== 'undefined';
  }

  /**
   * Initialize MediaSource on the given <video> element and prepare segment 0.
   */
  async attach(videoEl, file, mediaInfo, { onStatus, onSourceUrlCreated, onReady, onError } = {}) {
    this.destroy();
    this.destroyed = false;
    const gen = ++this.generation;

    this.videoEl = videoEl;
    this.file = file;
    this.mediaInfo = mediaInfo;

    const vCodec = mediaInfo?.videoTrack?.codecId || '';
    const nativeCapableVideo = mediaInfo?.videoTrack?.browserNative;
    this.copyVideo = nativeCapableVideo === true || nativeCapableVideo === 'maybe';

    try {
      if (onStatus) onStatus('Building VLC MKV cluster seek index...');
      this.segments = await buildMkvSegmentPlan(file, mediaInfo, TARGET_SEGMENT_SECONDS);
      if (this.destroyed || gen !== this.generation) return;

      if (!this.segments || this.segments.length === 0) {
        throw new Error('Could not index MKV clusters for MSE streaming');
      }

      if (mediaInfo.minimalMkvHeader) {
        this.minimalHeader = mediaInfo.minimalMkvHeader;
      } else if (mediaInfo.firstClusterOffset > 0) {
        const hdrBuf = await file.slice(0, mediaInfo.firstClusterOffset).arrayBuffer();
        this.minimalHeader = new Uint8Array(hdrBuf);
      } else {
        throw new Error('Missing MKV header bytes for segmented remux');
      }

      if (onStatus) onStatus('Initializing VLC WASM fMP4 stream bridge...');

      // Remux segment 0 first so we discover exact avcC/hvcC/vpcC/av1C MIME before opening SourceBuffer
      const seg0Result = await this.getOrRemuxSegment(0, gen);
      if (this.destroyed || gen !== this.generation || !seg0Result) return;

      const candidates = Array.isArray(seg0Result.mimeCandidates) && seg0Result.mimeCandidates.length > 0
        ? seg0Result.mimeCandidates
        : [seg0Result.mimeCodec];
      let chosenMime = candidates.find((m) => window.MediaSource.isTypeSupported(m)) || null;
      let firstSegmentBytes = seg0Result.bytes;

      // Built-in WASM SIMD + WebCodecs HEVC -> H.264 fallback (works on ANY laptop with zero extensions/GPU HEVC!)
      const isHevc = /hevc|h265/i.test(String(vCodec));
      if (!chosenMime && isHevc && typeof window.VideoEncoder !== 'undefined') {
        try {
          if (onStatus) onStatus('Engaging built-in HEVC WASM decoder (no HEVC hardware required)...');
          const { initSegment, mediaSegment } = splitFmp4InitAndMedia(seg0Result.bytes);
          if (initSegment && mediaSegment.byteLength > 0) {
            const { TranscodeWorkerClient } = await import('@hevcjs/core');
            const origin = window.location.origin;
            const bridge = new TranscodeWorkerClient({
              workerUrl: `${origin}/hevcjs/transcode-worker.js`,
              wasmUrl: `${origin}/hevcjs/hevc-decode.js`,
              wasmBinaryUrl: `${origin}/hevcjs/hevc-decode.wasm`,
            });
            await bridge.waitReady();
            const initRes = await bridge.prepareInit(initSegment);
            if (initRes?.codec && window.MediaSource.isTypeSupported(initRes.codec)) {
              const transcodedSeg0 = await bridge.processMediaSegment(zeroTfdtInMedia(mediaSegment));
              if (transcodedSeg0 && transcodedSeg0.byteLength > 0) {
                this.hevcBridge = bridge;
                this.useHevcSoftwareBridge = true;
                this.hevcH264Init = initRes.initSegment;
                this.hevcInitAppended = false;
                chosenMime = initRes.codec;
                firstSegmentBytes = zeroTfdtInMedia(transcodedSeg0);
                // Cache already-transcoded seg 0 so it isn't decoded twice
                this.segmentCache.set(0, {
                  ...seg0Result,
                  bytes: firstSegmentBytes,
                  alreadyTranscoded: true,
                });
              } else {
                bridge.destroy();
              }
            } else {
              bridge.destroy();
            }
          }
        } catch (hevcErr) {
          console.warn('[VLC MSE] @hevcjs/core software HEVC bridge unavailable:', hevcErr);
          if (this.hevcBridge) {
            try { this.hevcBridge.destroy(); } catch (_) {}
            this.hevcBridge = null;
          }
          this.useHevcSoftwareBridge = false;
        }
      }

      if (!chosenMime) {
        const err = new Error(`Browser MediaSource does not support video codec: ${candidates[0]} (${vCodec})`);
        err.code = 'UNSUPPORTED_VIDEO_CODEC';
        err.mimeCodec = candidates[0];
        throw err;
      }

      this.mimeCodec = chosenMime;
      this.mediaSource = new window.MediaSource();
      this.objectUrl = URL.createObjectURL(this.mediaSource);
      if (onSourceUrlCreated) onSourceUrlCreated(this.objectUrl);

      await new Promise((resolve, reject) => {
        const ms = this.mediaSource;
        const onOpen = () => {
          ms.removeEventListener('sourceopen', onOpen);
          resolve();
        };
        const onMsErr = (e) => {
          ms.removeEventListener('sourceopen', onOpen);
          reject(e);
        };
        ms.addEventListener('sourceopen', onOpen, { once: true });
        ms.addEventListener('error', onMsErr, { once: true });
        videoEl.src = this.objectUrl;
      });

      if (this.destroyed || gen !== this.generation) return;

      const lastSeg = this.segments[this.segments.length - 1];
      const totalDur = mediaInfo.duration > 0 ? mediaInfo.duration : lastSeg.endTimeSec;
      if (isFinite(totalDur) && totalDur > 0) {
        try {
          this.mediaSource.duration = totalDur;
        } catch (_) {}
      }

      this.sourceBuffer = this.mediaSource.addSourceBuffer(this.mimeCodec);
      try {
        this.sourceBuffer.mode = 'segments';
      } catch (_) {}

      // If using @hevcjs/core H.264 bridge, append the H.264 init segment once before any media segments
      if (this.useHevcSoftwareBridge && this.hevcH264Init && !this.hevcInitAppended) {
        await this.runSourceBufferOp((sb) => {
          try {
            sb.appendBuffer(this.hevcH264Init);
            this.hevcInitAppended = true;
          } catch (err) {
            console.warn('[VLC MSE] H.264 init append warning:', err);
          }
        }, gen);
      }

      // Append Segment 0 immediately
      const cached0 = this.segmentCache.get(0) || seg0Result;
      await this.appendSegmentToBuffer(
        cached0.actualStartTimeSec ?? this.segments[0].startTimeSec,
        this.useHevcSoftwareBridge ? firstSegmentBytes : cached0.bytes,
        gen
      );

      if (this.destroyed || gen !== this.generation) return;

      // Align currentTime to first buffered frame if there's a small B-frame CTS offset (>0ms)
      if (videoEl.buffered.length > 0 && videoEl.currentTime < videoEl.buffered.start(0)) {
        const diff = videoEl.buffered.start(0) - videoEl.currentTime;
        if (diff > 0 && diff < 1.0) {
          videoEl.currentTime = videoEl.buffered.start(0);
        }
      }

      if (onReady) onReady({ duration: totalDur, mimeCodec: this.mimeCodec });

      // Pre-buffer segment 1 cleanly
      this.ensureBufferedAround(0);
    } catch (err) {
      if (!this.destroyed && onError) {
        onError(err);
      }
    }
  }

  async getOrRemuxSegment(segIdx, gen = this.generation) {
    if (this.destroyed || gen !== this.generation) return null;
    if (segIdx < 0 || segIdx >= this.segments.length) return null;

    if (this.segmentCache.has(segIdx)) {
      const hit = this.segmentCache.get(segIdx);
      this.segmentCache.delete(segIdx);
      this.segmentCache.set(segIdx, hit);
      return hit;
    }

    if (this.remuxPromises.has(segIdx)) {
      return this.remuxPromises.get(segIdx);
    }

    const seg = this.segments[segIdx];
    const promise = (async () => {
      try {
        const clusterBuf = await this.file.slice(seg.startOffset, seg.endOffset).arrayBuffer();
        if (this.destroyed || gen !== this.generation) return null;

        const clusterBytes = new Uint8Array(clusterBuf);
        const keyframeSec = findFirstVideoKeyframeTimeSec(
          clusterBytes,
          this.mediaInfo?.videoTrack?.number,
          this.mediaInfo?.timecodeScale
        );
        const actualStartTimeSec = keyframeSec !== null ? keyframeSec : seg.startTimeSec;

        const res = await vlcWasmCore.remuxMkvSliceToFmp4(
          this.minimalHeader,
          clusterBytes,
          this.copyVideo,
          this.mediaInfo?.videoTrack?.codecId || ''
        );

        if (this.destroyed || gen !== this.generation || !res) return null;

        let outBytes = res.bytes;
        let alreadyTranscoded = false;
        if (this.useHevcSoftwareBridge && this.hevcBridge) {
          const { mediaSegment } = splitFmp4InitAndMedia(res.bytes);
          const transcoded = await this.hevcBridge.processMediaSegment(zeroTfdtInMedia(mediaSegment));
          if (this.destroyed || gen !== this.generation || !transcoded) return null;
          outBytes = zeroTfdtInMedia(transcoded);
          alreadyTranscoded = true;
        }

        const enriched = { ...res, bytes: outBytes, actualStartTimeSec, alreadyTranscoded };

        // Keep max 12 segments cached in JS heap
        if (this.segmentCache.size >= 12) {
          const oldest = this.segmentCache.keys().next().value;
          this.segmentCache.delete(oldest);
        }
        this.segmentCache.set(segIdx, enriched);
        return enriched;
      } finally {
        this.remuxPromises.delete(segIdx);
      }
    })();

    this.remuxPromises.set(segIdx, promise);
    return promise;
  }

  runSourceBufferOp(opFn, gen = this.generation) {
    const task = this.sbQueue.then(async () => {
      if (this.destroyed || gen !== this.generation) return;
      if (!this.sourceBuffer || !this.mediaSource || this.mediaSource.readyState !== 'open') return;

      if (this.sourceBuffer.updating) {
        await new Promise((res) => {
          this.sourceBuffer.addEventListener('updateend', res, { once: true });
        });
      }
      if (this.destroyed || gen !== this.generation) return;
      await opFn(this.sourceBuffer);
      if (this.sourceBuffer?.updating) {
        await new Promise((res) => {
          this.sourceBuffer.addEventListener('updateend', res, { once: true });
        });
      }
    });
    this.sbQueue = task.catch(() => {});
    return task;
  }

  async appendSegmentToBuffer(timestampOffsetSec, bytes, gen = this.generation) {
    // Evict stale buffered regions before appending to stay far below browser MSE quota
    const cur = this.videoEl?.currentTime || 0;
    await this.runSourceBufferOp((sb) => {
      try {
        if (sb.buffered.length > 0) {
          const start0 = sb.buffered.start(0);
          const evictBefore = cur - KEEP_BEHIND_SECONDS;
          if (evictBefore > start0 + 5) {
            sb.remove(start0, evictBefore);
            return;
          }
          const lastEnd = sb.buffered.end(sb.buffered.length - 1);
          const evictAfter = cur + KEEP_AHEAD_SECONDS;
          if (lastEnd > evictAfter + 15) {
            sb.remove(evictAfter, lastEnd);
            return;
          }
        }
      } catch (_) {}
    }, gen);

    await this.runSourceBufferOp((sb) => {
      try {
        sb.timestampOffset = timestampOffsetSec;
        sb.appendBuffer(bytes);
      } catch (err) {
        console.warn('[VLC MSE] appendBuffer warning:', err);
      }
    }, gen);
  }

  findSegmentIndexForTime(timeSec) {
    if (!this.segments || this.segments.length === 0) return 0;
    let lo = 0;
    let hi = this.segments.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.segments[mid].startTimeSec <= timeSec) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  isSegmentBuffered(seg) {
    const sb = this.sourceBuffer;
    if (!sb || !sb.buffered) return false;
    const span = Math.max(0.5, seg.endTimeSec - seg.startTimeSec);
    const probeStart = seg.startTimeSec + Math.min(0.6, span * 0.25);
    const probeEnd = seg.endTimeSec - Math.min(0.6, span * 0.25);

    let hasStart = false;
    let hasEnd = false;
    for (let i = 0; i < sb.buffered.length; i++) {
      const bs = sb.buffered.start(i);
      const be = sb.buffered.end(i);
      if (bs <= probeStart + 0.35 && probeStart <= be + 0.1) hasStart = true;
      if (bs <= probeEnd + 0.1 && probeEnd <= be + 0.35) hasEnd = true;
      if (hasStart && hasEnd) return true;
    }
    return false;
  }

  /**
   * Ensure video around currentTime / seek target is remuxed and buffered into MSE.
   * Routine playback timeupdate calls will NOT interrupt an active lookahead feed.
   */
  async ensureBufferedAround(timeSec, forceSeek = false) {
    if (this.destroyed || !this.sourceBuffer || this.segments.length === 0) return;

    if (this.isFeeding) {
      // Ignore routine forward playback ticks that already fall within our active lookahead window
      if (
        !forceSeek &&
        this.activeFeedTarget !== null &&
        timeSec >= this.activeFeedTarget - 2.0 &&
        timeSec <= this.activeFeedTarget + LOOKAHEAD_SECONDS - 6.0
      ) {
        return;
      }
      this.pendingTargetTime = timeSec;
      return;
    }

    this.pendingTargetTime = timeSec;
    const gen = this.generation;
    this.isFeeding = true;

    try {
      while (!this.destroyed && gen === this.generation && this.pendingTargetTime !== null) {
        const target = this.pendingTargetTime;
        this.pendingTargetTime = null;
        this.activeFeedTarget = target;

        const baseIdx = this.findSegmentIndexForTime(target);
        for (let idx = baseIdx; idx < this.segments.length; idx++) {
          if (this.destroyed || gen !== this.generation) break;
          // Only abort mid-loop if an explicit seek moved target outside the current window
          if (this.pendingTargetTime !== null) break;

          const seg = this.segments[idx];
          const liveCur = this.videoEl ? this.videoEl.currentTime : target;
          const horizon = Math.max(target, liveCur) + LOOKAHEAD_SECONDS;
          if (seg.startTimeSec > horizon && idx > baseIdx) {
            break;
          }

          if (this.isSegmentBuffered(seg)) {
            continue;
          }

          const remuxed = await this.getOrRemuxSegment(idx, gen);
          if (!remuxed || this.destroyed || gen !== this.generation) break;
          if (this.pendingTargetTime !== null) break;

          await this.appendSegmentToBuffer(
            remuxed.actualStartTimeSec ?? seg.startTimeSec,
            remuxed.bytes,
            gen
          );

          // Only nudge forward if live playhead is genuinely stranded in a small unbuffered gap (< 0.75s)
          // Never jump backward using a stale target!
          if (idx === baseIdx && this.videoEl && this.sourceBuffer?.buffered?.length > 0) {
            const curNow = this.videoEl.currentTime;
            let insideBuffered = false;
            let nextGapStart = null;
            for (let b = 0; b < this.sourceBuffer.buffered.length; b++) {
              const bs = this.sourceBuffer.buffered.start(b);
              const be = this.sourceBuffer.buffered.end(b);
              if (curNow >= bs - 0.05 && curNow <= be + 0.05) {
                insideBuffered = true;
                break;
              }
              if (bs > curNow + 0.02 && bs - curNow < 0.75 && (nextGapStart === null || bs < nextGapStart)) {
                nextGapStart = bs;
              }
            }
            if (!insideBuffered && nextGapStart !== null && curNow >= seg.startTimeSec - 0.5) {
              this.videoEl.currentTime = nextGapStart;
            }
          }
        }
      }
    } finally {
      if (gen === this.generation) {
        this.isFeeding = false;
        this.activeFeedTarget = null;
      }
    }
  }

  destroy() {
    this.destroyed = true;
    this.generation++;
    this.isFeeding = false;
    this.activeFeedTarget = null;
    this.pendingTargetTime = null;
    this.remuxPromises.clear();
    this.segmentCache.clear();

    if (this.hevcBridge) {
      try {
        this.hevcBridge.destroy();
      } catch (_) {}
      this.hevcBridge = null;
    }
    this.useHevcSoftwareBridge = false;
    this.hevcInitAppended = false;
    this.hevcH264Init = null;

    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === 'open') {
          this.mediaSource.endOfStream();
        }
      } catch (_) {}
      this.mediaSource = null;
    }
    this.sourceBuffer = null;

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }
}
