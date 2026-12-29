import React, { useState, useId, useEffect, useRef, useCallback } from 'react';
import { X, Send } from 'lucide-react';

const RATING_LABELS = {
  0.5: 'Ouch',
  1: 'Skip it',
  1.5: 'Rough',
  2: 'Meh',
  2.5: 'Fair',
  3: 'Decent',
  3.5: 'Good',
  4: 'Great',
  4.5: 'Loved it',
  5: 'Masterpiece!',
};

function StarGlyph({ fill = 0, size = 28 }) {
  const gradId = useId().replace(/:/g, '');
  const clamped = Math.max(0, Math.min(1, fill));
  const pct = `${Math.round(clamped * 100)}%`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="rating-star-svg"
    >
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset={pct} style={{ stopColor: 'var(--star-fill, #E7A227)' }} />
          <stop offset={pct} style={{ stopColor: 'var(--star-empty, rgba(160, 145, 120, 0.25))' }} />
        </linearGradient>
      </defs>
      <path
        d="M12 2.4l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.3l-5.84 3.06 1.11-6.5-4.72-4.6 6.53-.95L12 2.4z"
        fill={`url(#${gradId})`}
        style={{ stroke: 'var(--star-stroke, #1A1A1A)' }}
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Reusable read-only 5-star row with half-star precision (used in chat rating cards).
 */
export function StarRow({ score = 0, size = 15 }) {
  const val = Math.max(0, Math.min(5, Number(score) || 0));
  return (
    <span className="rating-star-row" aria-label={`${val} out of 5 stars`}>
      {[1, 2, 3, 4, 5].map((i) => {
        const fill = val >= i ? 1 : val >= i - 0.5 ? 0.5 : 0;
        return <StarGlyph key={i} fill={fill} size={size} />;
      })}
    </span>
  );
}

const FADE_DURATION_MS = 260;

export default function MovieRatingPopup({
  movieTitle = 'this movie',
  aboveChatIcon = false,
  isDimmed = false,
  inline = false,
  onSend,
  onDismiss,
}) {
  const [isExpanded, setIsExpanded] = useState(inline);
  const [isVisible, setIsVisible] = useState(false);
  const [rating, setRating] = useState(0);
  const [hoverRating, setHoverRating] = useState(0);
  const [comment, setComment] = useState('');
  const transitionTimerRef = useRef(null);
  const rafRef = useRef(null);
  const isTransitioningRef = useRef(false);

  const scheduleFadeIn = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = requestAnimationFrame(() => {
        setIsVisible(true);
      });
    });
  }, []);

  useEffect(() => {
    scheduleFadeIn();
    return () => {
      if (transitionTimerRef.current) clearTimeout(transitionTimerRef.current);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [scheduleFadeIn]);

  const fadeOutThen = useCallback((callback) => {
    if (isTransitioningRef.current) return;
    isTransitioningRef.current = true;
    setIsVisible(false);
    if (transitionTimerRef.current) clearTimeout(transitionTimerRef.current);
    transitionTimerRef.current = setTimeout(() => {
      isTransitioningRef.current = false;
      callback();
    }, FADE_DURATION_MS);
  }, []);

  const handleOpenPanel = () => {
    fadeOutThen(() => {
      setIsExpanded(true);
      scheduleFadeIn();
    });
  };

  const handleDismiss = () => {
    fadeOutThen(() => {
      if (onDismiss) onDismiss();
    });
  };

  const displayRating = hoverRating || rating;
  const cleanTitle = movieTitle
    ? movieTitle.replace(/\.(mkv|mp4|webm|avi|mov|m4v|ts|flv|wmv)$/i, '')
    : 'this movie';

  const handleSubmit = (e) => {
    e.preventDefault();
    if (rating < 0.5 || isTransitioningRef.current) return;

    const payload = {
      score: rating,
      movieTitle: cleanTitle,
      comment: comment.trim(),
    };
    fadeOutThen(() => {
      if (onSend) onSend(payload);
    });
  };

  const handleKeyStep = (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setRating((prev) => Math.min(5, Math.max(0.5, Math.round((prev + 0.5) * 2) / 2)));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      setRating((prev) => Math.max(0.5, Math.round((prev - 0.5) * 2) / 2));
    }
  };

  const anchorClass = !inline && aboveChatIcon ? 'above-chat-icon' : '';
  const visibleClass = isVisible ? 'is-visible' : 'is-hidden';
  const dimClass = !inline && isDimmed ? 'is-dimmed' : '';
  const inlineClass = inline ? 'is-inline' : '';

  if (!inline && !isExpanded) {
    return (
      <div
        className={`movie-rating-pill ${anchorClass} ${visibleClass} ${dimClass}`}
        role="region"
        aria-label="Rate the movie"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="movie-rating-pill-trigger"
          onClick={handleOpenPanel}
          aria-expanded="false"
        >
          <StarGlyph fill={1} size={15} />
          <span>Rate the movie</span>
        </button>
        <button
          type="button"
          className="movie-rating-pill-close"
          onClick={handleDismiss}
          aria-label="Dismiss rate prompt"
          title="Dismiss"
        >
          <X size={12} />
        </button>
      </div>
    );
  }

  return (
    <div
      className={`movie-rating-popup ${anchorClass} ${inlineClass} ${visibleClass}`}
      role="dialog"
      aria-label="Rate this movie"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="movie-rating-header">
        <div className="movie-rating-heading">
          <span className="movie-rating-badge">RATE IT</span>
          <span className="movie-rating-title" title={cleanTitle}>
            {cleanTitle}
          </span>
        </div>
        <button
          type="button"
          className="movie-rating-close"
          onClick={handleDismiss}
          aria-label="Dismiss rating popup"
          title="Dismiss"
        >
          <X size={14} />
        </button>
      </div>

      <form className="movie-rating-form" onSubmit={handleSubmit}>
        <div
          className="movie-rating-stars"
          onMouseLeave={() => setHoverRating(0)}
          onKeyDown={handleKeyStep}
          tabIndex={0}
          role="radiogroup"
          aria-label="Star rating from 0.5 to 5 stars"
        >
          {[1, 2, 3, 4, 5].map((i) => {
            const fill = displayRating >= i ? 1 : displayRating >= i - 0.5 ? 0.5 : 0;
            const halfVal = i - 0.5;
            return (
              <div key={i} className="rating-star-slot">
                <StarGlyph fill={fill} size={30} />
                <button
                  type="button"
                  className="rating-star-hit left"
                  onMouseEnter={() => setHoverRating(halfVal)}
                  onFocus={() => setHoverRating(halfVal)}
                  onBlur={() => setHoverRating(0)}
                  onClick={() => setRating(halfVal)}
                  aria-label={`${halfVal} stars`}
                  aria-checked={rating === halfVal}
                  role="radio"
                />
                <button
                  type="button"
                  className="rating-star-hit right"
                  onMouseEnter={() => setHoverRating(i)}
                  onFocus={() => setHoverRating(i)}
                  onBlur={() => setHoverRating(0)}
                  onClick={() => setRating(i)}
                  aria-label={`${i} stars`}
                  aria-checked={rating === i}
                  role="radio"
                />
              </div>
            );
          })}
        </div>

        <div className="movie-rating-readout">
          {displayRating > 0 ? (
            <>
              <span className="movie-rating-score">{displayRating.toFixed(1)} / 5</span>
              <span className="movie-rating-label">{RATING_LABELS[displayRating] || ''}</span>
            </>
          ) : (
            <span className="movie-rating-hint">Tap left side for half star</span>
          )}
        </div>

        <div className="movie-rating-action-row">
          <input
            type="text"
            className="movie-rating-input"
            placeholder="Add a quick note... (optional)"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            maxLength={140}
          />
          <button
            type="submit"
            className="movie-rating-share-btn"
            disabled={rating < 0.5}
            aria-label="Send rating to chat"
            title="Send rating to chat"
          >
            <Send size={15} />
          </button>
        </div>
      </form>
    </div>
  );
}
