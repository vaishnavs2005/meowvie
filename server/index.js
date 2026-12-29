import express from 'express';
import http from 'http';
import https from 'https';
import { Server } from 'socket.io';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import selfsigned from 'selfsigned';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);

// Self-signed certificate for local HTTPS (enables microphone / getUserMedia across LAN devices).
// On cloud hosts like Render, HTTPS is handled automatically by the cloud proxy on process.env.PORT.
let httpsServer = null;
if (!process.env.RENDER) {
  try {
    const pems = await selfsigned.generate(
      [
        { name: 'commonName', value: 'meowvie.local' },
        { name: 'organizationName', value: 'Meowvie' },
      ],
      { days: 365 }
    );
    httpsServer = https.createServer({ key: pems.private, cert: pems.cert }, app);
    console.log('🔒 Generated in-memory SSL certificate for secure LAN voice chat');
  } catch (sslErr) {
    console.warn('⚠️ Could not generate self-signed certificate for HTTPS:', sslErr.message);
  }
}

const PORT = process.env.PORT || 3001;
const HTTPS_PORT = process.env.HTTPS_PORT || (Number(PORT) + 1);

app.use(cors({ origin: '*' }));
app.use(express.json());

// Socket.io configuration supporting both HTTP and HTTPS
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
  pingInterval: 10000,
  pingTimeout: 5000,
  maxHttpBufferSize: 1e6, // 1MB buffer for audio chunks
});

if (httpsServer) {
  io.attach(httpsServer);
}

// Rooms State
// Map<roomId, { users: Map<socketId, { username, isHost, fileInfo, joinedAt }>, playback: { playing, time, updatedAt, lastActionBy }, mode: 'co-op' | 'host-only', messages: [] }>
const rooms = new Map();
// Active multi-peer resync requests: Map<`${requesterId}:${requestId}`, { requesterId, roomId, expectedPeers, responses, timer, resolved, requestId }>
const pendingResyncs = new Map();

function selectBestResyncState(responses, fallbackPlayback = null) {
  const withVideo = responses.filter((r) => !r.noVideo && isFinite(r.time));
  if (withVideo.length > 0) {
    const hostState = withVideo.find((r) => r.isHost);
    if (hostState) return hostState;
    const playingState = withVideo.find((r) => r.playing);
    if (playingState) return playingState;
    return withVideo[0];
  }
  if (fallbackPlayback && fallbackPlayback.lastActionBy) {
    const elapsedSec = fallbackPlayback.playing && fallbackPlayback.updatedAt
      ? Math.max(0, (Date.now() - fallbackPlayback.updatedAt) / 1000)
      : 0;
    return {
      time: Math.max(0, (Number(fallbackPlayback.time) || 0) + elapsedSec),
      playing: Boolean(fallbackPlayback.playing),
      noVideo: false,
      fromServerCache: true,
    };
  }
  return { noVideo: true };
}

function finalizeResyncRequest(key) {
  const entry = pendingResyncs.get(key);
  if (!entry || entry.resolved) return;
  entry.resolved = true;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  pendingResyncs.delete(key);

  const room = rooms.get(entry.roomId);
  const chosen = selectBestResyncState(entry.responses, room?.playback || null);

  if (room && !chosen.noVideo) {
    room.playback = {
      playing: Boolean(chosen.playing),
      time: Math.max(0, Number(chosen.time) || 0),
      updatedAt: Date.now(),
      lastActionBy: chosen.fromName || room.playback.lastActionBy || 'Partner',
    };
  }

  io.to(entry.requesterId).emit('resync_apply_state', {
    requestId: entry.requestId,
    time: Number(chosen.time) || 0,
    playing: Boolean(chosen.playing),
    noVideo: Boolean(chosen.noVideo),
    fromId: chosen.fromId || null,
    fromName: chosen.fromName || null,
    fromServerCache: Boolean(chosen.fromServerCache),
    timestamp: Date.now(),
  });
}

function getOrCreateRoom(roomId) {
  const cleanId = roomId.trim().toLowerCase();
  if (!rooms.has(cleanId)) {
    rooms.set(cleanId, {
      id: cleanId,
      users: new Map(),
      playback: {
        playing: false,
        time: 0,
        updatedAt: Date.now(),
        lastActionBy: null,
      },
      mode: 'co-op',
      hostUsername: null,
      movieName: null,
      cleanupTimer: null,
      messages: [],
    });
  }
  return rooms.get(cleanId);
}

function getSanitizedUsers(room) {
  const list = [];
  for (const [id, user] of room.users.entries()) {
    list.push({
      id,
      username: user.username,
      avatar: user.avatar,
      avatarNumber: user.avatarNumber,
      isHost: user.isHost,
      fileInfo: user.fileInfo,
      joinedAt: user.joinedAt,
    });
  }
  return list;
}

io.on('connection', (socket) => {
  let currentRoomId = null;

  socket.on('join_room', ({ roomId, username, mode, movieName }, callback) => {
    if (!roomId) {
      if (callback) callback({ error: 'Room ID is required' });
      return;
    }

    const cleanRoomId = roomId.trim().toLowerCase();
    const cleanUsername = (username || `User_${socket.id.substring(0, 4)}`).trim();

    const room = getOrCreateRoom(cleanRoomId);

    // Cancel pending empty-room cleanup timer if someone rejoins
    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }

    // Enforce max 5 participants per room
    if (!room.users.has(socket.id) && room.users.size >= 5) {
      if (callback) {
        callback({ error: 'Room is full (maximum 5 participants allowed)' });
      } else {
        socket.emit('room_error', { message: 'Room is full (maximum 5 participants allowed)' });
      }
      return;
    }

    // Leave any previous room
    if (currentRoomId && currentRoomId !== cleanRoomId) {
      socket.leave(currentRoomId);
      const prevRoom = rooms.get(currentRoomId);
      if (prevRoom) {
        prevRoom.users.delete(socket.id);
        io.to(currentRoomId).emit('presence_update', {
          users: getSanitizedUsers(prevRoom),
          count: prevRoom.users.size,
        });
      }
    }

    currentRoomId = cleanRoomId;
    socket.join(cleanRoomId);

    const normalizedUsername = cleanUsername.toLowerCase();
    const isInitialCreator = !room.hostUsername;
    const isOriginalHost = room.hostUsername === normalizedUsername;

    if (isInitialCreator) {
      room.hostUsername = normalizedUsername;
      if (mode === 'host-only' || mode === 'co-op') {
        room.mode = mode;
      }
      if (typeof movieName === 'string') {
        const cleanMovieName = movieName.trim().substring(0, 120);
        room.movieName = cleanMovieName || null;
      }
    }

    // Randomly assign one of the 5 avatars, preferring unused in room
    const usedAvatars = new Set();
    for (const u of room.users.values()) {
      if (u.id !== socket.id && u.avatarNumber) {
        usedAvatars.add(u.avatarNumber);
      }
    }
    const availableNumbers = [1, 2, 3, 4, 5].filter(n => !usedAvatars.has(n));
    const chosenNumber = availableNumbers.length > 0
      ? availableNumbers[Math.floor(Math.random() * availableNumbers.length)]
      : (Math.floor(Math.random() * 5) + 1);

    const avatarUrl = `/emojis/avatars/${chosenNumber}.png`;

    const userObj = {
      id: socket.id,
      username: cleanUsername,
      avatar: avatarUrl,
      avatarNumber: chosenNumber,
      isHost: isInitialCreator || isOriginalHost,
      fileInfo: null,
      joinedAt: Date.now(),
    };

    // If the remembered original host returns, reclaim host role from any temporary host
    if (isOriginalHost) {
      for (const u of room.users.values()) {
        if (u.id !== socket.id) u.isHost = false;
      }
    }

    room.users.set(socket.id, userObj);

    // If no active host is currently in the room, temporarily designate this user
    let hasHost = false;
    for (const u of room.users.values()) {
      if (u.isHost) {
        hasHost = true;
        break;
      }
    }
    if (!hasHost) {
      userObj.isHost = true;
    }

    const payload = {
      roomId: cleanRoomId,
      currentUser: userObj,
      users: getSanitizedUsers(room),
      playback: room.playback,
      mode: room.mode,
      movieName: room.movieName || null,
      hostUsername: room.hostUsername || null,
      messages: room.messages,
    };

    if (callback) {
      callback({ success: true, ...payload });
    } else {
      socket.emit('room_joined', payload);
    }

    // Broadcast user joined to other room members
    socket.to(cleanRoomId).emit('user_joined', {
      user: userObj,
      users: getSanitizedUsers(room),
      count: room.users.size,
    });

    // Notify room presence
    io.to(cleanRoomId).emit('presence_update', {
      users: getSanitizedUsers(room),
      count: room.users.size,
    });
  });

  // Video Action (play, pause, seek)
  socket.on('video_action', (actionData) => {
    const { roomId, type, time } = actionData;
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);

    // Host-only mode check
    if (room.mode === 'host-only' && user && !user.isHost) {
      socket.emit('action_rejected', { reason: 'Only the host can control playback in Host Mode' });
      return;
    }

    const playing = type === 'play';
    room.playback = {
      playing,
      time: Math.max(0, Number(time) || 0),
      updatedAt: Date.now(),
      lastActionBy: user ? user.username : 'Partner',
    };

    // Broadcast to partner (all except sender)
    socket.to(cleanRoomId).emit('video_action', {
      type,
      time: room.playback.time,
      timestamp: Date.now(),
      senderId: socket.id,
      senderName: user ? user.username : 'Partner',
    });
  });

  // Periodic heartbeat for drift correction (includes host authority flag)
  socket.on('video_heartbeat', ({ roomId, time, playing, hasVideo }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);
    const loaded = hasVideo !== false;

    // Prefer host heartbeat (or active playing peer) for server playback snapshot
    if (loaded && (user?.isHost || (playing && !room.playback.playing))) {
      room.playback.playing = Boolean(playing);
      room.playback.time = Math.max(0, Number(time) || 0);
      room.playback.updatedAt = Date.now();
      if (user?.username) room.playback.lastActionBy = user.username;
    }

    socket.to(cleanRoomId).emit('partner_heartbeat', {
      senderId: socket.id,
      senderName: user ? user.username : 'Partner',
      isHost: Boolean(user?.isHost),
      hasVideo: loaded,
      time: Math.max(0, Number(time) || 0),
      playing: Boolean(playing),
      timestamp: Date.now(),
    });
  });

  // Lightweight RTT ping for latency-compensated sync (zero cross-device wall-clock skew)
  socket.on('sync_ping', ({ clientSentAt } = {}) => {
    socket.emit('sync_pong', { clientSentAt, serverTime: Date.now() });
  });

  // Exchange local video metadata (file name, duration, size)
  socket.on('file_metadata', ({ roomId, fileName, duration, fileSize }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);
    if (!user) return;

    user.fileInfo = {
      fileName: fileName || 'Unknown',
      duration: Number(duration) || 0,
      fileSize: Number(fileSize) || 0,
      updatedAt: Date.now(),
    };

    // Broadcast to room
    io.to(cleanRoomId).emit('presence_update', {
      users: getSanitizedUsers(room),
      count: room.users.size,
    });

    socket.to(cleanRoomId).emit('partner_file_info', {
      senderId: socket.id,
      senderName: user.username,
      fileInfo: user.fileInfo,
    });
  });

  // Manual Resync (single deterministic best-state resolution across 2-5 participants)
  socket.on('resync_request', ({ roomId, requestId } = {}) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);
    const reqId = requestId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const expectedPeers = Math.max(0, room.users.size - 1);

    if (expectedPeers === 0) {
      socket.emit('resync_apply_state', { requestId: reqId, solo: true, timestamp: Date.now() });
      return;
    }

    const key = `${socket.id}:${reqId}`;
    const timer = setTimeout(() => finalizeResyncRequest(key), 380);
    pendingResyncs.set(key, {
      requesterId: socket.id,
      roomId: cleanRoomId,
      requestId: reqId,
      expectedPeers,
      responses: [],
      timer,
      resolved: false,
    });

    // Ask other users for their active state
    socket.to(cleanRoomId).emit('resync_requested_by_peer', {
      requesterId: socket.id,
      requesterName: user ? user.username : 'Partner',
      requestId: reqId,
    });
  });

  socket.on('resync_broadcast_state', ({ roomId, targetUserId, requestId, time, playing, noVideo }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const sender = room.users.get(socket.id);
    const responseObj = {
      time: Math.max(0, Number(time) || 0),
      playing: Boolean(playing),
      noVideo: Boolean(noVideo),
      isHost: Boolean(sender?.isHost),
      fromId: socket.id,
      fromName: sender ? sender.username : 'Partner',
      timestamp: Date.now(),
    };

    if (targetUserId && requestId) {
      const key = `${targetUserId}:${requestId}`;
      const entry = pendingResyncs.get(key);
      if (!entry || entry.resolved) return;
      entry.responses.push(responseObj);
      // Resolve immediately if Host responded with a loaded video, or once all peers replied
      if ((responseObj.isHost && !responseObj.noVideo) || entry.responses.length >= entry.expectedPeers) {
        finalizeResyncRequest(key);
      }
      return;
    }

    if (targetUserId) {
      io.to(targetUserId).emit('resync_apply_state', responseObj);
    } else {
      socket.to(cleanRoomId).emit('resync_apply_state', responseObj);
    }
  });

  // Chat message
  socket.on('chat_message', ({ roomId, text, timecode, rating }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    let normalizedRating = null;
    if (rating && typeof rating === 'object') {
      const rawScore = Number(rating.score);
      if (Number.isFinite(rawScore) && rawScore >= 0.5 && rawScore <= 5) {
        const snappedScore = Math.max(0.5, Math.min(5, Math.round(rawScore * 2) / 2));
        const rawTitle = typeof rating.movieTitle === 'string' ? rating.movieTitle.trim() : '';
        normalizedRating = {
          score: snappedScore,
          movieTitle: (rawTitle || 'Movie').substring(0, 120),
          hasComment: typeof text === 'string' && text.trim().length > 0,
        };
      }
    }

    const trimmedText = typeof text === 'string' ? text.trim().substring(0, 1000) : '';
    if (!trimmedText && !normalizedRating) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);

    const messageText = trimmedText || (
      normalizedRating
        ? `Rated "${normalizedRating.movieTitle}" ${normalizedRating.score.toFixed(1)}/5`
        : ''
    );

    const message = {
      id: `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      sender: user ? user.username : 'Anonymous',
      senderId: socket.id,
      senderAvatar: user ? user.avatar : null,
      isHost: user ? user.isHost : false,
      text: messageText,
      timecode: Number(timecode) >= 0 ? Number(timecode) : null,
      rating: normalizedRating,
      timestamp: Date.now(),
    };

    room.messages.push(message);
    if (room.messages.length > 100) {
      room.messages.shift();
    }

    io.to(cleanRoomId).emit('chat_message', message);
  });

  // WebRTC Signaling for Voice Chat
  socket.on('webrtc_offer', ({ targetId, offer }) => {
    io.to(targetId).emit('webrtc_offer', {
      senderId: socket.id,
      offer,
    });
  });

  socket.on('webrtc_answer', ({ targetId, answer }) => {
    io.to(targetId).emit('webrtc_answer', {
      senderId: socket.id,
      answer,
    });
  });

  socket.on('webrtc_ice_candidate', ({ targetId, candidate }) => {
    io.to(targetId).emit('webrtc_ice_candidate', {
      senderId: socket.id,
      candidate,
    });
  });

  // Voice Chat UI Indicators
  socket.on('voice_start', ({ roomId }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId) return;
    socket.to(cleanRoomId).emit('voice_start', {
      senderId: socket.id,
    });
  });

  socket.on('voice_end', ({ roomId }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId) return;
    socket.to(cleanRoomId).emit('voice_end', {
      senderId: socket.id,
    });
  });

  // Bulletproof Socket.IO Voice Audio Relay (ensures audio transmission across LAN / Wi-Fi routers / strict NAT)
  socket.on('voice_audio_chunk', ({ roomId, chunk, sampleRate }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !chunk) return;
    socket.to(cleanRoomId).emit('voice_audio_chunk', {
      senderId: socket.id,
      chunk,
      sampleRate: sampleRate || 48000,
    });
  });

  // Receiver tells sender when inbound WebRTC RTP is blocked (e.g. one-way/symmetric NAT)
  socket.on('voice_relay_needed', ({ targetId, needed }) => {
    if (!targetId) return;
    io.to(targetId).emit('voice_relay_needed', {
      senderId: socket.id,
      needed: Boolean(needed),
    });
  });

  // Isolated Partner Video Stream Signaling (used strictly when a viewer's browser lacks a local video codec like HEVC)
  socket.on('video_stream_request', ({ roomId }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;
    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);
    socket.to(cleanRoomId).emit('video_stream_requested', {
      requesterId: socket.id,
      requesterName: user ? user.username : 'Partner',
    });
  });

  socket.on('video_stream_unavailable', ({ targetId, reason }) => {
    if (!targetId) return;
    io.to(targetId).emit('video_stream_unavailable', {
      senderId: socket.id,
      reason: reason || 'Partner does not have a playable video loaded right now.',
    });
  });

  socket.on('video_stream_offer', ({ targetId, offer }) => {
    if (!targetId || !offer) return;
    io.to(targetId).emit('video_stream_offer', {
      senderId: socket.id,
      offer,
    });
  });

  socket.on('video_stream_answer', ({ targetId, answer }) => {
    if (!targetId || !answer) return;
    io.to(targetId).emit('video_stream_answer', {
      senderId: socket.id,
      answer,
    });
  });

  socket.on('video_stream_ice', ({ targetId, candidate }) => {
    if (!targetId || !candidate) return;
    io.to(targetId).emit('video_stream_ice', {
      senderId: socket.id,
      candidate,
    });
  });

  socket.on('video_stream_stop', ({ roomId, targetId }) => {
    if (targetId) {
      io.to(targetId).emit('video_stream_stopped', { senderId: socket.id });
      return;
    }
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId) return;
    socket.to(cleanRoomId).emit('video_stream_stopped', { senderId: socket.id });
  });

  // Emoji Reactions
  socket.on('reaction', ({ roomId, emoji }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);

    io.to(cleanRoomId).emit('reaction', {
      id: `${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      emoji: emoji || '❤️',
      sender: user ? user.username : 'Someone',
      senderId: socket.id,
      timestamp: Date.now(),
    });
  });

  // Host updates or clears the room movie title at any time
  socket.on('set_movie_name', ({ roomId, movieName }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);
    if (!user || !user.isHost) return;

    const cleanMovieName = typeof movieName === 'string' ? movieName.trim().substring(0, 120) : '';
    room.movieName = cleanMovieName || null;
    io.to(cleanRoomId).emit('movie_name_updated', {
      movieName: room.movieName,
      changedBy: user.username,
    });
  });

  // Toggle Control Mode (co-op vs host-only)
  socket.on('set_control_mode', ({ roomId, mode }) => {
    const cleanRoomId = (roomId || currentRoomId)?.trim().toLowerCase();
    if (!cleanRoomId || !rooms.has(cleanRoomId)) return;

    const room = rooms.get(cleanRoomId);
    const user = room.users.get(socket.id);

    if (user && user.isHost && (mode === 'co-op' || mode === 'host-only')) {
      room.mode = mode;
      io.to(cleanRoomId).emit('control_mode_changed', {
        mode,
        changedBy: user.username,
      });
    }
  });

  // Disconnect
  socket.on('disconnect', () => {
    for (const [key, entry] of pendingResyncs.entries()) {
      if (entry.requesterId === socket.id) {
        if (entry.timer) clearTimeout(entry.timer);
        pendingResyncs.delete(key);
      }
    }
    if (currentRoomId && rooms.has(currentRoomId)) {
      const room = rooms.get(currentRoomId);
      const departingUser = room.users.get(socket.id);
      room.users.delete(socket.id);

      if (room.users.size === 0) {
        // Keep room alive (including remembered host & movie title) for 30 minutes
        if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
        room.cleanupTimer = setTimeout(() => {
          const r = rooms.get(currentRoomId);
          if (r && r.users.size === 0) {
            rooms.delete(currentRoomId);
          }
        }, 30 * 60 * 1000);
      } else {
        // If departing user was host, assign next user as host
        if (departingUser && departingUser.isHost) {
          const nextUser = room.users.values().next().value;
          if (nextUser) {
            nextUser.isHost = true;
          }
        }

        io.to(currentRoomId).emit('user_left', {
          userId: socket.id,
          username: departingUser ? departingUser.username : 'Partner',
          users: getSanitizedUsers(room),
          count: room.users.size,
        });

        io.to(currentRoomId).emit('presence_update', {
          users: getSanitizedUsers(room),
          count: room.users.size,
        });
      }
    }
  });
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    roomsCount: rooms.size,
    timestamp: Date.now(),
  });
});

// ICE Servers endpoint for WebRTC NAT traversal (STUN + TURN)
app.get('/api/ice-servers', async (req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ];

  // If custom TURN URL is provided in environment variables (e.g. on Render)
  if (process.env.TURN_URL) {
    const urls = process.env.TURN_URL.split(',').map(u => u.trim());
    iceServers.push({
      urls,
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || process.env.TURN_PASSWORD || '',
    });
  }

  // Metered.ca Turn API integration if API key is provided
  if (process.env.METERED_API_KEY) {
    try {
      const appName = process.env.METERED_APP_NAME || 'meowvie';
      const response = await fetch(`https://${appName}.metered.ca/api/v1/turn/credentials?apiKey=${process.env.METERED_API_KEY}`);
      if (response.ok) {
        const meteredServers = await response.json();
        if (Array.isArray(meteredServers)) {
          return res.json({ iceServers: [...iceServers, ...meteredServers] });
        }
      }
    } catch (err) {
      console.warn('Metered TURN fetch error:', err.message);
    }
  }

  // Free public relay fallback removed because openrelay.metered.ca returns 701.
  // Configure TURN_URL/TURN_USERNAME/TURN_CREDENTIAL or METERED_API_KEY in env for TURN;
  // otherwise SyncEngine's RTP-verified Socket.IO relay automatically carries blocked audio.
  res.json({ iceServers });
});

// Serve frontend build in production
// Always disable caching on index.html so clients never stay stuck on stale JS bundles after deploys;
// hashed files under /assets/ can be cached indefinitely.
const distPath = path.resolve(__dirname, '../dist');
app.use(express.static(distPath, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (filePath.includes(`${path.sep}ffmpeg${path.sep}`) || filePath.includes(`${path.sep}hevcjs${path.sep}`)) {
      // Cache WASM binaries locally so worker recycling reloads instantly from disk cache (0 network transfer)
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  },
}));

app.get('*', (req, res) => {
  const indexPath = path.join(distPath, 'index.html');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(indexPath, (err) => {
    if (err) {
      res.status(200).send('Meowvie Server Running. Build client to see UI.');
    }
  });
});

server.listen(PORT, () => {
  console.log(`🍿 Meowvie server listening on port ${PORT}`);
});

if (httpsServer && !process.env.RENDER) {
  httpsServer.on('error', (err) => {
    console.warn('⚠️ Local HTTPS server error:', err.message);
  });
  httpsServer.listen(HTTPS_PORT, () => {
    console.log(`🔒 Meowvie HTTPS server (Microphone / Secure Context enabled) listening on port ${HTTPS_PORT}`);
  });
}
