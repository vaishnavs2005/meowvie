import React, { useState } from 'react';
import {
  Headphones,
  Subtitles,
  Check,
  Upload,
  Cpu,
  Volume2,
  Minus,
  Plus,
  RotateCcw,
  Loader2,
  X,
  AlertCircle,
  Palette,
} from 'lucide-react';
import { DEFAULT_SUBTITLE_STYLE, buildCueStyleObject } from './VlcSubtitleOverlay';

const TEXT_COLOR_PRESETS = [
  { hex: '#FFFDF8', label: 'White' },
  { hex: '#FFE066', label: 'Yellow' },
  { hex: '#E7A227', label: 'Amber' },
  { hex: '#67E8F9', label: 'Cyan' },
  { hex: '#6EE7B7', label: 'Mint' },
  { hex: '#FDA4AF', label: 'Rose' },
];

const BG_COLOR_PRESETS = [
  { hex: '#0E0D12', label: 'Black' },
  { hex: '#1E293B', label: 'Slate' },
  { hex: '#172554', label: 'Navy' },
  { hex: '#2D2218', label: 'Sepia' },
];

/**
 * VLC Audio Track & WASM Engine Popover Menu
 */
export function VlcAudioMenu({
  audioTracks = [],
  selectedAudioIndex = 0,
  onSelectAudioTrack,
  audioEngineMode = 'native', // 'native' | 'vlc-wasm'
  onToggleAudioEngineMode,
  audioGain = 1.0,
  onChangeAudioGain,
  isAudioDecoding = false,
  onClose,
}) {
  return (
    <div className="track-popover-menu audio-popover vlc-popover" onClick={(e) => e.stopPropagation()}>
      <div className="track-popover-header">
        <div className="vlc-popover-title">
          <Headphones size={15} color="#E8402C" />
          <strong>VLC Audio Engine &amp; Tracks</strong>
        </div>
        <button type="button" className="track-popover-close" onClick={onClose} aria-label="Close audio menu">
          <X size={14} />
        </button>
      </div>

      {/* Engine Status Strip */}
      <div className="vlc-engine-strip">
        <div className="vlc-engine-badge-row">
          <span className={`vlc-engine-pill ${audioEngineMode === 'vlc-wasm' ? 'wasm' : 'native'}`}>
            <Cpu size={12} />
            {audioEngineMode === 'vlc-wasm' ? 'VLC WASM Decoder Active' : 'Direct Audio Pass-Through'}
          </span>
          {isAudioDecoding && (
            <span className="vlc-decoding-chip">
              <Loader2 size={12} className="spin" /> Decoding
            </span>
          )}
        </div>
        <button
          type="button"
          className="vlc-mode-switch-btn"
          onClick={onToggleAudioEngineMode}
          title="Switch between browser pass-through and VLC universal WASM decoder"
        >
          {audioEngineMode === 'vlc-wasm' ? 'Try Native' : 'Force VLC Decoder'}
        </button>
      </div>

      <div className="track-popover-list">
        {audioTracks.length === 0 ? (
          <div className="vlc-empty-tracks">
            Default stream audio active. Multi-track info unavailable for this file.
          </div>
        ) : (
          audioTracks.map((track, idx) => (
            <button
              type="button"
              key={track.uid ?? track.number ?? idx}
              className={`track-option-item ${selectedAudioIndex === idx ? 'selected' : ''}`}
              onClick={() => onSelectAudioTrack(idx)}
            >
              <div className="track-option-left">
                <span className={`track-radio ${selectedAudioIndex === idx ? 'checked' : ''}`} />
                <div className="track-option-text">
                  <div className="track-option-title">
                    <span>#{idx + 1} &middot; {track.languageName && track.languageName !== 'Default' && track.languageName !== 'Undetermined' ? `[${track.languageName}] ` : ''}{track.name}</span>
                    {track.isDefault && <span className="track-tag default">Default</span>}
                    {!track.browserNativeAudio && <span className="track-tag vlc">WASM</span>}
                  </div>
                  <div className="track-option-meta">
                    {track.codecName} &bull; {track.channelString}
                    {track.samplingFrequency ? ` • ${Math.round(track.samplingFrequency / 1000)}kHz` : ''}
                  </div>
                </div>
              </div>
              {selectedAudioIndex === idx && <Check size={16} color="#E8402C" />}
            </button>
          ))
        )}
      </div>

      {/* VLC Preamp / Boost (up to 200% when WASM audio is active) */}
      {audioEngineMode === 'vlc-wasm' && (
        <div className="vlc-preamp-section">
          <div className="vlc-preamp-row">
            <span className="vlc-preamp-label">
              <Volume2 size={13} /> VLC Preamp Boost
            </span>
            <span className="vlc-preamp-val">{Math.round(audioGain * 100)}%</span>
          </div>
          <input
            type="range"
            min="0.5"
            max="2.0"
            step="0.05"
            value={audioGain}
            onChange={(e) => onChangeAudioGain(parseFloat(e.target.value))}
            className="vlc-preamp-slider"
            aria-label="VLC Audio Preamp Gain"
          />
        </div>
      )}

      <div className="track-popover-footer">
        <span>Supports AC-3, E-AC-3, DTS, TrueHD, FLAC, ALAC, Vorbis, Opus &amp; more</span>
      </div>
    </div>
  );
}

/**
 * VLC Subtitle (SPU) Popover Menu
 * Supports: Embedded MKV/MP4 subtitle loading, Local subtitle import, Sync Delay,
 * and full appearance customization (size, color, font, background, shadow, position).
 */
export function VlcSubtitleMenu({
  embeddedTracks = [],
  importedTracks = [],
  activeSubtitleId = 'off', // 'off' | `emb:${idx}` | `loc:${id}`
  loadingTrackKey = null,
  loadProgress = 0,
  onSelectEmbeddedTrack,
  onSelectImportedTrack,
  onDisableSubtitles,
  onTriggerImportLocal,
  subtitleDelayMs = 0,
  onChangeDelayMs,
  subtitleStyle = DEFAULT_SUBTITLE_STYLE,
  onChangeSubtitleStyle,
  onResetSubtitleStyle,
  onClose,
}) {
  const [subTab, setSubTab] = useState('tracks'); // 'tracks' | 'style'
  const mergedStyle = { ...DEFAULT_SUBTITLE_STYLE, ...subtitleStyle };

  const updateStyle = (patch) => {
    if (onChangeSubtitleStyle) {
      onChangeSubtitleStyle({ ...mergedStyle, ...patch });
    }
  };

  return (
    <div className="track-popover-menu subtitle-popover vlc-popover" onClick={(e) => e.stopPropagation()}>
      <div className="track-popover-header">
        <div className="vlc-popover-title">
          <Subtitles size={15} color="#E7A227" />
          <strong>VLC Subtitles</strong>
        </div>
        <button type="button" className="track-popover-close" onClick={onClose} aria-label="Close subtitle menu">
          <X size={14} />
        </button>
      </div>

      {/* Mode Switch Tabs: Tracks vs Customize Style */}
      <div className="vlc-sub-tabs">
        <button
          type="button"
          className={`vlc-sub-tab ${subTab === 'tracks' ? 'active' : ''}`}
          onClick={() => setSubTab('tracks')}
        >
          <Subtitles size={13} />
          <span>Tracks &amp; Import</span>
        </button>
        <button
          type="button"
          className={`vlc-sub-tab ${subTab === 'style' ? 'active' : ''}`}
          onClick={() => setSubTab('style')}
        >
          <Palette size={13} />
          <span>Customize Style</span>
        </button>
      </div>

      {subTab === 'tracks' ? (
        <>
          {/* Import Local Subtitle Action */}
          <div className="vlc-sub-import-bar">
            <button
              type="button"
              className="vlc-sub-import-btn"
              onClick={onTriggerImportLocal}
            >
              <Upload size={14} />
              <span>Import Local Subtitle (.srt, .ass, .vtt, .sub)</span>
            </button>
          </div>

          <div className="track-popover-list">
            {/* Off Option */}
            <button
              type="button"
              className={`track-option-item ${activeSubtitleId === 'off' ? 'selected' : ''}`}
              onClick={onDisableSubtitles}
            >
              <div className="track-option-left">
                <span className={`track-radio ${activeSubtitleId === 'off' ? 'checked' : ''}`} />
                <div className="track-option-text">
                  <div className="track-option-title">Subtitles Off</div>
                  <div className="track-option-meta">Hide on-screen captions</div>
                </div>
              </div>
              {activeSubtitleId === 'off' && <Check size={16} color="#E8402C" />}
            </button>

            {/* Embedded MKV / Container Subtitles */}
            {embeddedTracks.length > 0 && (
              <>
                <div className="vlc-track-section-label">Embedded in Movie File ({embeddedTracks.length})</div>
                {embeddedTracks.map((track, idx) => {
                  const key = `emb:${idx}`;
                  const isSelected = activeSubtitleId === key;
                  const isLoading = loadingTrackKey === key;
                  const isBitmap = track.textBasedSubtitle === false;
                  return (
                    <button
                      type="button"
                      key={track.uid ?? track.number ?? idx}
                      className={`track-option-item ${isSelected ? 'selected' : ''}`}
                      onClick={() => onSelectEmbeddedTrack(idx)}
                      disabled={isLoading || isBitmap}
                      title={isBitmap ? 'Bitmap subtitles (PGS/VobSub) cannot be extracted as text; import a local .srt/.ass instead' : 'Load embedded subtitle track'}
                    >
                      <div className="track-option-left">
                        <span className={`track-radio ${isSelected ? 'checked' : ''}`} />
                        <div className="track-option-text">
                          <div className="track-option-title">
                            <span>#{idx + 1} &middot; {track.languageName && track.languageName !== 'Default' && track.languageName !== 'Undetermined' ? `[${track.languageName}] ` : ''}{track.name}</span>
                            {track.isDefault && <span className="track-tag default">Default</span>}
                            {track.isForced && <span className="track-tag forced">Forced</span>}
                            {isBitmap && <span className="track-tag bitmap">Bitmap</span>}
                          </div>
                          <div className="track-option-meta">
                            {track.codecName} &bull; {track.languageName}
                            {isLoading && ` • Extracting ${loadProgress}%`}
                            {track.loadedCueCount ? ` • ${track.loadedCueCount} lines ready` : ''}
                          </div>
                        </div>
                      </div>
                      {isLoading ? (
                        <Loader2 size={15} className="spin" color="#E7A227" />
                      ) : isBitmap ? (
                        <AlertCircle size={15} color="#8B7E6A" />
                      ) : isSelected ? (
                        <Check size={16} color="#E8402C" />
                      ) : null}
                    </button>
                  );
                })}
              </>
            )}

            {/* Imported Local Subtitles */}
            {importedTracks.length > 0 && (
              <>
                <div className="vlc-track-section-label">Imported Local Subtitles ({importedTracks.length})</div>
                {importedTracks.map((sub) => {
                  const key = `loc:${sub.id}`;
                  const isSelected = activeSubtitleId === key;
                  return (
                    <button
                      type="button"
                      key={sub.id}
                      className={`track-option-item ${isSelected ? 'selected' : ''}`}
                      onClick={() => onSelectImportedTrack(sub.id)}
                    >
                      <div className="track-option-left">
                        <span className={`track-radio ${isSelected ? 'checked' : ''}`} />
                        <div className="track-option-text">
                          <div className="track-option-title">
                            <span>{sub.name}</span>
                            <span className="track-tag local">Local</span>
                          </div>
                          <div className="track-option-meta">
                            {sub.format?.toUpperCase() || 'SRT'} &bull; {sub.cues.length} lines
                          </div>
                        </div>
                      </div>
                      {isSelected && <Check size={16} color="#E8402C" />}
                    </button>
                  );
                })}
              </>
            )}
          </div>

          {/* Sync Delay Footer */}
          <div className="vlc-sub-controls-footer">
            <div className="vlc-sub-ctrl-row">
              <span className="vlc-sub-ctrl-label">Sync Delay (G / H)</span>
              <div className="vlc-delay-controls">
                <button
                  type="button"
                  className="vlc-delay-btn"
                  onClick={() => onChangeDelayMs(subtitleDelayMs - 250)}
                  title="Advance subtitles (-250ms)"
                >
                  <Minus size={12} />
                </button>
                <span className="vlc-delay-val">
                  {subtitleDelayMs === 0 ? '0.00s' : `${subtitleDelayMs > 0 ? '+' : ''}${(subtitleDelayMs / 1000).toFixed(2)}s`}
                </span>
                <button
                  type="button"
                  className="vlc-delay-btn"
                  onClick={() => onChangeDelayMs(subtitleDelayMs + 250)}
                  title="Delay subtitles (+250ms)"
                >
                  <Plus size={12} />
                </button>
                {subtitleDelayMs !== 0 && (
                  <button
                    type="button"
                    className="vlc-delay-btn"
                    onClick={() => onChangeDelayMs(0)}
                    title="Reset subtitle delay"
                  >
                    <RotateCcw size={11} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
      ) : (
        <div className="vlc-style-editor">
          {/* Live Subtitle Preview */}
          <div className="vlc-style-preview-stage">
            <div
              className="vlc-spu-cue vlc-style-preview-cue"
              style={{
                ...buildCueStyleObject(mergedStyle, null),
                fontSize: `${Math.round(15 * ((mergedStyle.sizeScale || 100) / 100))}px`,
              }}
            >
              Sample subtitle text preview
            </div>
          </div>

          <div className="vlc-style-scroll">
            {/* Size Slider */}
            <div className="vlc-style-group">
              <div className="vlc-style-label-row">
                <span>Font Size</span>
                <span className="vlc-style-val">{mergedStyle.sizeScale}%</span>
              </div>
              <input
                type="range"
                min="65"
                max="180"
                step="5"
                value={mergedStyle.sizeScale}
                onChange={(e) => updateStyle({ sizeScale: parseInt(e.target.value, 10) })}
                className="vlc-preamp-slider"
              />
            </div>

            {/* Text Color */}
            <div className="vlc-style-group">
              <div className="vlc-style-label-row">
                <span>Text Color</span>
                <span className="vlc-style-val">{mergedStyle.color.toUpperCase()}</span>
              </div>
              <div className="vlc-swatch-row">
                {TEXT_COLOR_PRESETS.map((c) => (
                  <button
                    type="button"
                    key={c.hex}
                    className={`vlc-color-swatch ${mergedStyle.color.toUpperCase() === c.hex ? 'active' : ''}`}
                    style={{ background: c.hex }}
                    onClick={() => updateStyle({ color: c.hex })}
                    title={c.label}
                  />
                ))}
                <label className="vlc-color-picker-btn" title="Pick custom text color">
                  <input
                    type="color"
                    value={mergedStyle.color}
                    onChange={(e) => updateStyle({ color: e.target.value })}
                  />
                  <span>+</span>
                </label>
              </div>
            </div>

            {/* Font Family & Bold/Italic */}
            <div className="vlc-style-group">
              <div className="vlc-style-label-row">
                <span>Font &amp; Weight</span>
              </div>
              <div className="vlc-pill-wrap">
                {[
                  { id: 'sans', label: 'Sans' },
                  { id: 'cinema', label: 'Cinema' },
                  { id: 'serif', label: 'Serif' },
                  { id: 'mono', label: 'Mono' },
                ].map((f) => (
                  <button
                    type="button"
                    key={f.id}
                    className={`vlc-size-pill ${mergedStyle.fontFamily === f.id ? 'active' : ''}`}
                    onClick={() => updateStyle({ fontFamily: f.id })}
                  >
                    {f.label}
                  </button>
                ))}
                <button
                  type="button"
                  className={`vlc-size-pill ${mergedStyle.bold ? 'active' : ''}`}
                  onClick={() => updateStyle({ bold: !mergedStyle.bold })}
                  title="Toggle Bold"
                >
                  <strong>B</strong>
                </button>
                <button
                  type="button"
                  className={`vlc-size-pill ${mergedStyle.italic ? 'active' : ''}`}
                  onClick={() => updateStyle({ italic: !mergedStyle.italic })}
                  title="Toggle Italic"
                >
                  <em>I</em>
                </button>
              </div>
            </div>

            {/* Background Style */}
            <div className="vlc-style-group">
              <div className="vlc-style-label-row">
                <span>Background</span>
                <span className="vlc-style-val">{mergedStyle.bgMode === 'none' ? 'Off' : `${mergedStyle.bgOpacity}%`}</span>
              </div>
              <div className="vlc-pill-wrap">
                {[
                  { id: 'none', label: 'None' },
                  { id: 'pill', label: 'Box' },
                  { id: 'blur', label: 'Frosted' },
                  { id: 'strip', label: 'Full Strip' },
                ].map((b) => (
                  <button
                    type="button"
                    key={b.id}
                    className={`vlc-size-pill ${mergedStyle.bgMode === b.id ? 'active' : ''}`}
                    onClick={() => updateStyle({ bgMode: b.id })}
                  >
                    {b.label}
                  </button>
                ))}
              </div>
              {mergedStyle.bgMode !== 'none' && (
                <>
                  <div className="vlc-swatch-row" style={{ marginTop: '6px' }}>
                    {BG_COLOR_PRESETS.map((c) => (
                      <button
                        type="button"
                        key={c.hex}
                        className={`vlc-color-swatch ${mergedStyle.bgColor.toUpperCase() === c.hex ? 'active' : ''}`}
                        style={{ background: c.hex }}
                        onClick={() => updateStyle({ bgColor: c.hex })}
                        title={`Background: ${c.label}`}
                      />
                    ))}
                    <label className="vlc-color-picker-btn" title="Pick custom background color">
                      <input
                        type="color"
                        value={mergedStyle.bgColor}
                        onChange={(e) => updateStyle({ bgColor: e.target.value })}
                      />
                      <span>+</span>
                    </label>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="5"
                    value={mergedStyle.bgOpacity}
                    onChange={(e) => updateStyle({ bgOpacity: parseInt(e.target.value, 10) })}
                    className="vlc-preamp-slider"
                    aria-label="Background opacity"
                  />
                </>
              )}
            </div>

            {/* Shadow & Outline */}
            <div className="vlc-style-group">
              <div className="vlc-style-label-row">
                <span>Shadow &amp; Outline</span>
              </div>
              <div className="vlc-pill-wrap">
                {[
                  { id: 'none', label: 'None' },
                  { id: 'drop', label: 'Drop Shadow' },
                  { id: 'classic', label: 'Outline' },
                  { id: 'glow', label: 'Glow' },
                ].map((sh) => (
                  <button
                    type="button"
                    key={sh.id}
                    className={`vlc-size-pill ${mergedStyle.shadowMode === sh.id ? 'active' : ''}`}
                    onClick={() => updateStyle({ shadowMode: sh.id })}
                  >
                    {sh.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Vertical Position */}
            <div className="vlc-style-group">
              <div className="vlc-style-label-row">
                <span>Bottom Position</span>
                <span className="vlc-style-val">{mergedStyle.bottomOffset}px</span>
              </div>
              <input
                type="range"
                min="12"
                max="140"
                step="4"
                value={mergedStyle.bottomOffset}
                onChange={(e) => updateStyle({ bottomOffset: parseInt(e.target.value, 10) })}
                className="vlc-preamp-slider"
              />
            </div>
          </div>

          <div className="vlc-style-footer">
            <button type="button" className="vlc-reset-style-btn" onClick={onResetSubtitleStyle}>
              <RotateCcw size={12} /> Reset Defaults
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
