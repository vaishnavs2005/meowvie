/**
 * Matroska (MKV / WebM) Wrapper Service
 * Delegates to VLC-ported Matroska Demuxer & Codec Registry (client/src/vlc/).
 */

export {
  resolveVlcLanguage as formatLanguage,
  formatAudioChannelsLabel as formatChannels,
} from '../vlc/vlcCodecs';
import { resolveVlcCodecInfo } from '../vlc/vlcCodecs';
import { demuxMkvHeader, extractMkvSubtitleTrack } from '../vlc/vlcMkvDemuxer';
import { buildVttBlobUrlFromCues } from '../vlc/vlcSubtitleParser';

export function formatCodecName(codecId) {
  return resolveVlcCodecInfo(codecId).label;
}

export async function parseMkvMetadata(file) {
  return demuxMkvHeader(file);
}

export async function extractEmbeddedSubtitles(file, trackOrNumber, timecodeScale = 1000000) {
  const trackInfo = typeof trackOrNumber === 'object'
    ? trackOrNumber
    : { number: trackOrNumber, codecId: 'S_TEXT/UTF8', defaultDurationMs: 3500 };

  const res = await extractMkvSubtitleTrack(file, trackInfo, timecodeScale);
  if (!res || !res.cues || res.cues.length === 0) return null;

  return {
    url: buildVttBlobUrlFromCues(res.cues),
    count: res.count,
    cues: res.cues,
  };
}
