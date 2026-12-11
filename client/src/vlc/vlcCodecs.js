/**
 * VLC Codec & ISO-639 Language Registry
 * Ported from VLC source tree:
 *  - vlc/src/text/iso-639_def.h
 *  - vlc/modules/demux/mkv/matroska_segment_parse.cpp
 */

// Language code table derived from vlc/src/text/iso-639_def.h (ISO-639-1, ISO-639-2/T, ISO-639-2/B)
export const VLC_ISO639_LANGUAGES = {
  ab: 'Abkhazian', abk: 'Abkhazian',
  af: 'Afrikaans', afr: 'Afrikaans',
  sq: 'Albanian', sqi: 'Albanian', alb: 'Albanian',
  am: 'Amharic', amh: 'Amharic',
  ar: 'Arabic', ara: 'Arabic',
  hy: 'Armenian', hye: 'Armenian', arm: 'Armenian',
  as: 'Assamese', asm: 'Assamese',
  az: 'Azerbaijani', aze: 'Azerbaijani',
  eu: 'Basque', eus: 'Basque', baq: 'Basque',
  be: 'Belarusian', bel: 'Belarusian',
  bn: 'Bengali', ben: 'Bengali',
  bs: 'Bosnian', bos: 'Bosnian',
  bg: 'Bulgarian', bul: 'Bulgarian',
  my: 'Burmese', mya: 'Burmese', bur: 'Burmese',
  ca: 'Catalan', cat: 'Catalan',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese', yue: 'Cantonese', cmn: 'Mandarin',
  hr: 'Croatian', hrv: 'Croatian',
  cs: 'Czech', ces: 'Czech', cze: 'Czech',
  da: 'Danish', dan: 'Danish',
  nl: 'Dutch', nld: 'Dutch', dut: 'Dutch',
  en: 'English', eng: 'English',
  et: 'Estonian', est: 'Estonian',
  fi: 'Finnish', fin: 'Finnish',
  fr: 'French', fra: 'French', fre: 'French',
  gl: 'Galician', glg: 'Galician',
  ka: 'Georgian', kat: 'Georgian', geo: 'Georgian',
  de: 'German', deu: 'German', ger: 'German',
  el: 'Greek', ell: 'Greek', gre: 'Greek',
  gu: 'Gujarati', guj: 'Gujarati',
  he: 'Hebrew', heb: 'Hebrew', iw: 'Hebrew',
  hi: 'Hindi', hin: 'Hindi',
  hu: 'Hungarian', hun: 'Hungarian',
  is: 'Icelandic', isl: 'Icelandic', ice: 'Icelandic',
  id: 'Indonesian', ind: 'Indonesian',
  ga: 'Irish', gle: 'Irish',
  it: 'Italian', ita: 'Italian',
  ja: 'Japanese', jpn: 'Japanese',
  kn: 'Kannada', kan: 'Kannada',
  kk: 'Kazakh', kaz: 'Kazakh',
  km: 'Khmer', khm: 'Khmer',
  ko: 'Korean', kor: 'Korean',
  ku: 'Kurdish', kur: 'Kurdish',
  lo: 'Lao', lao: 'Lao',
  la: 'Latin', lat: 'Latin',
  lv: 'Latvian', lav: 'Latvian',
  lt: 'Lithuanian', lit: 'Lithuanian',
  mk: 'Macedonian', mkd: 'Macedonian', mac: 'Macedonian',
  ms: 'Malay', msa: 'Malay', may: 'Malay',
  ml: 'Malayalam', mal: 'Malayalam',
  mt: 'Maltese', mlt: 'Maltese',
  mr: 'Marathi', mar: 'Marathi',
  mn: 'Mongolian', mon: 'Mongolian',
  ne: 'Nepali', nep: 'Nepali',
  no: 'Norwegian', nor: 'Norwegian', nob: 'Norwegian Bokmal', nno: 'Norwegian Nynorsk',
  or: 'Oriya', ori: 'Oriya',
  pa: 'Punjabi', pan: 'Punjabi',
  fa: 'Persian', fas: 'Persian', per: 'Persian',
  pl: 'Polish', pol: 'Polish',
  pt: 'Portuguese', por: 'Portuguese',
  ro: 'Romanian', ron: 'Romanian', rum: 'Romanian',
  ru: 'Russian', rus: 'Russian',
  sr: 'Serbian', srp: 'Serbian', scc: 'Serbian',
  si: 'Sinhala', sin: 'Sinhala',
  sk: 'Slovak', slk: 'Slovak', slo: 'Slovak',
  sl: 'Slovenian', slv: 'Slovenian',
  es: 'Spanish', spa: 'Spanish',
  sw: 'Swahili', swa: 'Swahili',
  sv: 'Swedish', swe: 'Swedish',
  tl: 'Tagalog', tgl: 'Tagalog', fil: 'Filipino',
  ta: 'Tamil', tam: 'Tamil',
  te: 'Telugu', tel: 'Telugu',
  th: 'Thai', tha: 'Thai',
  tr: 'Turkish', tur: 'Turkish',
  uk: 'Ukrainian', ukr: 'Ukrainian',
  ur: 'Urdu', urd: 'Urdu',
  uz: 'Uzbek', uzb: 'Uzbek',
  vi: 'Vietnamese', vie: 'Vietnamese',
  cy: 'Welsh', cym: 'Welsh', wel: 'Welsh',
  yi: 'Yiddish', yid: 'Yiddish',
  und: 'Undetermined',
  qaa: 'Original Audio',
  zxx: 'No Linguistic Content',
  mul: 'Multiple Languages',
};

export function resolveVlcLanguage(code) {
  if (!code || typeof code !== 'string') return 'Default';
  const raw = code.trim().toLowerCase();
  if (!raw) return 'Default';
  if (VLC_ISO639_LANGUAGES[raw]) return VLC_ISO639_LANGUAGES[raw];
  const base = raw.split(/[-_]/)[0];
  if (VLC_ISO639_LANGUAGES[base]) return VLC_ISO639_LANGUAGES[base];
  return code.toUpperCase();
}

/**
 * Ported from VLC's Matroska TrackCodecHandlers (matroska_segment_parse.cpp)
 * Maps Matroska CodecID & FFmpeg codec names to VLC FourCC metadata and browser compatibility.
 */
export const VLC_MKV_CODECS = {
  // Video Codecs
  'V_MPEG4/ISO/AVC': { fourcc: 'avc1', category: 'video', label: 'H.264 / AVC', browserNative: true },
  'V_MPEGH/ISO/HEVC': { fourcc: 'hevc', category: 'video', label: 'H.265 / HEVC', browserNative: 'maybe' },
  'V_VP8': { fourcc: 'VP80', category: 'video', label: 'VP8', browserNative: true },
  'V_VP9': { fourcc: 'VP90', category: 'video', label: 'VP9', browserNative: true },
  'V_AV1': { fourcc: 'av01', category: 'video', label: 'AV1', browserNative: true },
  'V_MPEG1': { fourcc: 'mpgv', category: 'video', label: 'MPEG-1 Video', browserNative: false },
  'V_MPEG2': { fourcc: 'mpgv', category: 'video', label: 'MPEG-2 Video', browserNative: false },
  'V_MPEG4/ISO/ASP': { fourcc: 'mp4v', category: 'video', label: 'MPEG-4 ASP', browserNative: false },
  'V_MPEG4/ISO/SP': { fourcc: 'mp4v', category: 'video', label: 'MPEG-4 SP', browserNative: false },
  'V_MPEG4/MS/V3': { fourcc: 'DIV3', category: 'video', label: 'DivX 3', browserNative: false },
  'V_MS/VFW/FOURCC': { fourcc: 'VFW ', category: 'video', label: 'VfW Video', browserNative: false },
  'V_THEORA': { fourcc: 'theo', category: 'video', label: 'Theora', browserNative: false },
  'V_PRORES': { fourcc: 'apcn', category: 'video', label: 'Apple ProRes', browserNative: false },
  'V_FFV1': { fourcc: 'FFV1', category: 'video', label: 'FFV1 Lossless', browserNative: false },
  'V_MJPEG': { fourcc: 'MJPG', category: 'video', label: 'Motion JPEG', browserNative: false },

  // Audio Codecs (VLC supports all via WASM core when browser cannot natively decode)
  'A_AAC': { fourcc: 'mp4a', category: 'audio', label: 'AAC', browserNative: true },
  'A_AAC/MPEG4/LC': { fourcc: 'mp4a', category: 'audio', label: 'AAC-LC', browserNative: true },
  'A_AAC/MPEG4/LC/SBR': { fourcc: 'mp4a', category: 'audio', label: 'HE-AAC (SBR)', browserNative: true },
  'A_AAC/MPEG2/LC': { fourcc: 'mp4a', category: 'audio', label: 'AAC-LC (MPEG2)', browserNative: true },
  'A_AAC/MPEG4/MAIN': { fourcc: 'mp4a', category: 'audio', label: 'AAC Main', browserNative: true },
  'A_MPEG/L3': { fourcc: 'mpga', category: 'audio', label: 'MP3 (MPEG Layer 3)', browserNative: true },
  'A_MPEG/L2': { fourcc: 'mpga', category: 'audio', label: 'MP2 (MPEG Layer 2)', browserNative: false },
  'A_MPEG/L1': { fourcc: 'mpga', category: 'audio', label: 'MP1 (MPEG Layer 1)', browserNative: false },
  'A_OPUS': { fourcc: 'Opus', category: 'audio', label: 'Opus', browserNative: true },
  'A_OPUS/EXPERIMENTAL': { fourcc: 'Opus', category: 'audio', label: 'Opus', browserNative: true },
  'A_VORBIS': { fourcc: 'vorb', category: 'audio', label: 'Vorbis', browserNative: true },
  'A_FLAC': { fourcc: 'flac', category: 'audio', label: 'FLAC Lossless', browserNative: true },
  'A_AC3': { fourcc: 'a52 ', category: 'audio', label: 'Dolby Digital (AC-3)', browserNative: false },
  'A_EAC3': { fourcc: 'eac3', category: 'audio', label: 'Dolby Digital Plus (E-AC-3)', browserNative: false },
  'A_DTS': { fourcc: 'dts ', category: 'audio', label: 'DTS Surround', browserNative: false },
  'A_DTS/EXPRESS': { fourcc: 'dts ', category: 'audio', label: 'DTS Express', browserNative: false },
  'A_DTS/LOSSLESS': { fourcc: 'dts ', category: 'audio', label: 'DTS-HD Master Audio', browserNative: false },
  'A_TRUEHD': { fourcc: 'trhd', category: 'audio', label: 'Dolby TrueHD', browserNative: false },
  'A_MLP': { fourcc: 'mlp ', category: 'audio', label: 'MLP Lossless', browserNative: false },
  'A_ALAC': { fourcc: 'alac', category: 'audio', label: 'Apple Lossless (ALAC)', browserNative: false },
  'A_PCM/INT/LIT': { fourcc: 'araw', category: 'audio', label: 'PCM (Little-Endian)', browserNative: false },
  'A_PCM/INT/BIG': { fourcc: 'twos', category: 'audio', label: 'PCM (Big-Endian)', browserNative: false },
  'A_PCM/FLOAT/IEEE': { fourcc: 'aflt', category: 'audio', label: 'PCM Float (IEEE)', browserNative: false },
  'A_WAVPACK4': { fourcc: 'WVPK', category: 'audio', label: 'WavPack', browserNative: false },
  'A_TTA1': { fourcc: 'TTA1', category: 'audio', label: 'True Audio (TTA)', browserNative: false },
  'A_ATRAC/AT1': { fourcc: 'atr1', category: 'audio', label: 'ATRAC1', browserNative: false },
  'A_REAL/COOK': { fourcc: 'cook', category: 'audio', label: 'RealAudio Cook', browserNative: false },
  'A_REAL/ATRC': { fourcc: 'atrc', category: 'audio', label: 'RealAudio ATRAC3', browserNative: false },
  'A_MS/ACM': { fourcc: 'ms  ', category: 'audio', label: 'Windows ACM Audio', browserNative: false },

  // Subtitle (SPU) Codecs
  'S_TEXT/UTF8': { fourcc: 'subt', category: 'subtitle', label: 'SubRip (SRT)', textBased: true },
  'S_TEXT/ASCII': { fourcc: 'subt', category: 'subtitle', label: 'SubRip (ASCII)', textBased: true },
  'S_TEXT/ASS': { fourcc: 'ssa ', category: 'subtitle', label: 'ASS (Advanced SubStation)', textBased: true },
  'S_TEXT/SSA': { fourcc: 'ssa ', category: 'subtitle', label: 'SSA (SubStation Alpha)', textBased: true },
  'S_ASS': { fourcc: 'ssa ', category: 'subtitle', label: 'ASS (Advanced SubStation)', textBased: true },
  'S_SSA': { fourcc: 'ssa ', category: 'subtitle', label: 'SSA (SubStation Alpha)', textBased: true },
  'S_TEXT/USF': { fourcc: 'usf ', category: 'subtitle', label: 'Universal Subtitle (USF)', textBased: true },
  'S_TEXT/WEBVTT': { fourcc: 'wvtt', category: 'subtitle', label: 'WebVTT', textBased: true },
  'D_WEBVTT/SUBTITLES': { fourcc: 'wvtt', category: 'subtitle', label: 'WebVTT', textBased: true },
  'D_WEBVTT/CAPTIONS': { fourcc: 'wvtt', category: 'subtitle', label: 'WebVTT Captions', textBased: true },
  'S_VOBSUB': { fourcc: 'spu ', category: 'subtitle', label: 'DVD VobSub (Bitmap)', textBased: false },
  'S_HDMV/PGS': { fourcc: 'bdpg', category: 'subtitle', label: 'Blu-ray PGS (Bitmap)', textBased: false },
  'S_HDMV/TEXTST': { fourcc: 'bdtx', category: 'subtitle', label: 'Blu-ray TextST', textBased: true },
  'S_DVBSUB': { fourcc: 'dvbs', category: 'subtitle', label: 'DVB Subtitles', textBased: false },
  'S_KATE': { fourcc: 'kate', category: 'subtitle', label: 'Ogg Kate', textBased: true },
};

// FFmpeg / generic codec short names that require VLC WASM Audio Engine
const NON_NATIVE_AUDIO_PATTERNS = [
  'ac3', 'eac3', 'dts', 'dca', 'truehd', 'mlp', 'alac', 'wma',
  'mp2', 'mp1', 'pcm_s', 'pcm_u', 'pcm_f', 'adpcm', 'amr',
  'atrac', 'cook', 'ra_', 'twos', 'sowt', 'aiff', 'wavpack', 'tta',
  'a_ac3', 'a_eac3', 'a_dts', 'a_truehd', 'a_mlp', 'a_alac', 'a_pcm',
  'a_mpeg/l2', 'a_mpeg/l1', 'a_ms/acm', 'a_real',
];

export function resolveVlcCodecInfo(codecId) {
  if (!codecId) return { fourcc: 'unkn', category: 'unknown', label: 'Unknown', browserNative: false };
  const raw = String(codecId).trim();
  const upper = raw.toUpperCase();

  if (VLC_MKV_CODECS[upper]) {
    return VLC_MKV_CODECS[upper];
  }

  // Glob matching from VLC matroska_segment_parse.cpp
  if (upper.startsWith('A_AAC')) return { fourcc: 'mp4a', category: 'audio', label: 'AAC', browserNative: true };
  if (upper.startsWith('A_DTS')) return { fourcc: 'dts ', category: 'audio', label: 'DTS Surround', browserNative: false };
  if (upper.startsWith('A_PCM')) return { fourcc: 'araw', category: 'audio', label: 'PCM Audio', browserNative: false };
  if (upper.startsWith('A_QUICKTIME')) return { fourcc: 'qta ', category: 'audio', label: 'QuickTime Audio', browserNative: false };
  if (upper.startsWith('V_MPEG4/ISO')) return { fourcc: 'mp4v', category: 'video', label: 'MPEG-4 Video', browserNative: false };
  if (upper.startsWith('V_REAL')) return { fourcc: 'rv  ', category: 'video', label: 'RealVideo', browserNative: false };

  const lower = raw.toLowerCase();

  // FFmpeg / ffprobe codec names
  if (lower.includes('eac3')) return { fourcc: 'eac3', category: 'audio', label: 'Dolby Digital Plus (E-AC-3)', browserNative: false };
  if (lower.includes('ac3')) return { fourcc: 'a52 ', category: 'audio', label: 'Dolby Digital (AC-3)', browserNative: false };
  if (lower === 'dca' || lower.includes('dts')) return { fourcc: 'dts ', category: 'audio', label: 'DTS Surround', browserNative: false };
  if (lower.includes('truehd')) return { fourcc: 'trhd', category: 'audio', label: 'Dolby TrueHD', browserNative: false };
  if (lower === 'mlp') return { fourcc: 'mlp ', category: 'audio', label: 'MLP Lossless', browserNative: false };
  if (lower.includes('flac')) return { fourcc: 'flac', category: 'audio', label: 'FLAC Lossless', browserNative: true };
  if (lower.includes('alac')) return { fourcc: 'alac', category: 'audio', label: 'Apple Lossless', browserNative: false };
  if (lower.includes('opus')) return { fourcc: 'Opus', category: 'audio', label: 'Opus', browserNative: true };
  if (lower.includes('vorbis')) return { fourcc: 'vorb', category: 'audio', label: 'Vorbis', browserNative: true };
  if (lower.includes('aac')) return { fourcc: 'mp4a', category: 'audio', label: 'AAC', browserNative: true };
  if (lower.includes('mp3')) return { fourcc: 'mpga', category: 'audio', label: 'MP3', browserNative: true };
  if (lower.includes('wma')) return { fourcc: 'wma ', category: 'audio', label: 'Windows Media Audio', browserNative: false };
  if (lower.includes('pcm')) return { fourcc: 'araw', category: 'audio', label: 'PCM Audio', browserNative: false };

  if (lower.includes('subrip') || lower === 'srt') return { fourcc: 'subt', category: 'subtitle', label: 'SubRip (SRT)', textBased: true };
  if (lower.includes('ass') || lower.includes('ssa')) return { fourcc: 'ssa ', category: 'subtitle', label: 'ASS / SSA', textBased: true };
  if (lower.includes('webvtt') || lower === 'vtt') return { fourcc: 'wvtt', category: 'subtitle', label: 'WebVTT', textBased: true };
  if (lower.includes('mov_text')) return { fourcc: 'tx3g', category: 'subtitle', label: 'Timed Text', textBased: true };
  if (lower.includes('pgs')) return { fourcc: 'bdpg', category: 'subtitle', label: 'Blu-ray PGS', textBased: false };
  if (lower.includes('dvd_subtitle') || lower.includes('vobsub')) return { fourcc: 'spu ', category: 'subtitle', label: 'DVD VobSub', textBased: false };

  if (lower.includes('h264') || lower.includes('avc')) return { fourcc: 'avc1', category: 'video', label: 'H.264 (AVC)', browserNative: true };
  if (lower.includes('hevc') || lower.includes('h265')) return { fourcc: 'hevc', category: 'video', label: 'H.265 (HEVC)', browserNative: 'maybe' };
  if (lower.includes('vp9')) return { fourcc: 'VP90', category: 'video', label: 'VP9', browserNative: true };
  if (lower.includes('vp8')) return { fourcc: 'VP80', category: 'video', label: 'VP8', browserNative: true };
  if (lower.includes('av1')) return { fourcc: 'av01', category: 'video', label: 'AV1', browserNative: true };

  return {
    fourcc: raw.slice(0, 4).padEnd(4, ' '),
    category: 'unknown',
    label: raw.replace(/^[AVSD]_/, ''),
    browserNative: false,
  };
}

export function isAudioCodecNativelySupported(codecId, fileName = '') {
  if (!codecId) return true;
  const info = resolveVlcCodecInfo(codecId);
  const lower = String(codecId).toLowerCase();

  for (const pat of NON_NATIVE_AUDIO_PATTERNS) {
    if (lower.includes(pat)) return false;
  }

  // Vorbis or FLAC inside AVI/MKV on Safari can be flaky, check extension lightly
  if (lower.includes('flac') && /\.avi$/i.test(fileName)) return false;

  return info.browserNative === true;
}

export function formatAudioChannelsLabel(channels) {
  if (!channels || channels <= 0) return 'Stereo';
  if (channels === 1) return 'Mono (1.0)';
  if (channels === 2) return 'Stereo (2.0)';
  if (channels === 3) return '2.1 Surround';
  if (channels === 6) return '5.1 Surround';
  if (channels === 8) return '7.1 Surround';
  return `${channels}ch`;
}
