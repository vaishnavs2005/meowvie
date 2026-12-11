/**
 * Subtitle Processing Helper
 * Powered by VLC SPU Subtitle Parser (client/src/vlc/vlcSubtitleParser.js).
 */

import {
  parseVlcSubtitles,
  buildVttBlobUrlFromCues,
} from '../vlc/vlcSubtitleParser';

export function convertSrtToVtt(srtContent) {
  const { cues } = parseVlcSubtitles(srtContent, 'subtitles.srt');
  if (cues.length > 0) {
    return buildVttBlobUrlFromCues(cues);
  }
  const vtt = 'WEBVTT\n\n' + srtContent.replace(/\r\n|\r/g, '\n').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
}

export function parseSrtOrVttCues(rawText, fileName = 'subtitles.srt') {
  return parseVlcSubtitles(rawText, fileName).cues;
}

export async function processSubtitleFile(file) {
  const text = await file.text();
  const { format, cues } = parseVlcSubtitles(text, file.name);
  const url = buildVttBlobUrlFromCues(cues);

  return {
    url,
    name: file.name,
    format,
    cues,
  };
}
