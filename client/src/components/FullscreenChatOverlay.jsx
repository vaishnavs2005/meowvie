import React, { useState, useEffect, useRef, useCallback } from 'react';
import { MessageSquare, Send, Clock, X, Sparkles, ChevronDown } from 'lucide-react';
import { REACTIONS } from '../utils/reactions';
import {
  TIMECODE_REGEX,
  HAS_TIMECODE_REGEX,
  formatTimecode,
  parseTimecodeToSeconds,
} from '../utils/timecode';
import { StarRow } from './MovieRatingPopup';

export default function FullscreenChatOverlay({
  isFullscreen,
  showChatButton = true,
  messages = [],
  currentUser,
  currentVideoTime = 0,
  onSendMessage,
  onSendReaction,
  onSeekToTime,
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [activeToast, setActiveToast] = useState(null);
  const [inputText, setInputText] = useState('');

  const chatBoxRef = useRef(null);
  const chatBtnRef = useRef(null);
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);
  const toastTimeoutRef = useRef(null);
  const prevMessagesLengthRef = useRef(messages.length);
  const shiftDownRef = useRef(false);
  const shiftAccompaniedRef = useRef(false);
  const shiftTimeRef = useRef(0);
  const recentSentRef = useRef(new Set());

  // Helper to reliably identify if a message was sent by the current local user
  const isMessageFromMe = useCallback(
    (msg) => {
      if (!msg) return false;
      if (currentUser) {
        if (msg.senderId && currentUser.id && String(msg.senderId) === String(currentUser.id)) {
          return true;
        }
        if (
          msg.sender &&
          currentUser.username &&
          msg.sender.trim().toLowerCase() === currentUser.username.trim().toLowerCase()
        ) {
          return true;
        }
      }
      if (msg.text && recentSentRef.current.has(msg.text)) {
        return true;
      }
      return false;
    },
    [currentUser]
  );

  // Dismiss chat when clicking outside the chat box
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (e) => {
      if (
        (chatBoxRef.current && chatBoxRef.current.contains(e.target)) ||
        (chatBtnRef.current && chatBtnRef.current.contains(e.target))
      ) {
        return;
      }
      setIsOpen(false);
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [isOpen]);

  // Fullscreen Keyboard Shortcuts:
  // - Tapping 'Shift': Opens chat and places cursor in field, OR closes chat even while cursor is in field!
  // - Pressing 'Escape': Closes chat.
  useEffect(() => {
    if (!isFullscreen) return;

    const handleKeyDown = (e) => {
      if (e.key === 'Shift' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        if (!shiftDownRef.current) {
          shiftDownRef.current = true;
          shiftAccompaniedRef.current = false;
          shiftTimeRef.current = Date.now();
        }
        return;
      }

      // If user presses another key while holding Shift (e.g. Shift+A, Shift+1, etc.),
      // mark it as accompanied so releasing Shift does NOT toggle the chat window
      if (shiftDownRef.current) {
        shiftAccompaniedRef.current = true;
      }

      // Handle Escape key to dismiss chat
      if (e.key === 'Escape' && isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
      }
    };

    const handleKeyUp = (e) => {
      if (e.key === 'Shift' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        const wasAccompanied = shiftAccompaniedRef.current;
        const duration = Date.now() - shiftTimeRef.current;
        shiftDownRef.current = false;
        shiftAccompaniedRef.current = false;

        // Standalone tap of Shift (not part of Shift+A, Shift+?, etc.)
        if (!wasAccompanied && duration < 800) {
          e.preventDefault();
          e.stopPropagation();

          if (isOpen) {
            // Even though cursor is in the field, clicking/tapping Shift closes it!
            setIsOpen(false);
          } else {
            // Opens chat and places cursor directly in the field
            if (toastTimeoutRef.current) {
              clearTimeout(toastTimeoutRef.current);
            }
            setActiveToast(null);
            setIsOpen(true);
            setUnreadCount(0);

            setTimeout(() => {
              inputRef.current?.focus();
            }, 30);
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
    };
  }, [isFullscreen, isOpen]);

  // Auto-scroll chat messages to bottom
  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(() => {
    if (isOpen) {
      scrollToBottom();
    }
  }, [messages, isOpen, scrollToBottom]);

  // Handle incoming messages for 5-second translucent toast preview
  useEffect(() => {
    if (!isFullscreen) return;

    if (messages.length > prevMessagesLengthRef.current) {
      const latestMsg = messages[messages.length - 1];

      const isMine = isMessageFromMe(latestMsg);
      const isSystem = latestMsg?.sender === 'System' || latestMsg?.id?.toString().startsWith('sys_');

      // CRITICAL: Only messages sent by the OTHER person trigger preview toasts and unread counter.
      // Messages sent by this user or system notifications must NEVER pop up.
      if (!isMine && !isSystem) {
        if (!isOpen) {
          setUnreadCount((prev) => prev + 1);

          // Show translucent toast if chat is closed
          if (toastTimeoutRef.current) {
            clearTimeout(toastTimeoutRef.current);
          }

          setActiveToast(latestMsg);

          // Disappear after 5 seconds as specified
          toastTimeoutRef.current = setTimeout(() => {
            setActiveToast(null);
          }, 5000);
        }
      } else if (isMine) {
        // If our own message arrives while a toast was showing, clear it immediately
        if (toastTimeoutRef.current) {
          clearTimeout(toastTimeoutRef.current);
        }
        setActiveToast(null);
      }
    }

    prevMessagesLengthRef.current = messages.length;
  }, [messages, isOpen, isFullscreen, isMessageFromMe]);

  // Dismiss any activeToast if it ever matches the current user
  useEffect(() => {
    if (activeToast && isMessageFromMe(activeToast)) {
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
      }
      setActiveToast(null);
    }
  }, [activeToast, isMessageFromMe]);

  // Clean up timer on unmount or fullscreen change
  useEffect(() => {
    return () => {
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
      }
    };
  }, [isFullscreen]);

  // Auto-focus input when chat window opens
  useEffect(() => {
    if (isOpen) {
      setUnreadCount(0);
      const timer = setTimeout(() => {
        inputRef.current?.focus();
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  // Clicking the translucent toast opens the chat box to reply back
  const handleToastClick = () => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }
    setActiveToast(null);
    setIsOpen(true);
    setUnreadCount(0);
  };

  const handleDismissToast = (e) => {
    e.stopPropagation();
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }
    setActiveToast(null);
  };

  const toggleChat = (e) => {
    e.stopPropagation();
    if (isOpen) {
      setIsOpen(false);
    } else {
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
      }
      setActiveToast(null);
      setIsOpen(true);
      setUnreadCount(0);
    }
  };

  const handleSend = (e) => {
    e.preventDefault();
    const textToSend = inputText.trim();
    if (!textToSend) return;

    // Track recently sent message so it never triggers a toast if user instantly closes the chat
    recentSentRef.current.add(textToSend);
    if (recentSentRef.current.size > 50) {
      const first = recentSentRef.current.values().next().value;
      recentSentRef.current.delete(first);
    }

    if (onSendMessage) {
      onSendMessage(textToSend);
    }
    setInputText('');
  };

  const handleInsertCurrentTimecode = (e) => {
    e.stopPropagation();
    const tc = formatTimecode(currentVideoTime);
    if (tc) {
      setInputText((prev) => (prev ? `${prev} @${tc} ` : `@${tc} `));
      inputRef.current?.focus();
    }
  };

  // Render clickable @H:MM:SS, @MM:SS, and legacy @MMM:SS timecodes inside message text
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

  // Only render inside fullscreen mode
  if (!isFullscreen) return null;

  return (
    <div className="fullscreen-chat-layer">
      {/* Click-outside backdrop: clicking anywhere outside the chat window dismisses it immediately */}
      {isOpen && (
        <div
          className="fs-chat-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
            setIsOpen(false);
          }}
          aria-hidden="true"
        />
      )}

      {/* 5-Second Translucent Message Toast Preview */}
      {activeToast && !isOpen && (
        <div
          className="fullscreen-message-toast"
          onClick={handleToastClick}
          title="Click to open chat and reply"
        >
          <div className="fs-toast-header">
            <div className="fs-toast-sender">
              <div className="fs-toast-avatar">
                {activeToast.sender ? activeToast.sender.charAt(0).toUpperCase() : 'P'}
              </div>
              <span className="fs-toast-name">{activeToast.sender || 'Partner'}</span>
              <span className="fs-toast-badge">Just now</span>
            </div>
            <button
              type="button"
              className="fs-toast-close"
              onClick={handleDismissToast}
              title="Dismiss preview"
            >
              <X size={14} />
            </button>
          </div>

          <div className="fs-toast-body">
            {activeToast.rating ? (
              <div className="chat-rating-card fs-toast-rating">
                <div className="chat-rating-header">
                  <span className="chat-rating-badge">RATING</span>
                  <span className="chat-rating-movie" title={activeToast.rating.movieTitle}>
                    {activeToast.rating.movieTitle}
                  </span>
                </div>
                <div className="chat-rating-stars-line">
                  <StarRow score={activeToast.rating.score} size={13} />
                  <span className="chat-rating-score">{Number(activeToast.rating.score).toFixed(1)}/5</span>
                </div>
                {activeToast.rating.hasComment && activeToast.text && (
                  <p className="fs-toast-text">{activeToast.text}</p>
                )}
              </div>
            ) : (
              <>
                <p className="fs-toast-text">{activeToast.text}</p>
                {activeToast.timecode !== null && activeToast.timecode !== undefined && !HAS_TIMECODE_REGEX.test(activeToast.text || '') && (
                  <span className="message-timecode-tag fs-timecode-pill">
                    <Clock size={10} /> {formatTimecode(activeToast.timecode)}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="fs-toast-footer">
            <span className="fs-toast-hint">Click to reply 💬</span>
          </div>

          {/* 5-Second Progress Countdown Bar */}
          <div className="fs-toast-progress-bar" />
        </div>
      )}

      {/* Fullscreen Chat Window - Floating directly above the chat logo button */}
      {isOpen && (
        <div
          ref={chatBoxRef}
          className="fullscreen-chat-box"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="fs-chat-header">
            <div className="fs-chat-title">
              <MessageSquare size={15} color="var(--accent-red)" />
              <span>Party Chat</span>
              <span className="fs-chat-count">({messages.length})</span>
              <span className="fs-chat-kbd-hint" title="Press Shift to close">Shift</span>
            </div>
            <button
              type="button"
              className="fs-chat-close-btn"
              onClick={toggleChat}
              title="Close chat (Shift / Esc)"
              aria-label="Close chat"
            >
              <X size={18} />
            </button>
          </div>

          {/* Messages Stream */}
          <div className="fs-chat-messages">
            {messages.length === 0 ? (
              <div className="empty-chat-state fs-empty-state">
                <Sparkles size={20} color="var(--text-muted)" style={{ opacity: 0.6 }} />
                <p>No messages yet. Say hi!</p>
              </div>
            ) : (
              messages.map((msg) => {
                const isMine = isMessageFromMe(msg);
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

          {/* Quick Reaction Bar */}
          <div className="fs-chat-reactions">
            {REACTIONS.map(({ emoji, image, label }) => (
              <button
                key={emoji}
                type="button"
                className="reaction-btn"
                onClick={() => onSendReaction && onSendReaction(emoji)}
                title={`React with ${label}`}
                aria-label={label}
              >
                <img src={image} alt={label} className="reaction-btn-img" />
              </button>
            ))}
          </div>

          {/* Chat Input & Timecode */}
          <form className="fs-chat-input-bar" onSubmit={handleSend}>
            <button
              type="button"
              onClick={handleInsertCurrentTimecode}
              className="ctrl-btn fs-timecode-btn"
              title={`Insert current timecode (@${formatTimecode(currentVideoTime) || '00:00'})`}
            >
              <Clock size={13} />
            </button>
            <input
              ref={inputRef}
              type="text"
              className="fs-chat-input"
              placeholder="Reply to partner... (Shift or Esc to close)"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setIsOpen(false);
                }
              }}
              maxLength={500}
            />
            <button
              type="submit"
              className="chat-send-btn fs-send-btn"
              disabled={!inputText.trim()}
              title="Send reply"
            >
              <Send size={14} />
            </button>
          </form>
        </div>
      )}

      {/* Floating Chat Logo Button (dims to low opacity instead of disappearing so it can always be found) */}
      <button
        ref={chatBtnRef}
        type="button"
        className={`fullscreen-chat-btn ${isOpen ? 'active' : ''} ${!showChatButton && !isOpen ? 'is-dimmed' : ''}`}
        onClick={toggleChat}
        title={isOpen ? "Close Party Chat (Shift / Esc)" : "Open Party Chat (Shift)"}
        aria-label="Toggle Party Chat"
      >
        {isOpen ? <X size={22} /> : <MessageSquare size={22} />}
        {!isOpen && unreadCount > 0 && (
          <span className="fs-chat-unread-badge">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>
    </div>
  );
}
