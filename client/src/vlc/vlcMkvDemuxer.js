/**
 * VLC-Style Matroska (MKV / WebM) EBML Demuxer
 * Directly ported from VLC source architecture:
 *  - vlc/modules/demux/mkv/matroska_segment_parse.cpp (ParseInfo, ParseTracks, ParseTrackEntry, ParseSeekHead)
 *  - vlc/modules/demux/mkv/matroska_segment.cpp (LoadCues, BlockGroup / SimpleBlock / Lacing / BlockDuration)
 */

import {
  resolveVlcLanguage,
  resolveVlcCodecInfo,
  formatAudioChannelsLabel,
} from './vlcCodecs.js';
import { parseAssTextAndMetadata } from './vlcSubtitleParser.js';

// EBML Element IDs matching libmatroska / VLC's matroska_segment_parse.cpp
const ID_EBML_HEADER = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_TRACK = 0xf7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CUE_RELATIVE_POSITION = 0xf0;
const ID_CLUSTER = 0x1f43b675;

const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TITLE = 0x7ba9;

const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_UID = 0x73c5;
const ID_TRACK_TYPE = 0x83;
const ID_TRACK_FLAG_ENABLED = 0xb9;
const ID_TRACK_FLAG_DEFAULT = 0x88;
const ID_TRACK_FLAG_FORCED = 0x55aa;
const ID_TRACK_DEFAULT_DURATION = 0x23e383;
const ID_TRACK_CODEC_ID = 0x86;
const ID_TRACK_CODEC_PRIVATE = 0x63a2;
const ID_TRACK_CODEC_NAME = 0x258688;
const ID_TRACK_NAME = 0x536e;
const ID_TRACK_LANGUAGE = 0x22b59c;
const ID_TRACK_LANGUAGE_IETF = 0x22b59d;
const ID_TRACK_VIDEO = 0xe0;
const ID_TRACK_AUDIO = 0xe1;

const ID_VIDEO_PIXEL_WIDTH = 0xb0;
const ID_VIDEO_PIXEL_HEIGHT = 0xba;

const ID_AUDIO_SAMPLING_FREQ = 0xb5;
const ID_AUDIO_OUTPUT_SAMPLING_FREQ = 0x78b5;
const ID_AUDIO_CHANNELS = 0x9f;
const ID_AUDIO_BIT_DEPTH = 0x6264;

const ID_CLUSTER_TIMECODE = 0xe7;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_DURATION = 0x9b;
const ID_REFERENCE_BLOCK = 0xfb;

function readElementId(dataView, offset, limit) {
  if (offset >= limit) return null;
  const byte = dataView.getUint8(offset);
  if (byte === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((byte & mask) === 0 && len <= 4) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || offset + len > limit) return null;

  let id = 0;
  for (let i = 0; i < len; i++) {
    id = id * 256 + dataView.getUint8(offset + i);
  }
  return { id, length: len };
}

function readVintSize(dataView, offset, limit) {
  if (offset >= limit) return null;
  const byte = dataView.getUint8(offset);
  if (byte === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((byte & mask) === 0 && len <= 8) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || offset + len > limit) return null;

  let val = byte & (mask - 1);
  let allOnes = val === (mask - 1);
  for (let i = 1; i < len; i++) {
    const b = dataView.getUint8(offset + i);
    val = val * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  return { value: val, length: len, unknownSize: allOnes };
}

function readEbmlSignedVint(dataView, offset, limit) {
  const res = readVintSize(dataView, offset, limit);
  if (!res) return null;
  // Bias subtraction for EBML signed integers (spec RFC 8794)
  const bias = Math.pow(2, res.length * 7 - 1) - 1;
  return { value: res.value - bias, length: res.length };
}

function safeReadUint(dataView, offset, length, limit = dataView.byteLength) {
  if (offset < 0 || offset + length > limit || length <= 0) return 0;
  let val = 0;
  for (let i = 0; i < length; i++) {
    val = val * 256 + dataView.getUint8(offset + i);
  }
  return val;
}

function safeReadUtf8(dataView, offset, length, limit = dataView.byteLength) {
  const actualLen = Math.min(length, Math.max(0, limit - offset));
  if (actualLen <= 0 || offset < 0) return '';
  const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset + offset, actualLen);
  let end = actualLen;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return new TextDecoder('utf-8').decode(bytes.subarray(0, end));
}

function safeReadFloat(dataView, offset, length, limit = dataView.byteLength) {
  if (offset < 0 || offset + length > limit) return 0;
  if (length === 4) return dataView.getFloat32(offset);
  if (length === 8) return dataView.getFloat64(offset);
  return 0;
}

/**
 * Parse Matroska SeekHead to locate Info/Tracks even when placed at the end of a file.
 */
function parseSeekHead(dataView, start, end) {
  const entries = [];
  let off = start;
  while (off < end - 4) {
    const el = readElementId(dataView, off, end);
    if (!el) break;
    const sz = readVintSize(dataView, off + el.length, end);
    if (!sz) break;
    const valStart = off + el.length + sz.length;
    const valEnd = Math.min(end, valStart + sz.value);

    if (el.id === ID_SEEK) {
      let sOff = valStart;
      let targetId = 0;
      let targetPos = -1;
      while (sOff < valEnd - 2) {
        const subEl = readElementId(dataView, sOff, valEnd);
        if (!subEl) break;
        const subSz = readVintSize(dataView, sOff + subEl.length, valEnd);
        if (!subSz) break;
        const subStart = sOff + subEl.length + subSz.length;
        const subEnd = Math.min(valEnd, subStart + subSz.value);

        if (subEl.id === ID_SEEK_ID) {
          targetId = safeReadUint(dataView, subStart, subSz.value, valEnd);
        } else if (subEl.id === ID_SEEK_POSITION) {
          targetPos = safeReadUint(dataView, subStart, subSz.value, valEnd);
        }
        sOff = subEnd;
      }
      if (targetId && targetPos >= 0) {
        entries.push({ id: targetId, position: targetPos });
      }
    }
    off = valEnd;
  }
  return entries;
}

function parseInfoElement(dataView, start, end, result) {
  let off = start;
  while (off < end - 4) {
    const elem = readElementId(dataView, off, end);
    if (!elem) break;
    const sizeElem = readVintSize(dataView, off + elem.length, end);
    if (!sizeElem) break;
    const valStart = off + elem.length + sizeElem.length;
    const valEnd = Math.min(end, valStart + sizeElem.value);

    if (elem.id === ID_TIMECODE_SCALE) {
      result.timecodeScale = safeReadUint(dataView, valStart, sizeElem.value, end) || 1000000;
    } else if (elem.id === ID_DURATION) {
      const rawDur = safeReadFloat(dataView, valStart, sizeElem.value, end);
      result.duration = (rawDur * result.timecodeScale) / 1e9;
    } else if (elem.id === ID_TITLE) {
      result.title = safeReadUtf8(dataView, valStart, sizeElem.value, end);
    }

    off = valEnd;
  }
}

function parseVideoSettings(dataView, start, end, track) {
  let off = start;
  while (off < end - 2) {
    const elem = readElementId(dataView, off, end);
    if (!elem) break;
    const sizeElem = readVintSize(dataView, off + elem.length, end);
    if (!sizeElem) break;
    const valStart = off + elem.length + sizeElem.length;
    const valEnd = Math.min(end, valStart + sizeElem.value);

    if (elem.id === ID_VIDEO_PIXEL_WIDTH) {
      track.width = safeReadUint(dataView, valStart, sizeElem.value, end);
    } else if (elem.id === ID_VIDEO_PIXEL_HEIGHT) {
      track.height = safeReadUint(dataView, valStart, sizeElem.value, end);
    }
    off = valEnd;
  }
}

function parseAudioSettings(dataView, start, end, track) {
  let off = start;
  while (off < end - 2) {
    const elem = readElementId(dataView, off, end);
    if (!elem) break;
    const sizeElem = readVintSize(dataView, off + elem.length, end);
    if (!sizeElem) break;
    const valStart = off + elem.length + sizeElem.length;
    const valEnd = Math.min(end, valStart + sizeElem.value);

    if (elem.id === ID_AUDIO_SAMPLING_FREQ) {
      track.samplingFrequency = safeReadFloat(dataView, valStart, sizeElem.value, end);
    } else if (elem.id === ID_AUDIO_OUTPUT_SAMPLING_FREQ) {
      track.samplingFrequency = safeReadFloat(dataView, valStart, sizeElem.value, end);
    } else if (elem.id === ID_AUDIO_CHANNELS) {
      track.channels = safeReadUint(dataView, valStart, sizeElem.value, end);
      track.channelString = formatAudioChannelsLabel(track.channels);
    } else if (elem.id === ID_AUDIO_BIT_DEPTH) {
      track.bitDepth = safeReadUint(dataView, valStart, sizeElem.value, end);
    }
    off = valEnd;
  }
}

function parseTrackEntry(dataView, start, end) {
  let off = start;
  const track = {
    number: 1,
    uid: 0,
    type: 'unknown',
    codecId: '',
    codecName: '',
    codecFourcc: '',
    codecPrivateText: '',
    name: '',
    language: 'und',
    languageName: 'Default',
    isEnabled: true,
    isDefault: false,
    isForced: false,
    defaultDurationMs: 0,
    browserNativeAudio: true,
    textBasedSubtitle: true,
    channels: 2,
    channelString: 'Stereo',
    samplingFrequency: 48000,
    bitDepth: 16,
    width: 0,
    height: 0,
  };

  let langIsIetf = false;

  while (off < end - 2) {
    const elem = readElementId(dataView, off, end);
    if (!elem) break;
    const sizeElem = readVintSize(dataView, off + elem.length, end);
    if (!sizeElem) break;
    const valStart = off + elem.length + sizeElem.length;
    const valEnd = Math.min(end, valStart + sizeElem.value);
    const valLen = valEnd - valStart;

    switch (elem.id) {
      case ID_TRACK_NUMBER:
        track.number = safeReadUint(dataView, valStart, valLen, end);
        break;
      case ID_TRACK_UID:
        track.uid = safeReadUint(dataView, valStart, valLen, end);
        break;
      case ID_TRACK_TYPE: {
        const tType = safeReadUint(dataView, valStart, valLen, end);
        if (tType === 1) track.type = 'video';
        else if (tType === 2) track.type = 'audio';
        else if (tType === 0x11 || tType === 0x21 || tType === 33) track.type = 'subtitle';
        break;
      }
      case ID_TRACK_FLAG_ENABLED:
        track.isEnabled = safeReadUint(dataView, valStart, valLen, end) === 1;
        break;
      case ID_TRACK_FLAG_DEFAULT:
        track.isDefault = safeReadUint(dataView, valStart, valLen, end) === 1;
        break;
      case ID_TRACK_FLAG_FORCED:
        track.isForced = safeReadUint(dataView, valStart, valLen, end) === 1;
        break;
      case ID_TRACK_DEFAULT_DURATION:
        track.defaultDurationMs = Math.round(safeReadUint(dataView, valStart, valLen, end) / 1e6);
        break;
      case ID_TRACK_CODEC_ID: {
        track.codecId = safeReadUtf8(dataView, valStart, valLen, end);
        const info = resolveVlcCodecInfo(track.codecId);
        track.codecName = info.label;
        track.codecFourcc = info.fourcc;
        track.browserNativeAudio = info.browserNative === true;
        track.textBasedSubtitle = info.textBased !== false;
        break;
      }
      case ID_TRACK_CODEC_PRIVATE:
        // Needed for ASS/SSA style headers
        track.codecPrivateText = safeReadUtf8(dataView, valStart, valLen, end);
        break;
      case ID_TRACK_CODEC_NAME:
        if (!track.codecName) {
          track.codecName = safeReadUtf8(dataView, valStart, valLen, end);
        }
        break;
      case ID_TRACK_NAME:
        track.name = safeReadUtf8(dataView, valStart, valLen, end);
        break;
      case ID_TRACK_LANGUAGE:
        if (!langIsIetf) {
          track.language = safeReadUtf8(dataView, valStart, valLen, end);
          track.languageName = resolveVlcLanguage(track.language);
        }
        break;
      case ID_TRACK_LANGUAGE_IETF:
        langIsIetf = true;
        track.language = safeReadUtf8(dataView, valStart, valLen, end);
        track.languageName = resolveVlcLanguage(track.language);
        break;
      case ID_TRACK_VIDEO:
        parseVideoSettings(dataView, valStart, valEnd, track);
        break;
      case ID_TRACK_AUDIO:
        parseAudioSettings(dataView, valStart, valEnd, track);
        break;
      default:
        break;
    }

    off = valEnd;
  }

  if (!track.name) {
    if (track.type === 'audio') {
      track.name = `${track.languageName} (${track.channelString || 'Stereo'})`;
    } else if (track.type === 'subtitle') {
      track.name = `${track.languageName} • ${track.codecName || 'Subtitles'}`;
    } else {
      track.name = `${track.width}x${track.height} (${track.codecName})`;
    }
  }

  return track;
}

function parseTracksElement(dataView, start, end, result) {
  let off = start;
  while (off < end - 4) {
    const elem = readElementId(dataView, off, end);
    if (!elem) break;
    const sizeElem = readVintSize(dataView, off + elem.length, end);
    if (!sizeElem) break;
    const valStart = off + elem.length + sizeElem.length;
    const valEnd = Math.min(end, valStart + sizeElem.value);

    if (elem.id === ID_TRACK_ENTRY) {
      const track = parseTrackEntry(dataView, valStart, valEnd);
      if (track) {
        if (track.type === 'video' && !result.videoTrack) {
          result.videoTrack = track;
        } else if (track.type === 'audio') {
          track.streamIndex = result.audioTracks.length;
          result.audioTracks.push(track);
        } else if (track.type === 'subtitle') {
          track.streamIndex = result.subtitleTracks.length;
          result.subtitleTracks.push(track);
        }
      }
    }
    off = valEnd;
  }
}

/**
 * Parse Matroska Cues (keyframe seek index) ported from VLC LoadCues (matroska_segment.cpp).
 */
function parseCuesElement(dataView, start, end, timecodeScale, segmentDataStart, preferredTrackNumber = null) {
  const cues = [];
  const scaleSec = (timecodeScale || 1000000) / 1e9;
  let off = start;

  while (off < end - 3) {
    const el = readElementId(dataView, off, end);
    if (!el) break;
    const sz = readVintSize(dataView, off + el.length, end);
    if (!sz) break;
    const valStart = off + el.length + sz.length;
    const valEnd = Math.min(end, valStart + sz.value);

    if (el.id === ID_CUE_POINT) {
      let cOff = valStart;
      let cueTimeSec = -1;
      const trackPositions = [];

      while (cOff < valEnd - 2) {
        const subEl = readElementId(dataView, cOff, valEnd);
        if (!subEl) break;
        const subSz = readVintSize(dataView, cOff + subEl.length, valEnd);
        if (!subSz) break;
        const subStart = cOff + subEl.length + subSz.length;
        const subEnd = Math.min(valEnd, subStart + subSz.value);

        if (subEl.id === ID_CUE_TIME) {
          cueTimeSec = safeReadUint(dataView, subStart, subSz.value, valEnd) * scaleSec;
        } else if (subEl.id === ID_CUE_TRACK_POSITIONS) {
          let tpOff = subStart;
          let trackNum = 0;
          let clusterRelPos = -1;
          let blockRelPos = 0;
          while (tpOff < subEnd - 2) {
            const tpEl = readElementId(dataView, tpOff, subEnd);
            if (!tpEl) break;
            const tpSz = readVintSize(dataView, tpOff + tpEl.length, subEnd);
            if (!tpSz) break;
            const tpStart = tpOff + tpEl.length + tpSz.length;
            const tpEnd = Math.min(subEnd, tpStart + tpSz.value);

            if (tpEl.id === ID_CUE_TRACK) {
              trackNum = safeReadUint(dataView, tpStart, tpSz.value, subEnd);
            } else if (tpEl.id === ID_CUE_CLUSTER_POSITION) {
              clusterRelPos = safeReadUint(dataView, tpStart, tpSz.value, subEnd);
            } else if (tpEl.id === ID_CUE_RELATIVE_POSITION) {
              blockRelPos = safeReadUint(dataView, tpStart, tpSz.value, subEnd);
            }
            tpOff = tpEnd;
          }
          if (clusterRelPos >= 0) {
            trackPositions.push({ trackNum, clusterOffset: segmentDataStart + clusterRelPos, relativePos: blockRelPos });
          }
        }
        cOff = subEnd;
      }

      if (cueTimeSec >= 0 && trackPositions.length > 0) {
        const chosen = preferredTrackNumber
          ? (trackPositions.find((p) => p.trackNum === preferredTrackNumber) || trackPositions[0])
          : trackPositions[0];
        cues.push({
          timeSec: cueTimeSec,
          clusterOffset: chosen.clusterOffset,
          relativePos: chosen.relativePos || 0,
        });
      }
    }
    off = valEnd;
  }

  return cues;
}

/**
 * Build minimal valid standalone MKV header (EBML + unknown-size Segment + Info + Tracks)
 * so any Cluster byte slice can be remuxed cleanly by FFmpeg WASM without reading attachments.
 */
function assembleMinimalMkvHeader(ebmlBytes, infoBytes, tracksBytes) {
  if (!ebmlBytes || !tracksBytes) return null;
  // Unknown-size Matroska Segment ID + 8-byte VINT unknown length
  const segmentHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const infoLen = infoBytes ? infoBytes.byteLength : 0;
  const out = new Uint8Array(ebmlBytes.byteLength + segmentHeader.byteLength + infoLen + tracksBytes.byteLength);
  let pos = 0;
  out.set(ebmlBytes, pos); pos += ebmlBytes.byteLength;
  out.set(segmentHeader, pos); pos += segmentHeader.byteLength;
  if (infoBytes) {
    out.set(infoBytes, pos); pos += infoLen;
  }
  out.set(tracksBytes, pos);
  return out;
}

/**
 * Main VLC-inspired Matroska Segment Header Demuxer.
 * Reads header and follows SeekHead if Tracks/Info/Cues reside past the initial 4MB slice.
 */
export async function demuxMkvHeader(file) {
  if (!file) return null;

  const headSize = Math.min(file.size, 4 * 1024 * 1024);
  const headBuf = await file.slice(0, headSize).arrayBuffer();
  const dataView = new DataView(headBuf);
  const limit = headBuf.byteLength;

  const rootId = readElementId(dataView, 0, limit);
  if (!rootId || rootId.id !== ID_EBML_HEADER) {
    return null; // Not Matroska/WebM
  }

  const result = {
    isMkv: true,
    fileName: file.name,
    fileSize: file.size,
    title: null,
    duration: 0,
    timecodeScale: 1000000,
    segmentDataStart: 0,
    firstClusterOffset: 0,
    minimalMkvHeader: null,
    videoTrack: null,
    audioTracks: [],
    subtitleTracks: [],
    seekEntries: [],
    cues: [],
  };

  try {
    const ebmlSize = readVintSize(dataView, rootId.length, limit);
    if (!ebmlSize) return result;
    const ebmlEnd = rootId.length + ebmlSize.length + ebmlSize.value;
    const ebmlBytes = new Uint8Array(headBuf, 0, Math.min(ebmlEnd, limit));
    let offset = ebmlEnd;

    while (offset < limit - 4) {
      const segId = readElementId(dataView, offset, limit);
      if (!segId) break;
      if (segId.id === ID_SEGMENT) {
        offset += segId.length;
        const segSize = readVintSize(dataView, offset, limit);
        if (!segSize) break;
        offset += segSize.length;
        result.segmentDataStart = offset;
        break;
      }
      offset++;
    }

    let foundInfo = false;
    let foundTracks = false;
    let infoBytes = null;
    let tracksBytes = null;
    let rawCuesSlice = null;

    while (offset < limit - 8) {
      const elem = readElementId(dataView, offset, limit);
      if (!elem) break;
      const sizeElem = readVintSize(dataView, offset + elem.length, limit);
      if (!sizeElem) break;
      const elemDataStart = offset + elem.length + sizeElem.length;
      const elemDataEnd = Math.min(limit, elemDataStart + sizeElem.value);

      if (elem.id === ID_SEEK_HEAD) {
        result.seekEntries.push(...parseSeekHead(dataView, elemDataStart, elemDataEnd));
      } else if (elem.id === ID_INFO) {
        infoBytes = new Uint8Array(headBuf, offset, elemDataEnd - offset);
        parseInfoElement(dataView, elemDataStart, elemDataEnd, result);
        foundInfo = true;
      } else if (elem.id === ID_TRACKS) {
        tracksBytes = new Uint8Array(headBuf, offset, elemDataEnd - offset);
        parseTracksElement(dataView, elemDataStart, elemDataEnd, result);
        foundTracks = true;
      } else if (elem.id === ID_CUES) {
        rawCuesSlice = { view: dataView, start: elemDataStart, end: elemDataEnd };
      } else if (elem.id === ID_CLUSTER) {
        result.firstClusterOffset = offset;
        break;
      }

      offset = elemDataEnd;
    }

    // Follow SeekHead if Info, Tracks, or Cues sit outside the first 4MB
    if (result.seekEntries.length > 0 && result.segmentDataStart > 0) {
      for (const seek of result.seekEntries) {
        const needsInfo = seek.id === ID_INFO && !foundInfo;
        const needsTracks = seek.id === ID_TRACKS && !foundTracks;
        const needsCues = seek.id === ID_CUES && !rawCuesSlice;
        if (!needsInfo && !needsTracks && !needsCues) continue;

        const absPos = result.segmentDataStart + seek.position;
        if (absPos >= file.size - 8) continue;

        const probeBuf = await file.slice(absPos, Math.min(file.size, absPos + 64)).arrayBuffer();
        const probeDv = new DataView(probeBuf);
        const el = readElementId(probeDv, 0, probeBuf.byteLength);
        const sz = el ? readVintSize(probeDv, el.length, probeBuf.byteLength) : null;
        if (!el || !sz) continue;

        const fullLen = Math.min(file.size - absPos, el.length + sz.length + sz.value, 4 * 1024 * 1024);
        const sliceBuf = await file.slice(absPos, absPos + fullLen).arrayBuffer();
        const dv = new DataView(sliceBuf);
        const s = el.length + sz.length;
        const e = Math.min(sliceBuf.byteLength, s + sz.value);

        if (needsTracks && el.id === ID_TRACKS) {
          tracksBytes = new Uint8Array(sliceBuf, 0, e);
          parseTracksElement(dv, s, e, result);
          foundTracks = true;
        } else if (needsInfo && el.id === ID_INFO) {
          infoBytes = new Uint8Array(sliceBuf, 0, e);
          parseInfoElement(dv, s, e, result);
          foundInfo = true;
        } else if (needsCues && el.id === ID_CUES) {
          const videoTrackNum = result.videoTrack?.number || null;
          result.cues = parseCuesElement(dv, s, e, result.timecodeScale, result.segmentDataStart, videoTrackNum);
        }
      }
    }

    if (rawCuesSlice && result.cues.length === 0) {
      const videoTrackNum = result.videoTrack?.number || null;
      result.cues = parseCuesElement(
        rawCuesSlice.view,
        rawCuesSlice.start,
        rawCuesSlice.end,
        result.timecodeScale,
        result.segmentDataStart,
        videoTrackNum
      );
    }

    result.minimalMkvHeader = assembleMinimalMkvHeader(ebmlBytes, infoBytes, tracksBytes);
  } catch (err) {
    console.warn('[VLC MKV Demuxer] Header warning:', err);
  }

  return result;
}

/**
 * Scan MKV Clusters directly via small File.slice reads if file lacks Cues index.
 */
async function scanClusterBoundaries(file, startPos, timecodeScale = 1000000) {
  const clusters = [];
  const scaleSec = (timecodeScale || 1000000) / 1e9;
  let pos = startPos;

  while (pos < file.size - 16) {
    const hdrBuf = await file.slice(pos, Math.min(file.size, pos + 64)).arrayBuffer();
    const dv = new DataView(hdrBuf);
    const el = readElementId(dv, 0, hdrBuf.byteLength);
    if (!el) break;
    const sz = readVintSize(dv, el.length, hdrBuf.byteLength);
    if (!sz) break;
    const dataStart = el.length + sz.length;
    const totalElSize = sz.unknownSize ? (file.size - pos) : (dataStart + sz.value);

    if (el.id === ID_CLUSTER) {
      let timeSec = clusters.length > 0 ? clusters[clusters.length - 1].timeSec : 0;
      const tcEl = readElementId(dv, dataStart, hdrBuf.byteLength);
      if (tcEl && tcEl.id === ID_CLUSTER_TIMECODE) {
        const tcSz = readVintSize(dv, dataStart + tcEl.length, hdrBuf.byteLength);
        if (tcSz) {
          const tcVal = safeReadUint(dv, dataStart + tcEl.length + tcSz.length, tcSz.value, hdrBuf.byteLength);
          timeSec = tcVal * scaleSec;
        }
      }
      clusters.push({ timeSec, clusterOffset: pos });
      if (sz.unknownSize) break;
    }
    pos += Math.max(4, totalElSize);
  }

  return clusters;
}

/**
 * Build MSE-ready ~12s keyframe/Cluster segment plan covering the full MKV file.
 */
export async function buildMkvSegmentPlan(file, mediaInfo, targetSegmentSec = 12) {
  if (!file || !mediaInfo?.isMkv) return [];

  let points = Array.isArray(mediaInfo.cues) && mediaInfo.cues.length > 0
    ? [...mediaInfo.cues]
    : [];

  if (points.length === 0 && mediaInfo.firstClusterOffset > 0) {
    points = await scanClusterBoundaries(file, mediaInfo.firstClusterOffset, mediaInfo.timecodeScale);
  }

  if (points.length === 0) return [];

  // Deduplicate by clusterOffset and ensure monotonic increasing offsets
  points.sort((a, b) => (a.clusterOffset - b.clusterOffset) || (a.timeSec - b.timeSec));
  const unique = [];
  for (const pt of points) {
    if (unique.length === 0 || pt.clusterOffset > unique[unique.length - 1].clusterOffset) {
      unique.push(pt);
    }
  }

  // Group Cue/Cluster points into ~targetSegmentSec spans
  const segments = [];
  let startIdx = 0;
  for (let i = 1; i < unique.length; i++) {
    if (unique[i].timeSec - unique[startIdx].timeSec >= targetSegmentSec) {
      segments.push({
        index: segments.length,
        startTimeSec: unique[startIdx].timeSec,
        endTimeSec: unique[i].timeSec,
        startOffset: unique[startIdx].clusterOffset,
        endOffset: unique[i].clusterOffset,
      });
      startIdx = i;
    }
  }

  // Final segment through EOF
  const totalDur = mediaInfo.duration > 0 ? mediaInfo.duration : (unique[unique.length - 1].timeSec + 5);
  segments.push({
    index: segments.length,
    startTimeSec: unique[startIdx].timeSec,
    endTimeSec: Math.max(unique[startIdx].timeSec + 0.5, totalDur),
    startOffset: unique[startIdx].clusterOffset,
    endOffset: file.size,
  });

  return segments;
}

/**
 * Find exact MKV PTS (in seconds) of the first video keyframe inside a Cluster slice.
 * Guarantees MSE timestampOffset aligns to the actual video IDR frame emitted by FFmpeg,
 * even if the Cluster starts with audio blocks or non-keyframe P/B frames.
 */
export function findFirstVideoKeyframeTimeSec(clusterBytes, videoTrackNumber, timecodeScale = 1000000) {
  if (!clusterBytes || clusterBytes.byteLength < 16) return null;
  const view = new DataView(clusterBytes.buffer, clusterBytes.byteOffset, clusterBytes.byteLength);
  const len = Math.min(clusterBytes.byteLength, 2 * 1024 * 1024);
  const scaleSec = (timecodeScale || 1000000) / 1e9;

  let pos = 0;
  let clusterTimecode = 0;
  let firstAnyVideoSec = null;

  while (pos < len - 4) {
    const elem = readElementId(view, pos, len);
    if (!elem) break;
    const sz = readVintSize(view, pos + elem.length, len);
    if (!sz) break;
    const dataStart = pos + elem.length + sz.length;
    const elemSize = sz.unknownSize ? (len - dataStart) : sz.value;
    const dataEnd = Math.min(len, dataStart + elemSize);

    if (elem.id === ID_CLUSTER) {
      pos = dataStart;
      continue;
    }

    if (elem.id === ID_CLUSTER_TIMECODE) {
      clusterTimecode = safeReadUint(view, dataStart, elemSize, len);
      pos = dataEnd;
      continue;
    }

    if (elem.id === ID_SIMPLE_BLOCK) {
      const tVint = readVintSize(view, dataStart, dataEnd);
      if (tVint && (!videoTrackNumber || tVint.value === videoTrackNumber)) {
        const hdr = dataStart + tVint.length;
        if (hdr + 3 <= dataEnd) {
          const relTc = view.getInt16(hdr);
          const flags = view.getUint8(hdr + 2);
          const ptsSec = Math.max(0, (clusterTimecode + relTc) * scaleSec);
          if (firstAnyVideoSec === null) firstAnyVideoSec = ptsSec;
          if ((flags & 0x80) !== 0) {
            return ptsSec;
          }
        }
      }
      pos = dataEnd;
      continue;
    }

    if (elem.id === ID_BLOCK_GROUP) {
      let bgPos = dataStart;
      let blockPts = null;
      let hasRef = false;
      while (bgPos < dataEnd - 3) {
        const subEl = readElementId(view, bgPos, dataEnd);
        if (!subEl) break;
        const subSz = readVintSize(view, bgPos + subEl.length, dataEnd);
        if (!subSz) break;
        const subStart = bgPos + subEl.length + subSz.length;
        const subEnd = Math.min(dataEnd, subStart + subSz.value);

        if (subEl.id === ID_BLOCK) {
          const tVint = readVintSize(view, subStart, subEnd);
          if (tVint && (!videoTrackNumber || tVint.value === videoTrackNumber)) {
            const hdr = subStart + tVint.length;
            if (hdr + 3 <= subEnd) {
              const relTc = view.getInt16(hdr);
              blockPts = Math.max(0, (clusterTimecode + relTc) * scaleSec);
              if (firstAnyVideoSec === null) firstAnyVideoSec = blockPts;
            }
          }
        } else if (subEl.id === ID_REFERENCE_BLOCK) {
          hasRef = true;
        }
        bgPos = subEnd;
      }
      if (blockPts !== null && !hasRef) {
        return blockPts;
      }
      pos = dataEnd;
      continue;
    }

    pos = dataEnd;
  }

  return firstAnyVideoSec;
}

/**
 * Unpack laced frames from a Matroska Block/SimpleBlock (ported from VLC Block Lacing logic)
 * Flags bits (byte 3 of Block header):
 *  0x00 = No lacing
 *  0x02 = Xiph lacing
 *  0x04 = Fixed-size lacing
 *  0x06 = EBML lacing
 */
function unpackLacedFrames(view, payloadStart, payloadEnd, flags) {
  const lacingType = (flags & 0x06) >> 1;
  if (lacingType === 0 || payloadStart >= payloadEnd) {
    return [[payloadStart, payloadEnd]];
  }

  const numFrames = view.getUint8(payloadStart) + 1;
  let pos = payloadStart + 1;
  const sizes = [];

  if (lacingType === 2) {
    // Fixed-size lacing
    const total = payloadEnd - pos;
    const each = Math.floor(total / numFrames);
    const frames = [];
    for (let i = 0; i < numFrames; i++) {
      frames.push([pos + i * each, i === numFrames - 1 ? payloadEnd : pos + (i + 1) * each]);
    }
    return frames;
  }

  if (lacingType === 1) {
    // Xiph lacing
    let used = 0;
    for (let i = 0; i < numFrames - 1 && pos < payloadEnd; i++) {
      let sz = 0;
      while (pos < payloadEnd) {
        const b = view.getUint8(pos++);
        sz += b;
        if (b !== 255) break;
      }
      sizes.push(sz);
      used += sz;
    }
    sizes.push(Math.max(0, payloadEnd - pos - used));
  } else if (lacingType === 3) {
    // EBML lacing
    const first = readVintSize(view, pos, payloadEnd);
    if (!first) return [[payloadStart, payloadEnd]];
    pos += first.length;
    let prev = first.value;
    sizes.push(prev);
    let used = prev;

    for (let i = 1; i < numFrames - 1 && pos < payloadEnd; i++) {
      const delta = readEbmlSignedVint(view, pos, payloadEnd);
      if (!delta) break;
      pos += delta.length;
      prev += delta.value;
      sizes.push(prev);
      used += prev;
    }
    sizes.push(Math.max(0, payloadEnd - pos - used));
  }

  const frames = [];
  let fPos = pos;
  for (const sz of sizes) {
    const end = Math.min(payloadEnd, fPos + Math.max(0, sz));
    frames.push([fPos, end]);
    fPos = end;
  }
  return frames;
}

/**
 * Extract all cues for a selected embedded MKV subtitle track directly in-browser
 * using VLC chunk-streaming I/O over HTML5 File.slice() (supports multi-GB MKVs with low RAM).
 */
export async function extractMkvSubtitleTrack(file, trackInfo, timecodeScale = 1000000, onProgress = null) {
  if (!file || !trackInfo) return null;

  const targetTrackNumber = trackInfo.number;
  const scaleFactorMs = (timecodeScale || 1000000) / 1e6;
  const isAss = (trackInfo.codecId || '').toUpperCase().includes('ASS') ||
    (trackInfo.codecId || '').toUpperCase().includes('SSA');

  try {
    const cues = [];
    const CHUNK_SIZE = 8 * 1024 * 1024;
    let fileOffset = 0;
    let currentClusterTimecode = 0;

    // Locate Segment start
    const headerSlice = await file.slice(0, Math.min(256 * 1024, file.size)).arrayBuffer();
    const headerView = new DataView(headerSlice);
    for (let i = 0; i < headerSlice.byteLength - 4; i++) {
      const elem = readElementId(headerView, i, headerSlice.byteLength);
      if (elem && elem.id === ID_SEGMENT) {
        const segSize = readVintSize(headerView, i + elem.length, headerSlice.byteLength);
        if (segSize) {
          fileOffset = i + elem.length + segSize.length;
          break;
        }
      }
    }

    while (fileOffset < file.size) {
      if (onProgress) {
        onProgress(Math.min(99, Math.round((fileOffset / file.size) * 100)));
      }

      const readLen = Math.min(CHUNK_SIZE, file.size - fileOffset);
      const sliceBuffer = await file.slice(fileOffset, fileOffset + readLen).arrayBuffer();
      const view = new DataView(sliceBuffer);
      const len = sliceBuffer.byteLength;

      let pos = 0;
      let advancedInFile = false;

      while (pos < len - 4) {
        const elem = readElementId(view, pos, len);
        if (!elem) {
          pos++;
          continue;
        }

        const sizeElem = readVintSize(view, pos + elem.length, len);
        if (!sizeElem) break;

        const dataStart = pos + elem.length + sizeElem.length;
        const elemSize = sizeElem.unknownSize ? (len - dataStart) : sizeElem.value;
        const dataEnd = dataStart + elemSize;

        // Container elements (Segment, Cluster, BlockGroup)
        if (elem.id === ID_CLUSTER || elem.id === ID_BLOCK_GROUP || elem.id === ID_SEGMENT) {
          pos = dataStart;
          continue;
        }

        if (dataEnd > len) {
          if (elem.id !== ID_CLUSTER_TIMECODE && elem.id !== ID_BLOCK_DURATION) {
            const tVint = (elem.id === ID_SIMPLE_BLOCK || elem.id === ID_BLOCK)
              ? readVintSize(view, dataStart, len)
              : null;
            if (!tVint || tVint.value !== targetTrackNumber) {
              fileOffset += dataEnd;
              advancedInFile = true;
              break;
            }
          }
          break;
        }

        if (elem.id === ID_CLUSTER_TIMECODE) {
          currentClusterTimecode = safeReadUint(view, dataStart, elemSize, len);
          pos = dataEnd;
          continue;
        }

        if (elem.id === ID_SIMPLE_BLOCK || elem.id === ID_BLOCK) {
          const trackVint = readVintSize(view, dataStart, len);
          if (trackVint && trackVint.value === targetTrackNumber) {
            const headerOffset = dataStart + trackVint.length;
            if (headerOffset + 3 <= dataEnd) {
              const relTimecode = view.getInt16(headerOffset);
              const flags = view.getUint8(headerOffset + 2);
              const startMs = Math.max(0, Math.round((currentClusterTimecode + relTimecode) * scaleFactorMs));
              const frames = unpackLacedFrames(view, headerOffset + 3, dataEnd, flags);

              for (const [fStart, fEnd] of frames) {
                if (fStart >= fEnd) continue;
                const rawSub = safeReadUtf8(view, fStart, fEnd - fStart, len);
                const durationMs = trackInfo.defaultDurationMs > 0 ? trackInfo.defaultDurationMs : 3500;

                if (isAss) {
                  // MKV ASS block format: ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
                  const assMatch = rawSub.match(/^\d+,\d+,([^,]*),[^,]*,[^,]*,[^,]*,[^,]*,[^,]*,([\s\S]*)$/);
                  const textPayload = assMatch ? assMatch[2] : rawSub;
                  const meta = parseAssTextAndMetadata(textPayload);
                  if (meta.text) {
                    cues.push({
                      startMs,
                      endMs: startMs + durationMs,
                      durationMs,
                      text: meta.text,
                      align: meta.align,
                      color: meta.color,
                      italic: meta.italic,
                      bold: meta.bold,
                    });
                  }
                } else {
                  const text = rawSub.replace(/<[^>]+>/g, '').trim();
                  if (text) {
                    cues.push({
                      startMs,
                      endMs: startMs + durationMs,
                      durationMs,
                      text,
                      align: 2,
                      italic: /<i>/i.test(rawSub),
                      bold: /<b>/i.test(rawSub),
                      color: null,
                    });
                  }
                }
              }
            }
          }
          pos = dataEnd;
          continue;
        }

        if (elem.id === ID_BLOCK_DURATION) {
          const duration = safeReadUint(view, dataStart, elemSize, len);
          if (cues.length > 0 && duration > 0) {
            const durMs = Math.round(duration * scaleFactorMs);
            const last = cues[cues.length - 1];
            last.durationMs = durMs;
            last.endMs = last.startMs + durMs;
          }
          pos = dataEnd;
          continue;
        }

        pos = dataEnd;
      }

      if (!advancedInFile) {
        fileOffset += pos === 0 ? Math.min(1024, len) : pos;
      }
    }

    if (onProgress) onProgress(100);
    if (cues.length === 0) return null;

    cues.sort((a, b) => a.startMs - b.startMs);
    return { count: cues.length, cues };
  } catch (err) {
    console.warn('[VLC MKV Demuxer] Embedded subtitle extraction failed:', err);
    return null;
  }
}
