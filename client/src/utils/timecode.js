/**
 * Shared timecode formatting & parsing utilities for Meowvie chat.
 * Formats times >= 1 hour as H:MM:SS (never 3-digit minutes) and parses
 * @H:MM:SS, @HH:MM:SS, @MM:SS, and legacy 3-digit @MMM:SS timestamps.
 */

export const TIMECODE_REGEX = /@(\d{1,3}:\d{2}(?::\d{2})?)/g;
export const HAS_TIMECODE_REGEX = /@\d{1,3}:\d{2}(?::\d{2})?/;

export function formatTimecode(seconds) {
  if (!isFinite(seconds) || seconds === null || seconds === undefined || seconds < 0) {
    return null;
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function parseTimecodeToSeconds(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return 0;
  const parts = timeStr.trim().split(':').map(Number);
  if (parts.some((n) => !isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) {
    const [h, m, s] = parts;
    return h * 3600 + m * 60 + s;
  }
  if (parts.length === 2) {
    const [m, s] = parts;
    return m * 60 + s;
  }
  return 0;
}
