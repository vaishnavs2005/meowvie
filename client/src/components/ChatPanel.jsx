import React, { useState, useRef, useEffect } from 'react';
import { MessageSquare, Send, Clock, ChevronRight, Sparkles } from 'lucide-react';
import { REACTIONS } from '../utils/reactions';
import {
  TIMECODE_REGEX,
  HAS_TIMECODE_REGEX,
  formatTimecode,
  parseTimecodeToSeconds,
} from '../utils/timecode';
import MovieRatingPopup, { StarRow } from './MovieRatingPopup';

export default function ChatPanel({
  messages = [],
  currentUser,
  currentVideoTime = 0,
  onSendMessage,
  onSendReaction,
  onSeekToTime,
  showDeferredRating = false,
  ratingMovieTitle = 'this movie',
  onSubmitRating,
  isCollapsed,
  onToggleCollapse,
}) {
  const [inputText, setInputText] = useState('');
  const [isInlineRatingOpen, setIsInlineRatingOpen] = useState(false);
  const messagesEndRef = useRef(null);

  useEffect(() => {
    if (!showDeferredRating) {
      setIsInlineRatingOpen(false);
    }
  }, [showDeferredRating]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  const handleSend = (e) => {
    e.preventDefault();
    if (!inputText.trim()) return;

    // Check if user clicked the "add timecode" button or wants timecode attached
    onSendMessage(inputText);
    setInputText('');
  };

  const handleInsertCurrentTimecode = () => {
    const tc = formatTimecode(currentVideoTime);
    if (tc) {
      setInputText((prev) => (prev ? `${prev} @${tc} ` : `@${tc} `));
    }
  };

  // Helper to parse @H:MM:SS, @MM:SS, and legacy @MMM:SS timecodes into clickable buttons
  const renderMessageContent = (text) => {
    const safeText = typeof text === 'string' ? text : '';
    const timecodeRegex = new RegExp(TIMECODE_REGEX.source, 'g');
    const parts = [];
    let lastIdx = 0;
    let match;

    while ((match = timecodeRegex.exec(safeText)) !== null) {
      if (match.index > lastIdx) {
        parts.push(safeText.substring(lastIdx, match.index));
      }
      const timeStr = match[1];
      const targetSeconds = parseTimecodeToSeconds(timeStr);

      parts.push(
        <button
          key={match.index}
          className="message-timecode-tag"
          onClick={(e) => {
            e.stopPropagation();
            if (onSeekToTime) onSeekToTime(targetSeconds);
          }}
          title={`Jump video to ${timeStr}`}
        >
          <Clock size={11} /> {timeStr}
        </button>
      );
      lastIdx = timecodeRegex.lastIndex;
    }

    if (lastIdx < safeText.length) {
      parts.push(safeText.substring(lastIdx));
    }

    return parts.length > 0 ? parts : safeText;
  };

  if (isCollapsed) {
    return (
      <button
        onClick={onToggleCollapse}
        className="chat-collapsed-floating-btn"
      >
        <MessageSquare size={18} /> Chat ({messages.length})
      </button>
    );
  }

  return (
    <aside className="chat-sidebar">
      <div className="chat-header">
        <div className="chat-header-title">
          <MessageSquare size={18} color="var(--accent-red)" />
          <span>Party Chat</span>
          <span style={{ fontSize: '0.75rem', fontWeight: 800, color: 'var(--accent-red)', background: 'var(--bg-cream)', padding: '2px 8px', borderRadius: 'var(--radius-full)', border: '1.5px solid var(--border-olive)' }}>{messages.length}</span>
        </div>
      </div>

      <div className="chat-messages-container">
        {messages.length === 0 ? (
          <div className="empty-chat-state">
            <img src="/emojis/chat.png" alt="chat" className="empty-chat-icon" />
            <div className="empty-chat-title">Grab the popcorn! 🎬</div>
            <p className="empty-chat-sub">React or say something — your crew is watching.</p>
          </div>
        ) : (
          messages.map((msg) => {
            const isMine = currentUser && (msg.senderId === currentUser.id || msg.sender === currentUser.username);
            return (
              <div
                key={msg.id}
                className={`message-row ${isMine ? 'mine' : 'theirs'}`}
              >
                <div className="message-meta">
                  {msg.senderAvatar && (
                    <img src={msg.senderAvatar} alt="" className="message-sender-avatar" />
                  )}
                  <span className="message-sender">{msg.sender}</span>
                  <span>
                    {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <div className="message-bubble">
                  {msg.rating ? (
                    <div className="chat-rating-card">
                      <div className="chat-rating-header">
                        <span className="chat-rating-badge">RATING</span>
                        <span className="chat-rating-movie" title={msg.rating.movieTitle}>
                          {msg.rating.movieTitle}
                        </span>
                      </div>
                      <div className="chat-rating-stars-line">
                        <StarRow score={msg.rating.score} size={15} />
                        <span className="chat-rating-score">{Number(msg.rating.score).toFixed(1)}/5</span>
                      </div>
                      {msg.rating.hasComment && msg.text && (
                        <div className="chat-rating-comment">
                          {renderMessageContent(msg.text)}
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      {renderMessageContent(msg.text)}
                      {msg.timecode !== null && msg.timecode !== undefined && !HAS_TIMECODE_REGEX.test(msg.text || '') && (
                        <div style={{ marginTop: '4px' }}>
                          <span
                            className="message-timecode-tag"
                            onClick={() => onSeekToTime && onSeekToTime(msg.timecode)}
                            title="Jump to timecode"
                          >
                            <Clock size={11} /> {formatTimecode(msg.timecode)}
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Deferred Movie Rating Strip (shown only in sidebar chat after dismissing the player prompt) */}
      {showDeferredRating && !isInlineRatingOpen && (
        <button
          type="button"
          className="chat-rate-prompt-bar"
          onClick={() => setIsInlineRatingOpen(true)}
          aria-label="Rate the movie"
        >
          <span className="chat-rate-prompt-left">
            <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 2.4l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.3l-5.84 3.06 1.11-6.5-4.72-4.6 6.53-.95L12 2.4z"
                fill="#E7A227"
                stroke="#1A1A1A"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
            </svg>
            <span>Rate the movie</span>
          </span>
          <span className="chat-rate-prompt-action">Tap to rate →</span>
        </button>
      )}

      {showDeferredRating && isInlineRatingOpen && (
        <div className="chat-rate-inline-wrap">
          <MovieRatingPopup
            inline
            movieTitle={ratingMovieTitle}
            onSend={(payload) => {
              setIsInlineRatingOpen(false);
              if (onSubmitRating) onSubmitRating(payload);
            }}
            onDismiss={() => setIsInlineRatingOpen(false)}
          />
        </div>
      )}

      {/* Quick Reaction Bar */}
      <div className="chat-reaction-bar">
        {REACTIONS.map(({ emoji, image, label }) => (
          <button
            key={emoji}
            className="reaction-btn"
            onClick={() => onSendReaction(emoji)}
            title={`React with ${label}`}
            aria-label={label}
          >
            <img src={image} alt={label} className="reaction-btn-img" />
          </button>
        ))}
      </div>

      {/* Chat Input */}
      <form className="chat-input-bar" onSubmit={handleSend}>
        <button
          type="button"
          onClick={handleInsertCurrentTimecode}
          className="ctrl-btn"
          title={`Insert current timecode (@${formatTimecode(currentVideoTime) || '00:00'})`}
          style={{ width: '32px', height: '32px' }}
        >
          <Clock size={15} />
        </button>
        <input
          type="text"
          className="chat-input"
          placeholder="Say something to your partner..."
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          maxLength={500}
        />
        <button
          type="submit"
          className="chat-send-btn"
          disabled={!inputText.trim()}
          aria-label="Send message"
        >
          <Send size={15} />
        </button>
      </form>
    </aside>
  );
}
