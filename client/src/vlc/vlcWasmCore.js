/**
 * VLC WASM Media Core
 * Powered by FFmpeg WebAssembly (@ffmpeg/ffmpeg + @ffmpeg/core) with Emscripten WORKERFS.
 * Enables zero-copy local File access for multi-GB MKV/MP4/AVI/MOV/TS files,
 * universal audio decoding (AC-3, E-AC-3, DTS, TrueHD, MLP, FLAC, ALAC, WMA, Vorbis, Opus, PCM),
 * universal subtitle extraction, and container remux fallback.
 */

import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import {
  resolveVlcLanguage,
  resolveVlcCodecInfo,
  formatAudioChannelsLabel,
} from './vlcCodecs.js';
import { parseVlcSubtitles } from './vlcSubtitleParser.js';

class VlcWasmCore {
  constructor({ maxExecsBeforeRecycle = 0, execTimeoutMs = 15000 } = {}) {
    this.ffmpeg = null;
    this.loadPromise = null;
    this.loaded = false;
    this.mountedFile = null;
    this.mountedFileKey = null;
    this.mountedPath = null;
    this.queue = Promise.resolve();
    this.logListeners = new Set();
    this.progressListeners = new Set();
    this.execCount = 0;
    this.maxExecsBeforeRecycle = maxExecsBeforeRecycle;
    this.execTimeoutMs = execTimeoutMs;
  }

  getFileKey(file) {
    if (!file) return '';
    return `${file.name}:${file.size}:${file.lastModified || 0}`;
  }

  /**
   * Cleanly terminate and reset the WASM worker after a fatal runtime error
   * so subsequent operations recover transparently without requiring a page reload.
   */
  reset() {
    const old = this.ffmpeg;
    this.ffmpeg = null;
    this.loaded = false;
    this.loadPromise = null;
    this.mountedFile = null;
    this.mountedFileKey = null;
    this.mountedPath = null;
    this.execCount = 0;
    if (old && typeof old.terminate === 'function') {
      try {
        old.terminate();
      } catch (_) {}
    }
  }

  isFatalRuntimeError(err) {
    const msg = String(err?.message || err || '');
    return /RuntimeError|Aborted|memory access out of bounds|unreachable|table index|WORKERFS|terminated/i.test(msg);
  }

  /**
   * Ensure FFmpeg WASM core is loaded once from local /ffmpeg/ assets (offline/LAN safe)
   */
  async ensureLoaded(onStatus = null) {
    if (this.loaded && this.ffmpeg) return this.ffmpeg;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      try {
        if (onStatus) onStatus('Initializing VLC WASM codec engine...');
        const ffmpeg = new FFmpeg();

        ffmpeg.on('log', (entry) => {
          this.logListeners.forEach((fn) => fn(entry));
        });
        ffmpeg.on('progress', (entry) => {
          this.progressListeners.forEach((fn) => fn(entry));
        });

        const origin = window.location.origin;
        const localCoreUrl = `${origin}/ffmpeg/ffmpeg-core.js`;
        const localWasmUrl = `${origin}/ffmpeg/ffmpeg-core.wasm`;

        try {
          await ffmpeg.load({
            coreURL: localCoreUrl,
            wasmURL: localWasmUrl,
          });
        } catch (directErr) {
          console.warn('[VLC WASM] Direct local load fallback to toBlobURL:', directErr);
          const coreURL = await toBlobURL(localCoreUrl, 'text/javascript');
          const wasmURL = await toBlobURL(localWasmUrl, 'application/wasm');
          await ffmpeg.load({ coreURL, wasmURL });
        }

        this.ffmpeg = ffmpeg;
        this.loaded = true;
        return ffmpeg;
      } catch (err) {
        this.loadPromise = null;
        this.loaded = false;
        console.error('[VLC WASM] Failed to initialize core:', err);
        throw err;
      }
    })();

    return this.loadPromise;
  }

  /**
   * Serialize all WASM FS/exec operations cleanly so parallel calls never collide.
   * Supports skipping stale queued jobs (e.g. rapid seeks) before they execute.
   */
  enqueue(taskFn, shouldCancel = null) {
    const run = this.queue.then(() => {
      if (shouldCancel && shouldCancel()) return null;
      return taskFn();
    });
    // Prevent queue chain from stalling on rejection
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Zero-copy mount of a browser File object via Emscripten WORKERFS
   */
  async mountFileInternal(file) {
    const ffmpeg = await this.ensureLoaded();
    const fileKey = this.getFileKey(file);
    if (this.mountedFile === file && this.mountedFileKey === fileKey && this.mountedPath) {
      return this.mountedPath;
    }

    try {
      await ffmpeg.createDir('/input');
    } catch (_) {
      // /input already exists
    }

    if (this.mountedFile || this.mountedPath) {
      try {
        await ffmpeg.unmount('/input');
      } catch (_) {}
      this.mountedFile = null;
      this.mountedFileKey = null;
      this.mountedPath = null;
    }

    const ok = await ffmpeg.mount('WORKERFS', { files: [file] }, '/input');
    if (!ok) {
      throw new Error('Failed to mount local file via WORKERFS');
    }

    this.mountedFile = file;
    this.mountedFileKey = fileKey;
    this.mountedPath = `/input/${file.name}`;
    return this.mountedPath;
  }

  /**
   * Probe any media container (MP4, MKV, AVI, MOV, TS, WebM, FLV, etc.) using ffprobe JSON
   */
  async probeMediaFile(file) {
    return this.enqueue(async () => {
      const ffmpeg = await this.ensureLoaded();
      const inputPath = await this.mountFileInternal(file);
      const probeOut = '/vlc_probe.json';

      try {
        await ffmpeg.deleteFile(probeOut);
      } catch (_) {}

      const ret = await ffmpeg.ffprobe([
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        '-o', probeOut,
        inputPath,
      ]);

      if (ret !== 0) {
        throw new Error(`ffprobe exited with code ${ret}`);
      }

      const rawJson = await ffmpeg.readFile(probeOut, 'utf8');
      try {
        await ffmpeg.deleteFile(probeOut);
      } catch (_) {}

      const parsed = JSON.parse(rawJson);
      return this.normalizeProbeResult(parsed, file);
    });
  }

  normalizeProbeResult(probe, file) {
    const streams = Array.isArray(probe?.streams) ? probe.streams : [];
    const format = probe?.format || {};

    let videoTrack = null;
    const audioTracks = [];
    const subtitleTracks = [];

    for (const s of streams) {
      const langCode = s.tags?.language || s.tags?.LANGUAGE || 'und';
      const langName = resolveVlcLanguage(langCode);
      const title = s.tags?.title || s.tags?.TITLE || '';
      const codecInfo = resolveVlcCodecInfo(s.codec_name);

      if (s.codec_type === 'video' && !videoTrack && !s.disposition?.attached_pic) {
        videoTrack = {
          number: s.index + 1,
          ffIndex: s.index,
          streamIndex: 0,
          type: 'video',
          codecId: s.codec_name || '',
          codecName: codecInfo.label || s.codec_long_name || s.codec_name,
          codecFourcc: codecInfo.fourcc,
          width: s.width || 0,
          height: s.height || 0,
          browserNative: codecInfo.browserNative,
          name: title || `${s.width || '?'}x${s.height || '?'} (${codecInfo.label})`,
        };
      } else if (s.codec_type === 'audio') {
        const channels = Number(s.channels) || 2;
        const channelString = formatAudioChannelsLabel(channels);
        const samplingFrequency = Number(s.sample_rate) || 48000;
        const idx = audioTracks.length;
        audioTracks.push({
          number: s.index + 1,
          ffIndex: s.index,
          streamIndex: idx,
          uid: s.index,
          type: 'audio',
          codecId: s.codec_name || '',
          codecName: codecInfo.label || s.codec_long_name || s.codec_name,
          codecFourcc: codecInfo.fourcc,
          browserNativeAudio: codecInfo.browserNative === true,
          language: langCode,
          languageName: langName,
          channels,
          channelString,
          samplingFrequency,
          isDefault: Boolean(s.disposition?.default),
          isForced: Boolean(s.disposition?.forced),
          name: title || `${langName} (${channelString})`,
        });
      } else if (s.codec_type === 'subtitle') {
        const idx = subtitleTracks.length;
        subtitleTracks.push({
          number: s.index + 1,
          ffIndex: s.index,
          streamIndex: idx,
          uid: s.index,
          type: 'subtitle',
          codecId: s.codec_name || '',
          codecName: codecInfo.label || s.codec_long_name || s.codec_name,
          codecFourcc: codecInfo.fourcc,
          textBasedSubtitle: codecInfo.textBased !== false,
          language: langCode,
          languageName: langName,
          isDefault: Boolean(s.disposition?.default),
          isForced: Boolean(s.disposition?.forced),
          name: title || `${langName} • ${codecInfo.label}`,
        });
      }
    }

    return {
      isMkv: /\.mkv$|\.webm$/i.test(file.name) || /matroska/i.test(format.format_name || ''),
      formatName: format.format_name || '',
      fileName: file.name,
      fileSize: file.size,
      title: format.tags?.title || null,
      duration: Number(format.duration) || 0,
      videoTrack,
      audioTracks,
      subtitleTracks,
    };
  }

  /**
   * Decode an audio segment [startSec, startSec + durationSec] from any audio codec
   * to stereo 48kHz IEEE float32 PCM (`f32le`).
   * Uses fast input-side seeking (`-ss` before `-i`) over WORKERFS for near-instant chunk reads.
   */
  async decodeAudioSegment(file, audioStreamIndex, startSec, durationSec = 8, sampleRate = 48000, shouldCancel = null) {
    return this.enqueue(async () => {
      if (shouldCancel && shouldCancel()) return null;
      const ffmpeg = await this.ensureLoaded();
      if (shouldCancel && shouldCancel()) return null;
      const inputPath = await this.mountFileInternal(file);
      const outPath = '/vlc_audio_chunk.pcm';

      try {
        await ffmpeg.deleteFile(outPath);
      } catch (_) {}

      const safeStart = Math.max(0, startSec);
      const args = [
        '-ss', safeStart.toFixed(3),
        '-i', inputPath,
        '-t', durationSec.toFixed(3),
        '-vn',
        '-sn',
        '-dn',
        '-map', `0:a:${audioStreamIndex}`,
        '-ac', '2',
        '-ar', String(sampleRate),
        '-f', 'f32le',
        '-acodec', 'pcm_f32le',
        outPath,
      ];

      let ret;
      let timeoutId = null;
      try {
        const execPromise = ffmpeg.exec(args);
        const timeoutPromise = new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            reject(new Error(`Audio decode timed out after ${this.execTimeoutMs}ms`));
          }, this.execTimeoutMs);
        });
        ret = await Promise.race([execPromise, timeoutPromise]);
      } catch (execErr) {
        // Always terminate and reset the worker on crash, runtime error, or hang/timeout
        // so the serial queue never deadlocks and the next retry starts fresh!
        this.reset();
        throw execErr;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      if (ret !== 0) {
        this.reset();
        throw new Error(`Audio decode exited with code ${ret}`);
      }

      const rawBytes = await ffmpeg.readFile(outPath);
      try {
        await ffmpeg.deleteFile(outPath);
      } catch (_) {}

      // Copy into JS-owned buffers BEFORE potentially recycling the WASM worker
      let result = { left: new Float32Array(0), right: new Float32Array(0), sampleRate, frames: 0, duration: 0 };
      if (rawBytes && rawBytes.byteLength >= 8) {
        const aligned = rawBytes.byteOffset % 4 === 0
          ? rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength)
          : new Uint8Array(rawBytes).buffer;
        const interleaved = new Float32Array(aligned);
        const frames = Math.floor(interleaved.length / 2);
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);

        for (let i = 0; i < frames; i++) {
          left[i] = interleaved[i * 2];
          right[i] = interleaved[i * 2 + 1];
        }

        result = {
          left,
          right,
          sampleRate,
          frames,
          duration: frames / sampleRate,
        };
      }

      // Proactively recycle the long-lived audio WASM worker every ~8 minutes (60 x 8s chunks)
      // to prevent Emscripten heap/FS growth from silently killing audio around ~15 minutes!
      this.execCount++;
      if (this.maxExecsBeforeRecycle > 0 && this.execCount >= this.maxExecsBeforeRecycle) {
        console.log(`[VLC WASM] Recycling audio decoder worker after ${this.execCount} chunks to keep memory flat`);
        this.reset();
      }

      return result;
    }, shouldCancel);
  }

  /**
   * Extract an embedded subtitle stream (SRT, ASS, WebVTT, mov_text, etc.) via FFmpeg WASM
   * Fallback when MKV uses compression or when file is MP4/MOV/TS.
   */
  async extractSubtitleStream(file, subtitleStreamIndex, onProgress = null) {
    return this.enqueue(async () => {
      const ffmpeg = await this.ensureLoaded();
      const inputPath = await this.mountFileInternal(file);
      const outPath = '/vlc_sub_extract.ass';

      try {
        await ffmpeg.deleteFile(outPath);
      } catch (_) {}

      const progressHandler = ({ progress }) => {
        if (onProgress && isFinite(progress)) {
          onProgress(Math.min(99, Math.max(0, Math.round(progress * 100))));
        }
      };
      this.progressListeners.add(progressHandler);

      try {
        let ret = await ffmpeg.exec([
          '-i', inputPath,
          '-vn', '-an', '-dn',
          '-map', `0:s:${subtitleStreamIndex}`,
          '-f', 'ass',
          outPath,
        ]);

        let formatExt = 'ass';
        if (ret !== 0) {
          // Fallback to srt output
          formatExt = 'srt';
          ret = await ffmpeg.exec([
            '-i', inputPath,
            '-vn', '-an', '-dn',
            '-map', `0:s:${subtitleStreamIndex}`,
            '-f', 'srt',
            '/vlc_sub_extract.srt',
          ]);
          if (ret !== 0) {
            throw new Error(`Subtitle extraction failed with code ${ret}`);
          }
        }

        const targetFile = formatExt === 'ass' ? outPath : '/vlc_sub_extract.srt';
        const rawText = await ffmpeg.readFile(targetFile, 'utf8');
        try {
          await ffmpeg.deleteFile(targetFile);
        } catch (_) {}

        const parsed = parseVlcSubtitles(rawText, `embedded.${formatExt}`);
        if (onProgress) onProgress(100);
        return parsed;
      } finally {
        this.progressListeners.delete(progressHandler);
      }
    });
  }

  /**
   * Remux or transcode container to browser-playable MP4 when native <video> rejects the container/video codec
   * (e.g. .avi, .flv, .ts, .wmv, MPEG-2, DivX, or MKV rejected by Safari/Firefox).
   */
  async remuxToPlayableMp4(file, audioStreamIndex = 0, copyVideo = true, onProgress = null) {
    return this.enqueue(async () => {
      const ffmpeg = await this.ensureLoaded();
      const inputPath = await this.mountFileInternal(file);
      const outPath = '/vlc_remux.mp4';

      try {
        await ffmpeg.deleteFile(outPath);
      } catch (_) {}

      const progressHandler = ({ progress }) => {
        if (onProgress && isFinite(progress)) {
          onProgress(Math.min(99, Math.max(0, Math.round(progress * 100))));
        }
      };
      this.progressListeners.add(progressHandler);

      try {
        const videoArgs = copyVideo
          ? ['-c:v', 'copy']
          : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p'];

        const mapArgs = audioStreamIndex >= 0
          ? ['-map', '0:v:0', '-map', `0:a:${audioStreamIndex}?`, '-c:a', 'aac', '-ac', '2', '-b:a', '192k']
          : ['-map', '0:v:0', '-an'];

        const ret = await ffmpeg.exec([
          '-i', inputPath,
          '-sn', '-dn',
          ...videoArgs,
          ...mapArgs,
          '-movflags', '+faststart',
          outPath,
        ]);

        if (ret !== 0) {
          throw new Error(`Remux exited with code ${ret}`);
        }

        const bytes = await ffmpeg.readFile(outPath);
        try {
          await ffmpeg.deleteFile(outPath);
        } catch (_) {}

        if (onProgress) onProgress(100);
        const safeBytes =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes
            : bytes.slice();
        const blob = new Blob([safeBytes], { type: 'video/mp4' });
        return URL.createObjectURL(blob);
      } finally {
        this.progressListeners.delete(progressHandler);
      }
    });
  }

  /**
   * Build ordered list of RFC 6381 MediaSource MIME candidates from an fMP4 moov box.
   * For HEVC, checks both hvc1 and hev1 (Windows Edge/Safari/Chrome hardware decoders often accept hvc1 while rejecting hev1).
   */
  detectFmp4VideoMimeCandidates(bytes, fallbackCodecId = '') {
    const candidates = [];
    try {
      const scanLen = Math.min(bytes.byteLength, 16384);
      const latin = new TextDecoder('latin1').decode(bytes.subarray(0, scanLen));

      // H.264 / AVC: avcC box -> avc1.PPCCLL
      const avcIdx = latin.indexOf('avcC');
      if (avcIdx >= 0 && avcIdx + 8 < bytes.byteLength) {
        const profile = bytes[avcIdx + 5].toString(16).padStart(2, '0');
        const compat = bytes[avcIdx + 6].toString(16).padStart(2, '0');
        const level = bytes[avcIdx + 7].toString(16).padStart(2, '0');
        candidates.push(`video/mp4; codecs="avc1.${profile}${compat}${level}"`);
      }

      // HEVC / H.265: hvcC box (ISO/IEC 14496-15)
      const hvcIdx = latin.indexOf('hvcC');
      if (hvcIdx >= 0 && hvcIdx + 17 < bytes.byteLength) {
        const b1 = bytes[hvcIdx + 5];
        const space = ['', 'A', 'B', 'C'][(b1 >> 6) & 0x03] || '';
        const profileIdc = b1 & 0x1f;
        const tier = (b1 & 0x20) ? 'H' : 'L';
        const levelIdc = bytes[hvcIdx + 16];
        const compatBytes = ((bytes[hvcIdx + 6] << 24) | (bytes[hvcIdx + 7] << 16) | (bytes[hvcIdx + 8] << 8) | bytes[hvcIdx + 9]) >>> 0;
        let compatRev = 0;
        for (let i = 0; i < 32; i++) {
          if (compatBytes & (1 << i)) compatRev |= (1 << (31 - i));
        }
        const compatHex = (compatRev >>> 0).toString(16);

        // Read actual 6-byte general_constraint_indicator_flags (drop trailing zeros per RFC 6381)
        const constraintBytes = [];
        for (let i = 10; i <= 15; i++) {
          constraintBytes.push(bytes[hvcIdx + i]);
        }
        while (constraintBytes.length > 1 && constraintBytes[constraintBytes.length - 1] === 0) {
          constraintBytes.pop();
        }
        const constraintStr = constraintBytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('.');

        // Match the ACTUAL sample entry box tag inside the remuxed fMP4 bytes first
        // so addSourceBuffer(mime) always agrees with the container box!
        const hasHvc1 = latin.includes('hvc1');
        const hasHev1 = latin.includes('hev1');
        const orderedTags = hasHvc1 && !hasHev1
          ? ['hvc1']
          : hasHev1 && !hasHvc1
            ? ['hev1']
            : ['hvc1', 'hev1'];
        for (const tag of orderedTags) {
          candidates.push(`video/mp4; codecs="${tag}.${space}${profileIdc}.${compatHex}.${tier}${levelIdc}.${constraintStr}"`);
          candidates.push(`video/mp4; codecs="${tag}.${space}${profileIdc}.${compatHex}.${tier}${levelIdc}.B0"`);
        }
      }

      // VP9: vpcC box
      const vpcIdx = latin.indexOf('vpcC');
      if (vpcIdx >= 0 && vpcIdx + 11 < bytes.byteLength) {
        const profile = String(bytes[vpcIdx + 8]).padStart(2, '0');
        const level = String(bytes[vpcIdx + 9]).padStart(2, '0');
        const bitDepth = String((bytes[vpcIdx + 10] >> 4) & 0x0f).padStart(2, '0');
        candidates.push(`video/mp4; codecs="vp09.${profile}.${level}.${bitDepth}"`);
      }

      // AV1: av1C box
      const av1Idx = latin.indexOf('av1C');
      if (av1Idx >= 0 && av1Idx + 6 < bytes.byteLength) {
        const profile = (bytes[av1Idx + 5] >> 5) & 0x07;
        const level = bytes[av1Idx + 5] & 0x1f;
        const tier = (bytes[av1Idx + 6] & 0x80) ? 'H' : 'M';
        candidates.push(`video/mp4; codecs="av01.${profile}.${String(level).padStart(2, '0')}${tier}.08"`);
      }
    } catch (e) {
      console.debug('[VLC MSE] Codec inspect fallback:', e);
    }

    if (candidates.length === 0) {
      const lower = String(fallbackCodecId).toLowerCase();
      if (lower.includes('hevc') || lower.includes('h265')) {
        candidates.push(
          'video/mp4; codecs="hvc1.1.6.L120.B0"',
          'video/mp4; codecs="hev1.1.6.L120.B0"',
          'video/mp4; codecs="hvc1.2.4.L120.B0"',
          'video/mp4; codecs="hev1.2.4.L120.B0"'
        );
      } else if (lower.includes('vp9')) {
        candidates.push('video/mp4; codecs="vp09.00.41.08"');
      } else if (lower.includes('av1')) {
        candidates.push('video/mp4; codecs="av01.0.08M.08"');
      } else {
        candidates.push('video/mp4; codecs="avc1.640028"');
      }
    }

    return [...new Set(candidates)];
  }

  detectFmp4VideoMime(bytes, fallbackCodecId = '') {
    return this.detectFmp4VideoMimeCandidates(bytes, fallbackCodecId)[0];
  }

  /**
   * Stream-copy remux an MKV Cluster slice into fragmented MP4 for MediaSource playback.
   * Works on multi-GB MKVs with ~20MB memory footprint!
   */
  async remuxMkvSliceToFmp4(minimalHeaderBytes, clusterSliceBytes, copyVideo = true, fallbackCodecId = '') {
    return this.enqueue(async () => {
      const ffmpeg = await this.ensureLoaded();
      const sliceMkvPath = '/vlc_slice.mkv';
      const sliceMp4Path = '/vlc_slice.mp4';

      try { await ffmpeg.deleteFile(sliceMkvPath); } catch (_) {}
      try { await ffmpeg.deleteFile(sliceMp4Path); } catch (_) {}

      const combined = new Uint8Array(minimalHeaderBytes.byteLength + clusterSliceBytes.byteLength);
      combined.set(minimalHeaderBytes, 0);
      combined.set(clusterSliceBytes, minimalHeaderBytes.byteLength);

      await ffmpeg.writeFile(sliceMkvPath, combined);

      const isHevc = /hevc|h265/i.test(String(fallbackCodecId));
      const videoArgs = copyVideo
        ? ['-c:v', 'copy', ...(isHevc ? ['-tag:v', 'hvc1'] : [])]
        : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p'];

      let ret = await ffmpeg.exec([
        '-i', sliceMkvPath,
        '-map', '0:v:0',
        ...videoArgs,
        '-an', '-sn', '-dn',
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        sliceMp4Path,
      ]);

      // If -tag:v hvc1 copy failed on a rare bitstream, retry plain copy without tag override
      if (ret !== 0 && copyVideo && isHevc) {
        try { await ffmpeg.deleteFile(sliceMp4Path); } catch (_) {}
        ret = await ffmpeg.exec([
          '-i', sliceMkvPath,
          '-map', '0:v:0',
          '-c:v', 'copy',
          '-an', '-sn', '-dn',
          '-f', 'mp4',
          '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
          sliceMp4Path,
        ]);
      }

      try { await ffmpeg.deleteFile(sliceMkvPath); } catch (_) {}

      if (ret !== 0) {
        throw new Error(`Slice remux exited with code ${ret}`);
      }

      const bytes = await ffmpeg.readFile(sliceMp4Path);
      try { await ffmpeg.deleteFile(sliceMp4Path); } catch (_) {}

      const mimeCandidates = this.detectFmp4VideoMimeCandidates(bytes, fallbackCodecId);
      return { bytes, mimeCodec: mimeCandidates[0], mimeCandidates };
    });
  }
}

export const vlcWasmCore = new VlcWasmCore();
// Dedicated parallel worker for low-latency audio decoding so audio seeks never wait behind MSE video remuxes.
// Proactively recycles every 60 chunks (~8 min) with a 12s hang timeout so marathon movies never lose sound at ~15 min.
export const vlcAudioWasmCore = new VlcWasmCore({ maxExecsBeforeRecycle: 60, execTimeoutMs: 12000 });
