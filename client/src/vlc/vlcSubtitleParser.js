/**
 * VLC SPU (SubPicture Unit) Subtitle Parser
 * Ported from VLC subtitle demuxer architecture: vlc/modules/demux/subtitle.c
 * Supports:
 *  - SubRip (.srt)
 *  - WebVTT (.vtt)
 *  - Advanced SubStation Alpha (.ass / .ssa) with style, positioning (\an1..\an9), italics, bold, colors
 *  - YouTube (.sbv)
 *  - MicroDVD (.sub {start}{end}frames)
 */

export const VLC_SUB_TYPES = {
  UNKNOWN: 'unknown',
  SUBRIP: 'subrip',
  WEBVTT: 'webvtt',
  ASS: 'ass',
  SBV: 'sbv',
  MICRODVD: 'microdvd',
};

/**
 * Parses timestamps from SRT/VTT (`HH:MM:SS,mmm` or `MM:SS.mmm`)
 */
function parseTimestampMs(raw) {
  if (!raw) return 0;
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  let h = 0;
  let m = 0;
  let s = 0;
  if (parts.length === 3) {
    h = parseInt(parts[0], 10) || 0;
    m = parseInt(parts[1], 10) || 0;
    s = parseFloat(parts[2]) || 0;
  } else if (parts.length === 2) {
    m = parseInt(parts[0], 10) || 0;
    s = parseFloat(parts[1]) || 0;
  } else {
    s = parseFloat(parts[0]) || 0;
  }
  return Math.max(0, Math.round((h * 3600 + m * 60 + s) * 1000));
}

/**
 * Parses ASS/SSA timestamp (`H:MM:SS.cc`)
 */
function parseAssTimeMs(raw) {
  if (!raw) return 0;
  const m = raw.trim().match(/^(\d+):(\d{2}):(\d{2})\.(\d{1,3})$/);
  if (!m) return parseTimestampMs(raw);
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const sec = parseInt(m[3], 10);
  const fracStr = m[4];
  const ms = fracStr.length === 2
    ? parseInt(fracStr, 10) * 10
    : fracStr.length === 1
      ? parseInt(fracStr, 10) * 100
      : parseInt(fracStr.slice(0, 3), 10);
  return ((h * 3600 + min * 60 + sec) * 1000) + ms;
}

/**
 * Parses ASS color `&HAABBGGRR` or `&HBBGGRR` into CSS `#RRGGBB`
 */
function assColorToCss(rawColor) {
  if (!rawColor) return null;
  const m = rawColor.match(/&H(?:[0-9A-Fa-f]{2})?([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})&?/i);
  if (!m) return null;
  const [, bb, gg, rr] = m;
  return `#${rr}${gg}${bb}`;
}

/**
 * Strips/translates ASS inline override tags `{...}` into clean display segments
 * while extracting VLC SPU alignment (`\an1`..`\an9`), italics, bold, and color hints.
 */
export function parseAssTextAndMetadata(rawText, styleDefaults = null) {
  let align = styleDefaults?.alignment || 2; // ASS default bottom-center
  let color = styleDefaults?.primaryColor || null;
  let italic = Boolean(styleDefaults?.italic);
  let bold = Boolean(styleDefaults?.bold);

  if (!rawText) return { text: '', align, color, italic, bold };

  // Extract inline override tags before stripping
  const tagBlocks = rawText.match(/\{[^}]+\}/g) || [];
  for (const block of tagBlocks) {
    const anMatch = block.match(/\\an([1-9])/);
    if (anMatch) align = parseInt(anMatch[1], 10);

    const aMatch = block.match(/\\a(\d+)/);
    if (aMatch && !anMatch) {
      // Legacy SSA alignment mapping
      const legacy = parseInt(aMatch[1], 10);
      if (legacy === 1) align = 1;
      else if (legacy === 2) align = 2;
      else if (legacy === 3) align = 3;
      else if (legacy === 5) align = 7;
      else if (legacy === 6) align = 8;
      else if (legacy === 7) align = 9;
      else if (legacy === 9) align = 4;
      else if (legacy === 10) align = 5;
      else if (legacy === 11) align = 6;
    }

    if (/\\i1/.test(block)) italic = true;
    if (/\\i0/.test(block)) italic = false;
    if (/\\b1/.test(block)) bold = true;
    if (/\\b0/.test(block)) bold = false;

    const cMatch = block.match(/\\(?:1?c)(&H[0-9A-Fa-f]+&?)/i);
    if (cMatch) {
      const cssC = assColorToCss(cMatch[1]);
      if (cssC) color = cssC;
    }
  }

  // Skip ASS vector drawings (\p1 .. \p0)
  if (/\\p[1-9]/.test(rawText)) {
    return { text: '', align, color, italic, bold };
  }

  let cleaned = rawText
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\h/g, '\u00A0')
    .trim();

  return { text: cleaned, align, color, italic, bold };
}

/**
 * Strip SRT/VTT HTML-like tags safely while keeping basic italic/bold detection
 */
function parseBasicFormattedText(rawText) {
  if (!rawText) return { text: '', italic: false, bold: false, align: 2, color: null };
  const italic = /<i>/i.test(rawText);
  const bold = /<b>/i.test(rawText);
  let align = 2;
  if (/\{\\an([1-9])\}/.test(rawText)) {
    align = parseInt(rawText.match(/\{\\an([1-9])\}/)[1], 10);
  }
  const colorMatch = rawText.match(/<font[^>]*color=["']?([^"'>\s]+)["']?/i);
  const color = colorMatch ? colorMatch[1] : null;

  const text = rawText
    .replace(/\{\\an[1-9]\}/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:i|b|u|font|c|v|ruby|rt)[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .trim();

  return { text, italic, bold, align, color };
}

/**
 * Detect subtitle file format (ported from VLC subtitle.c probe logic)
 */
export function detectSubtitleFormat(rawText, fileName = '') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const sample = (rawText || '').replace(/^\uFEFF/, '').trimStart();

  if (sample.startsWith('WEBVTT') || ext === 'vtt') return VLC_SUB_TYPES.WEBVTT;
  if (/^\[Script Info\]/im.test(sample) || /^Dialogue:/im.test(sample) || ext === 'ass' || ext === 'ssa') {
    return VLC_SUB_TYPES.ASS;
  }
  if (/^\{\d+\}\{\d+\}/.test(sample)) return VLC_SUB_TYPES.MICRODVD;
  if (/-->/.test(sample) || ext === 'srt') return VLC_SUB_TYPES.SUBRIP;
  if (/^\d{1,2}:\d{2}:\d{2}\.\d{3},\d{1,2}:\d{2}:\d{2}\.\d{3}/m.test(sample) || ext === 'sbv') {
    return VLC_SUB_TYPES.SBV;
  }
  return VLC_SUB_TYPES.UNKNOWN;
}

/**
 * Parse ASS / SSA content into normalized VLC SPU cues
 */
export function parseAssSubtitles(rawText) {
  const lines = rawText.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n').split('\n');
  const styles = {};
  let formatCols = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  let styleCols = null;
  let section = '';
  const cues = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.toLowerCase();
      continue;
    }

    if ((section === '[v4+ styles]' || section === '[v4 styles]') && line.toLowerCase().startsWith('format:')) {
      styleCols = line.slice(7).split(',').map((s) => s.trim().toLowerCase());
      continue;
    }

    if ((section === '[v4+ styles]' || section === '[v4 styles]') && line.toLowerCase().startsWith('style:')) {
      const vals = line.slice(6).split(',').map((s) => s.trim());
      const cols = styleCols || ['name', 'fontname', 'fontsize', 'primarycolour', 'secondarycolour', 'outlinecolour', 'backcolour', 'bold', 'italic', 'underline', 'strikeout', 'scalex', 'scaley', 'spacing', 'angle', 'borderstyle', 'outline', 'shadow', 'alignment'];
      const map = {};
      cols.forEach((c, idx) => { map[c] = vals[idx]; });
      const styleName = map.name || 'Default';
      styles[styleName] = {
        primaryColor: assColorToCss(map.primarycolour || map.primarycolor),
        bold: map.bold === '-1' || map.bold === '1',
        italic: map.italic === '-1' || map.italic === '1',
        alignment: parseInt(map.alignment, 10) || 2,
      };
      continue;
    }

    if (section === '[events]' && line.toLowerCase().startsWith('format:')) {
      formatCols = line.slice(7).split(',').map((s) => s.trim());
      continue;
    }

    if (line.toLowerCase().startsWith('dialogue:')) {
      const payload = line.slice(9).trimStart();
      const parts = [];
      let cursor = 0;
      for (let i = 0; i < formatCols.length - 1; i++) {
        const commaIdx = payload.indexOf(',', cursor);
        if (commaIdx === -1) break;
        parts.push(payload.slice(cursor, commaIdx).trim());
        cursor = commaIdx + 1;
      }
      parts.push(payload.slice(cursor));

      const row = {};
      formatCols.forEach((col, i) => {
        row[col.toLowerCase()] = parts[i] ?? '';
      });

      const startMs = parseAssTimeMs(row.start);
      const endMs = parseAssTimeMs(row.end);
      if (endMs <= startMs) continue;

      const styleInfo = styles[row.style] || styles.Default || null;
      const parsed = parseAssTextAndMetadata(row.text, styleInfo);
      if (!parsed.text) continue;

      cues.push({
        startMs,
        endMs,
        durationMs: endMs - startMs,
        text: parsed.text,
        align: parsed.align,
        color: parsed.color,
        italic: parsed.italic,
        bold: parsed.bold,
      });
    }
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  return cues;
}

/**
 * Parse SRT, WebVTT, SBV, or MicroDVD content into normalized VLC SPU cues
 */
export function parseVlcSubtitles(rawText, fileName = '', fps = 23.976) {
  if (!rawText || typeof rawText !== 'string') return { format: VLC_SUB_TYPES.UNKNOWN, cues: [] };

  const cleanRaw = rawText.replace(/^\uFEFF/, '');
  const format = detectSubtitleFormat(cleanRaw, fileName);

  if (format === VLC_SUB_TYPES.ASS) {
    return { format, cues: parseAssSubtitles(cleanRaw) };
  }

  const normalized = cleanRaw.replace(/\r\n|\r/g, '\n');
  const cues = [];

  if (format === VLC_SUB_TYPES.MICRODVD) {
    const lines = normalized.split('\n');
    for (const line of lines) {
      const m = line.match(/^\{(\d+)\}\{(\d+)\}(.+)$/);
      if (!m) continue;
      const startMs = Math.round((parseInt(m[1], 10) / fps) * 1000);
      const endMs = Math.round((parseInt(m[2], 10) / fps) * 1000);
      const text = m[3].replace(/\|/g, '\n').replace(/\{[^}]+\}/g, '').trim();
      if (text && endMs > startMs) {
        cues.push({ startMs, endMs, durationMs: endMs - startMs, text, align: 2, italic: false, bold: false, color: null });
      }
    }
    return { format, cues };
  }

  if (format === VLC_SUB_TYPES.SBV) {
    const blocks = normalized.split(/\n\s*\n/);
    for (const block of blocks) {
      const lines = block.trim().split('\n');
      if (lines.length < 2) continue;
      const m = lines[0].match(/^(\d{1,2}:\d{2}:\d{2}\.\d{3}),(\d{1,2}:\d{2}:\d{2}\.\d{3})/);
      if (!m) continue;
      const startMs = parseTimestampMs(m[1]);
      const endMs = parseTimestampMs(m[2]);
      const info = parseBasicFormattedText(lines.slice(1).join('\n'));
      if (info.text && endMs > startMs) {
        cues.push({ startMs, endMs, durationMs: endMs - startMs, ...info });
      }
    }
    return { format, cues };
  }

  // SRT & WebVTT
  const blocks = normalized.split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;

    let timeLineIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('-->')) {
        timeLineIdx = i;
        break;
      }
    }
    if (timeLineIdx === -1) continue;

    const timeLine = lines[timeLineIdx];
    const match = timeLine.match(
      /(\d{1,2}:)?(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}:)?(\d{2}):(\d{2})[,.](\d{3})/
    );
    if (!match) continue;

    const startH = parseInt(match[1] ? match[1].replace(':', '') : '0', 10);
    const startM = parseInt(match[2], 10);
    const startS = parseInt(match[3], 10);
    const startMs = parseInt(match[4], 10);
    const totalStartMs = (startH * 3600 + startM * 60 + startS) * 1000 + startMs;

    const endH = parseInt(match[5] ? match[5].replace(':', '') : '0', 10);
    const endM = parseInt(match[6], 10);
    const endS = parseInt(match[7], 10);
    const endMs = parseInt(match[8], 10);
    const totalEndMs = Math.max(totalStartMs + 300, (endH * 3600 + endM * 60 + endS) * 1000 + endMs);

    const rawCueText = lines.slice(timeLineIdx + 1).join('\n');
    const info = parseBasicFormattedText(rawCueText);
    if (info.text) {
      cues.push({
        startMs: totalStartMs,
        endMs: totalEndMs,
        durationMs: totalEndMs - totalStartMs,
        ...info,
      });
    }
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  return { format, cues };
}

/**
 * Build a WebVTT Object URL from normalized cues (for optional native track compatibility)
 */
export function buildVttBlobUrlFromCues(cues) {
  if (!cues || cues.length === 0) return null;
  let vtt = 'WEBVTT\n\n';
  cues.forEach((cue, idx) => {
    const start = formatVttTimestamp(cue.startMs);
    const end = formatVttTimestamp(cue.endMs || (cue.startMs + (cue.durationMs || 3000)));
    vtt += `${idx + 1}\n${start} --> ${end}\n${cue.text}\n\n`;
  });
  return URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
}

function formatVttTimestamp(millis) {
  const safe = Math.max(0, Math.round(millis));
  const ms = (safe % 1000).toString().padStart(3, '0');
  const totalSec = Math.floor(safe / 1000);
  const s = (totalSec % 60).toString().padStart(2, '0');
  const m = (Math.floor(totalSec / 60) % 60).toString().padStart(2, '0');
  const h = Math.floor(totalSec / 3600).toString().padStart(2, '0');
  return `${h}:${m}:${s}.${ms}`;
}

/**
 * Find active subtitle cues at a given media timestamp (in ms, including user subtitle delay offset)
 */
export function findActiveCuesAtTime(cues, timeMs, offsetMs = 0) {
  if (!cues || cues.length === 0) return [];
  const target = timeMs - offsetMs;
  if (target < 0) return [];

  // Binary search for lower bound optimization
  let lo = 0;
  let hi = cues.length - 1;
  let candidateStart = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startMs <= target) {
      candidateStart = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // Scan nearby overlapping cues backward & slightly forward
  const active = [];
  let i = candidateStart;
  while (i >= 0 && target - cues[i].startMs < 30000) {
    const c = cues[i];
    if (target >= c.startMs && target <= c.endMs) {
      active.unshift(c);
    }
    i--;
  }
  return active;
}
