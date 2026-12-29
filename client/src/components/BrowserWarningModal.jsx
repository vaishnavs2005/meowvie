import React from 'react';
import { AlertTriangle } from 'lucide-react';

/**
 * Returns true for Google Chrome (excluding Safari, Firefox, Edge, Opera, Brave,
 * Vivaldi, Samsung Internet, and iOS WebKit wrappers like CriOS).
 */
export function isGoogleChrome(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return true;
  const ua = nav.userAgent || '';
  const uaData = nav.userAgentData;

  if (uaData && Array.isArray(uaData.brands) && uaData.brands.length > 0) {
    const hasGoogleChrome = uaData.brands.some((b) => b.brand === 'Google Chrome');
    const isExcludedFork = uaData.brands.some((b) =>
      /Microsoft Edge|Opera|Brave|Vivaldi|Samsung Internet/i.test(b.brand)
    );
    return hasGoogleChrome && !isExcludedFork && !nav.brave;
  }

  const hasChrome = /\bChrome\/\d+/i.test(ua);
  const isFork = /\b(Edg|EdgA|EdgiOS|OPR|Opera|Vivaldi|SamsungBrowser|YaBrowser|UCBrowser|DuckDuckGo|Brave)\//i.test(ua);
  return hasChrome && !isFork && !nav.brave;
}

export default function BrowserWarningModal({ isOpen, onEnterAnyway }) {
  if (!isOpen) return null;

  return (
    <div className="browser-warn-backdrop" role="dialog" aria-modal="true" aria-labelledby="browser-warn-title">
      <div className="browser-warn-card">
        <div className="browser-warn-icon" aria-hidden="true">
          <AlertTriangle size={24} />
        </div>
        <h2 id="browser-warn-title" className="browser-warn-title">Chrome Recommended</h2>
        <p className="browser-warn-text">
          Without Google Chrome, videos won&apos;t play properly. Meowvie requires a Chromium-based video player for smooth playback and audio.
        </p>
        <div className="browser-warn-actions">
          <button
            type="button"
            className="browser-warn-btn"
            onClick={onEnterAnyway}
          >
            Enter anyways
          </button>
          <a
            href="https://www.google.com/chrome/"
            target="_blank"
            rel="noopener noreferrer"
            className="browser-warn-link"
          >
            Get Google Chrome
          </a>
        </div>
      </div>
    </div>
  );
}
