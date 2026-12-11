import React, { useEffect, useState } from 'react';
import { findActiveCuesAtTime } from '../vlc/vlcSubtitleParser';

export const DEFAULT_SUBTITLE_STYLE = {
  sizeScale: 100,        // 65 to 180 (%)
  color: '#FFFDF8',
  fontFamily: 'sans',    // 'sans' | 'serif' | 'mono' | 'cinema'
  bold: true,
  italic: false,
  bgColor: '#0E0D12',
  bgOpacity: 75,         // 0 to 100 (%)
  bgMode: 'pill',        // 'none' | 'pill' | 'strip' | 'blur'
  shadowMode: 'classic', // 'none' | 'drop' | 'classic' | 'glow'
  bottomOffset: 28,      // 12 to 140 (px)
};

const FONT_FAMILIES = {
  sans: "'Inter', system-ui, -apple-system, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
  cinema: "'Cabinet Grotesk', 'Fredoka', sans-serif",
};

function hexToRgba(hex, opacityPct) {
  const alpha = Math.max(0, Math.min(1, opacityPct / 100));
  if (!hex || typeof hex !== 'string') return `rgba(14, 13, 18, ${alpha})`;
  const clean = hex.replace('#', '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return `rgba(14, 13, 18, ${alpha})`;
}

export function buildCueStyleObject(style = DEFAULT_SUBTITLE_STYLE, cue = null) {
  const merged = { ...DEFAULT_SUBTITLE_STYLE, ...style };
  const scale = Math.max(0.6, Math.min(2.0, (merged.sizeScale || 100) / 100));

  let background = 'transparent';
  let backdropFilter = 'none';
  let boxShadow = 'none';
  let width = 'auto';

  if (merged.bgMode !== 'none' && merged.bgOpacity > 0) {
    background = hexToRgba(merged.bgColor, merged.bgOpacity);
    if (merged.bgMode === 'blur') {
      backdropFilter = 'blur(8px)';
    }
    if (merged.bgMode === 'strip') {
      width = '100%';
    }
    if (merged.bgOpacity >= 15) {
      boxShadow = '0 3px 14px rgba(0, 0, 0, 0.45)';
    }
  }

  let textShadow = 'none';
  if (merged.shadowMode === 'drop') {
    textShadow = '0 2px 6px rgba(0,0,0,0.95), 0 4px 14px rgba(0,0,0,0.85)';
  } else if (merged.shadowMode === 'classic') {
    textShadow = [
      '2px 0 0 #000',
      '-2px 0 0 #000',
      '0 2px 0 #000',
      '0 -2px 0 #000',
      '1.5px 1.5px 0 #000',
      '-1.5px -1.5px 0 #000',
      '1.5px -1.5px 0 #000',
      '-1.5px 1.5px 0 #000',
      '0 3px 8px rgba(0,0,0,0.95)',
    ].join(', ');
  } else if (merged.shadowMode === 'glow') {
    textShadow = `0 0 10px ${merged.color}, 0 2px 6px rgba(0,0,0,0.95), 1px 1px 0 #000`;
  }

  const align = cue?.align;
  const textAlign =
    align === 1 || align === 4 || align === 7
      ? 'left'
      : align === 3 || align === 6 || align === 9
        ? 'right'
        : 'center';

  const isCustomColor = merged.color && merged.color.toUpperCase() !== DEFAULT_SUBTITLE_STYLE.color.toUpperCase();

  return {
    fontSize: `calc(clamp(0.98rem, 1.85vw, 1.32rem) * ${scale})`,
    fontFamily: FONT_FAMILIES[merged.fontFamily] || FONT_FAMILIES.sans,
    color: isCustomColor ? merged.color : (cue?.color || merged.color),
    fontWeight: (merged.bold || cue?.bold) ? 800 : 500,
    fontStyle: (merged.italic || cue?.italic) ? 'italic' : 'normal',
    background,
    backdropFilter,
    WebkitBackdropFilter: backdropFilter,
    boxShadow,
    textShadow,
    textAlign,
    width,
    padding: merged.bgMode === 'none' ? '2px 8px' : '6px 16px',
  };
}

/**
 * VLC SPU (SubPicture Unit) Subtitle Renderer Overlay
 * Supports ASS/SSA alignment (\an1..\an9), SRT/VTT styling, full user appearance customization,
 * and automatic bottom lift when player controls are visible.
 */
export default function VlcSubtitleOverlay({
  cues = [],
  enabled = true,
  videoRef = null,
  isPlaying = false,
  currentTime = 0,
  delayMs = 0,
  subtitleStyle = DEFAULT_SUBTITLE_STYLE,
  controlsVisible = false,
}) {
  const [activeCues, setActiveCues] = useState([]);

  useEffect(() => {
    if (!enabled || !cues || cues.length === 0) {
      setActiveCues((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    let lastSig = '';
    const syncCues = () => {
      const tSec = videoRef?.current ? videoRef.current.currentTime : currentTime;
      const next = findActiveCuesAtTime(cues, Math.round((tSec || 0) * 1000), delayMs);
      const sig = next.length === 0
        ? ''
        : next.map((c) => `${c.startMs}:${c.endMs}:${c.text}`).join('|');
      if (sig !== lastSig) {
        lastSig = sig;
        setActiveCues(next);
      }
    };

    syncCues();

    const v = videoRef?.current;
    if (v) {
      v.addEventListener('seeked', syncCues);
      v.addEventListener('timeupdate', syncCues);
    }

    let timer = null;
    if (isPlaying) {
      timer = setInterval(syncCues, 80);
    }

    return () => {
      if (v) {
        v.removeEventListener('seeked', syncCues);
        v.removeEventListener('timeupdate', syncCues);
      }
      if (timer) clearInterval(timer);
    };
  }, [enabled, cues, videoRef, isPlaying, delayMs, currentTime]);

  if (!enabled || activeCues.length === 0) return null;

  const mergedStyle = { ...DEFAULT_SUBTITLE_STYLE, ...subtitleStyle };
  const baseBottom = Number.isFinite(mergedStyle.bottomOffset) ? mergedStyle.bottomOffset : 28;
  const effectiveBottom = controlsVisible ? Math.max(baseBottom, 98) : baseBottom;

  const topCues = activeCues.filter((c) => c.align >= 7 && c.align <= 9);
  const midCues = activeCues.filter((c) => c.align >= 4 && c.align <= 6);
  const bottomCues = activeCues.filter((c) => !c.align || (c.align >= 1 && c.align <= 3));

  const renderCueGroup = (group, regionClass, regionInlineStyle = undefined) => {
    if (group.length === 0) return null;
    return (
      <div className={`vlc-spu-region ${regionClass}`} style={regionInlineStyle}>
        {group.map((cue, idx) => (
          <div
            key={`${cue.startMs}-${idx}`}
            className="vlc-spu-cue"
            style={buildCueStyleObject(mergedStyle, cue)}
          >
            {cue.text.split('\n').map((line, lIdx) => (
              <React.Fragment key={lIdx}>
                {lIdx > 0 && <br />}
                {line}
              </React.Fragment>
            ))}
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="vlc-spu-layer" aria-live="polite" aria-atomic="true">
      {renderCueGroup(topCues, 'region-top')}
      {renderCueGroup(midCues, 'region-middle')}
      {renderCueGroup(bottomCues, 'region-bottom', { bottom: `${effectiveBottom}px` })}
    </div>
  );
}
