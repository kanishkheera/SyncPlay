import { randomBytes } from "node:crypto";

const memory =
  globalThis.__syncplayRooms || (globalThis.__syncplayRooms = new Map());
const ownerRooms =
  globalThis.__syncplayOwnerRooms ||
  (globalThis.__syncplayOwnerRooms = new Map());
const roomLockTails =
  globalThis.__syncplayRoomLockTails ||
  (globalThis.__syncplayRoomLockTails = new Map());
const relatedCache =
  globalThis.__syncplayRelated || (globalThis.__syncplayRelated = new Map());
const PRESENCE_TIMEOUT_MS = 60_000;
const PRESENCE_WRITE_INTERVAL_MS = 10_000;
const OWNER_ROOM_TTL_SECONDS = 30 * 24 * 60 * 60;
const clean = (v, max) =>
  String(v ?? "")
    .replace(/[<>\u0000-\u001f]/g, "")
    .trim()
    .slice(0, max);
const id = () => randomBytes(3).toString("hex").toUpperCase();

async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL,
    token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const result = await response.json();
  if (!response.ok || result.error)
    throw new Error(result.error || "Redis request failed");
  return result.result;
}
async function acquireLocalLock(key) {
  const previous = roomLockTails.get(key) || Promise.resolve();
  let unlock;
  const current = new Promise((resolve) => {
    unlock = resolve;
  });
  const tail = previous.then(() => current);
  roomLockTails.set(key, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unlock();
    if (roomLockTails.get(key) === tail) roomLockTails.delete(key);
  };
}
async function acquireLock(key) {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN)
    return acquireLocalLock(key);
  const lockKey = `syncplay:lock:${key}`;
  const token = randomBytes(12).toString("hex");
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const acquired = await redis([
      "SET",
      lockKey,
      token,
      "NX",
      "PX",
      10000,
    ]);
    if (acquired === "OK") {
      return async () => {
        try {
          await redis([
            "EVAL",
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            lockKey,
            token,
          ]);
        } catch {
          // The lock expires automatically if Redis cannot release it.
        }
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Room is busy. Please retry in a moment.");
}
async function readRoom(roomId) {
  const result = await redis(["GET", `syncplay:room:${roomId}`]);
  return result === null
    ? memory.get(roomId) || null
    : result
      ? JSON.parse(result)
      : null;
}
async function readOwnerRoom(ownerId) {
  const result = await redis(["GET", `syncplay:owner:${ownerId}`]);
  return result === null
    ? ownerRooms.get(ownerId) || null
    : result
      ? JSON.parse(result)
      : null;
}
async function writeOwnerRoom(ownerId, mapping) {
  ownerRooms.set(ownerId, mapping);
  await redis([
    "SET",
    `syncplay:owner:${ownerId}`,
    JSON.stringify(mapping),
  ]);
}
async function writeRoom(room) {
  memory.set(room.id, room);
  const stored = await redis([
    "SET",
    `syncplay:room:${room.id}`,
    JSON.stringify(room),
    "EX",
    room.ownerId ? OWNER_ROOM_TTL_SECONDS : 86400,
  ]);
  return stored;
}
async function saveMessage(roomId, message) {
  const room = await readRoom(roomId);
  const messageTtl = room?.ownerId ? OWNER_ROOM_TTL_SECONDS : 86400;
  const stored = await redis([
    "LPUSH",
    `syncplay:messages:${roomId}`,
    JSON.stringify(message),
  ]);
  await redis(["LTRIM", `syncplay:messages:${roomId}`, 0, 99]);
  await redis(["EXPIRE", `syncplay:messages:${roomId}`, messageTtl]);
  if (stored === null) {
    const room = memory.get(roomId);
    if (room) (room.messages ||= []).unshift(message);
  }
}
async function clearRoomMessages(room) {
  delete room.messages;
  await redis(["DEL", `syncplay:messages:${room.id}`]);
}
function pruneParticipants(room) {
  const now = Date.now();
  const departed = room.participants.filter((p) => now - p.seenAt >= PRESENCE_TIMEOUT_MS);
  room.participants = room.participants.filter((p) => now - p.seenAt < PRESENCE_TIMEOUT_MS);
  room.playbackControllers = (room.playbackControllers || []).filter((id) =>
    room.participants.some((participant) => participant.id === id),
  );
  if (departed.some((p) => p.id === room.hostId)) {
    promoteHost(room);
  }
  room.participants = room.participants.map((p) => ({
    ...p,
    isHost: p.id === room.hostId,
  }));
  return departed;
}
function promoteHost(room) {
  const nextHost = [...room.participants].sort(
    (a, b) => a.seenAt - b.seenAt,
  )[0];
  room.hostId = nextHost?.id || null;
  room.participants = room.participants.map((participant) => ({
    ...participant,
    isHost: participant.id === room.hostId,
  }));
  if (room.playback) {
    const now = Date.now();
    const elapsed = room.playback.playing
      ? Math.max(0, (now - room.playback.updatedAt) / 1000)
      : 0;
    room.playback = {
      ...room.playback,
      time: Math.min(86400, room.playback.time + elapsed),
      updatedAt: now,
    };
  }
}
function removeParticipant(room, userId) {
  const departed = room.participants.filter((p) => p.id === userId);
  room.participants = room.participants.filter((p) => p.id !== userId);
  room.playbackControllers = (room.playbackControllers || []).filter((id) => id !== userId);
  if (departed.some((p) => p.id === room.hostId)) {
    promoteHost(room);
  } else {
    room.participants = room.participants.map((p) => ({
      ...p,
      isHost: p.id === room.hostId,
    }));
  }
  return departed;
}
async function announceDepartures(roomId, participants) {
  for (const participant of participants) {
    await saveMessage(roomId, {
      id: `${Date.now()}-${randomBytes(3).toString("hex")}`,
      kind: "system",
      name: "SyncPlay",
      text: participant.isHost
        ? `Host ${participant.name} left the room. The next listener can control playback.`
        : `${participant.name} left the room`,
      at: Date.now(),
    });
  }
}
async function messagesAfter(roomId, after) {
  const result = await redis(["LRANGE", `syncplay:messages:${roomId}`, 0, 99]);
  const all =
    result === null
      ? [...(memory.get(roomId)?.messages || [])].reverse()
      : (result || []).map(JSON.parse).reverse();
  const position = after
    ? all.findIndex((message) => message.id === after)
    : -1;
  const messages = position < 0 ? (after ? [] : all) : all.slice(position + 1);
  return { messages, cursor: all.at(-1)?.id || after || "" };
}
function json(res, status, data) {
  res.status(status).json(data);
}
function publicRoom(room) {
  const { ownerId, ...visibleRoom } = room;
  return visibleRoom;
}
export default async function handler(req, res) {
  const requestOrigin = req.headers.origin;
  const allowedOrigins = (process.env.CLIENT_ORIGIN || "*")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const allowedOrigin = allowedOrigins.find((origin) => {
    if (origin === "*") return true;
    try {
      return new URL(origin).origin === requestOrigin;
    } catch {
      return false;
    }
  });
  res.setHeader(
    "Access-Control-Allow-Origin",
    allowedOrigin === "*" || !allowedOrigin
      ? allowedOrigins.includes("*") || !allowedOrigins.length
        ? "*"
        : allowedOrigins[0]
      : requestOrigin,
  );
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  let releaseLock;
  try {
    const route = req.query.route || [];
    const routeSegments = Array.isArray(route)
      ? route.flatMap((segment) => String(segment).split("/"))
      : String(route).split("/");
    const parts = routeSegments.filter(Boolean).map(decodeURIComponent);
    const method = req.method;
    if (
      process.env.VERCEL &&
      parts[0] === "rooms" &&
      (!process.env.UPSTASH_REDIS_REST_URL ||
        !process.env.UPSTASH_REDIS_REST_TOKEN)
    ) {
      return json(res, 503, {
        error:
          "Live room sync requires Upstash Redis. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in the backend Vercel project's Production environment, then redeploy.",
      });
    }
    let lockKey = "";
    if (parts[0] === "rooms" && parts[1] === "create" && method === "POST") {
      const ownerId = clean(req.body?.ownerId, 64);
      if (ownerId) lockKey = `owner:${ownerId}`;
    } else if (
      parts[0] === "rooms" &&
      parts[1] === "join" &&
      method === "POST"
    ) {
      const target = String(req.body?.roomId || "").toUpperCase();
      if (/^[A-Z0-9]{6}$/.test(target)) lockKey = `room:${target}`;
    } else if (
      parts[0] === "rooms" &&
      ["state", "leave", "chat", "playback", "controllers"].includes(parts[2]) &&
      (parts[2] === "state" ? method === "GET" : method === "POST")
    ) {
      const roomId = String(parts[1] || "").toUpperCase();
      if (/^[A-Z0-9]{6}$/.test(roomId)) lockKey = `room:${roomId}`;
    }
    if (lockKey) releaseLock = await acquireLock(lockKey);
    if (parts[0] === 'youtube' && parts[1] === 'search' && method === 'GET') {
      const apiKey = process.env.YOUTUBE_API_KEY;
      if (!apiKey) return json(res, 503, { error: 'YouTube search is not configured. Add YOUTUBE_API_KEY to the server environment.' });
      const query = clean(req.query.q, 100);
      const relatedVideoId = String(req.query.relatedToVideoId || '');
      if (!query) return json(res, 400, { error: 'Enter a search query or choose a video for recommendations.' });
      if (relatedVideoId && !/^[\w-]{11}$/.test(relatedVideoId)) return json(res, 400, { error: 'Invalid video ID for recommendations.' });
      const roomId = String(req.query.roomId || '').toUpperCase();
      const userId = String(req.query.userId || '');
      if (!/^[A-Z0-9]{6}$/.test(roomId) || !userId)
        return json(res, 400, { error: 'Join a room before searching for videos.' });
      const searchRoom = await readRoom(roomId);
      if (!searchRoom || !searchRoom.participants.some((participant) => participant.id === userId))
        return json(res, 403, { error: 'Join the room before searching for videos.' });
      const activeControllerId = searchRoom.playbackControllers?.[0] || "";
      const canSearch = activeControllerId
        ? userId === activeControllerId
        : userId === searchRoom.hostId;
      if (!canSearch)
        return json(res, 403, { error: 'The host has not granted you playback access.' });
      const pageToken = String(req.query.pageToken || '').slice(0, 300);
      const cacheKey = relatedVideoId
        ? `syncplay:related:${relatedVideoId}:${pageToken || 'first'}`
        : `syncplay:search:${encodeURIComponent(query.toLocaleLowerCase())}:${pageToken || 'first'}`;
      if (cacheKey) {
        const localHit = relatedCache.get(cacheKey);
        if (localHit && localHit.expiresAt > Date.now()) return json(res, 200, localHit.result);
        if (localHit) relatedCache.delete(cacheKey);
        const cached = await redis(['GET', cacheKey]);
        if (cached) {
          const result = JSON.parse(cached);
          relatedCache.set(cacheKey, { result, expiresAt: Date.now() + 3600000 });
          return json(res, 200, result);
        }
      }
      const params = new URLSearchParams({ part: 'snippet', type: 'video', maxResults: '12', key: apiKey });
      if (pageToken) params.set('pageToken', pageToken);
      params.set('q', query);
      params.set('videoEmbeddable', 'true');
      params.set('safeSearch', 'moderate');
      const response = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`);
      const payload = await response.json();
      if (!response.ok) {
        if (response.status === 403) {
          const googleError = payload.error || {};
          const reason = googleError.errors?.[0]?.reason || googleError.status || 'forbidden';
          let nextStep = 'Check that this key belongs to the project where YouTube Data API v3 is enabled and that its API restrictions allow YouTube Data API v3.';
          if (/quota|dailyLimit/i.test(reason)) nextStep = 'The YouTube Data API quota for this project has been exceeded. Check Quotas in Google Cloud Console.';
          else if (/accessNotConfigured|serviceDisabled/i.test(reason)) nextStep = 'Enable YouTube Data API v3 in the Google Cloud project that owns this key.';
          else if (/keyInvalid|ipRefererBlocked|refererBlocked/i.test(reason)) nextStep = 'Check that this is the correct API key. Server-side requests cannot use HTTP referrer restrictions.';
          return json(res, 502, {
            error: `YouTube API ${reason}: ${googleError.message || 'permission denied'}. ${nextStep}`,
            code: reason,
          });
        }
        return json(res, 502, { error: payload.error?.message || 'YouTube search failed.' });
      }
      const videos = (payload.items || []).filter(item => item.id?.videoId).map(item => ({
        videoId: item.id.videoId,
        title: item.snippet?.title || 'YouTube video',
        channel: item.snippet?.channelTitle || 'YouTube creator',
        thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
      }));
      const result = { videos, nextPageToken: payload.nextPageToken || null };
      relatedCache.set(cacheKey, { result, expiresAt: Date.now() + 86400000 });
      await redis(['SET', cacheKey, JSON.stringify(result), 'EX', 86400]);
      return json(res, 200, result);
    }
    if (parts[0] !== "rooms") return json(res, 404, { error: "Not found." });
    if (parts[1] === "create" && method === "POST") {
      const hostName = clean(req.body?.name, 24);
      const ownerId = clean(req.body?.ownerId, 64);
      if (!hostName)
        return json(res, 400, {
          error: "A name is required to create a room.",
        });
      if (ownerId && ownerId.length < 16)
        return json(res, 400, { error: "Invalid room owner identity." });
      if (ownerId) {
        const mapping = await readOwnerRoom(ownerId);
        if (mapping?.roomId && mapping?.userId) {
          const existingRoom = await readRoom(mapping.roomId);
          if (existingRoom?.ownerId === ownerId) {
            await clearRoomMessages(existingRoom);
            existingRoom.playbackControllers = [];
            const now = Date.now();
            let owner = existingRoom.participants.find(
              (participant) => participant.id === mapping.userId,
            );
            if (!owner) {
              owner = {
                id: mapping.userId,
                name: hostName,
                isHost: true,
                seenAt: now,
              };
              existingRoom.participants.push(owner);
            }
            owner.name = hostName;
            owner.seenAt = now;
            existingRoom.hostId = owner.id;
            existingRoom.participants = existingRoom.participants.map(
              (participant) => ({
                ...participant,
                isHost: participant.id === existingRoom.hostId,
              }),
            );
            await writeRoom(existingRoom);
            return json(res, 200, {
              room: publicRoom(existingRoom),
              userId: mapping.userId,
            });
          }
        }
      }
      let roomId = id();
      while (await readRoom(roomId)) roomId = id();
      const userId = randomBytes(12).toString("hex"),
        participant = {
          id: userId,
          name: hostName,
          isHost: true,
          seenAt: Date.now(),
        };
      const room = {
        id: roomId,
        ownerId: ownerId || null,
        hostId: userId,
        participants: [participant],
        playbackControllers: [],
        playback: null,
      };
      await writeRoom(room);
      if (ownerId) await writeOwnerRoom(ownerId, { roomId, userId });
      return json(res, 201, { room: publicRoom(room), userId });
    }
    const roomId = String(parts[1] || "").toUpperCase();
    if (parts[1] === "join" && method === "POST") {
      const guestName = clean(req.body?.name, 24);
      if (!guestName)
        return json(res, 400, { error: "A name is required to join a room." });
      const target = String(req.body?.roomId || "").toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(target))
        return json(res, 400, {
          error: "Enter a valid six character room code.",
        });
      const room = await readRoom(target);
      if (!room)
        return json(res, 404, {
          error: "Room not found. Ask the host to create a room first.",
        });
      const returningId = clean(req.body?.userId, 64);
      const departed = pruneParticipants(room);
      const returningUser = returningId
        ? room.participants.find((p) => p.id === returningId)
        : null;
      if (returningUser) {
        returningUser.name = guestName;
        returningUser.seenAt = Date.now();
        await writeRoom(room);
        await announceDepartures(room.id, departed);
        return json(res, 200, {
          room: publicRoom(room),
          userId: returningUser.id,
        });
      }
      const userId = randomBytes(12).toString("hex");
      room.participants.push({
        id: userId,
        name: guestName,
        isHost: false,
        seenAt: Date.now(),
      });
      await writeRoom(room);
      await announceDepartures(room.id, departed);
      return json(res, 200, { room: publicRoom(room), userId });
    }
    if (!/^[A-Z0-9]{6}$/.test(roomId))
      return json(res, 400, { error: "Invalid room code." });
    if (parts[2] === "messages" && method === "GET") {
      const room = await readRoom(roomId);
      if (!room) return json(res, 404, { error: "Room not found." });
      const { messages, cursor } = await messagesAfter(
        roomId,
        String(req.query.after || ""),
      );
      return json(res, 200, { messages, cursor });
    }
    const room = await readRoom(roomId);
    if (!room) return json(res, 404, { error: "Room not found." });
    if (parts[2] === "leave" && method === "POST") {
      const userId = String(req.query.userId || req.body?.userId || "");
      if (!room.participants.some((participant) => participant.id === userId))
        return json(res, 403, { error: "You are not a member of this room." });
      if (userId === room.hostId && room.playback) {
        room.playback = {
          ...room.playback,
          videoId: null,
          title: "Nothing playing yet",
          time: 0,
          playing: false,
          updatedBy: userId,
          updatedAt: Date.now(),
        };
      }
      const departed = removeParticipant(room, userId);
      if (!departed.length)
        return json(res, 403, { error: "You are not a member of this room." });
      if (!room.participants.length) {
        if (room.ownerId) {
          if (room.playback)
            room.playback = {
              ...room.playback,
              playing: false,
              updatedAt: Date.now(),
            };
          await writeRoom(room);
        } else {
          memory.delete(roomId);
          await redis(["DEL", `syncplay:room:${roomId}`]);
          await redis(["DEL", `syncplay:messages:${roomId}`]);
        }
        return json(res, 200, { ok: true, leftAt: Date.now() });
      }
      await writeRoom(room);
      await announceDepartures(roomId, departed);
      return json(res, 200, {
        ok: true,
        leftAt: Date.now(),
        room: publicRoom(room),
      });
    }
    if (parts[2] === "state" && method === "GET") {
      const userId = String(req.query.userId || "");
      const p = room.participants.find((x) => x.id === userId);
      const originalRoster = room.participants
        .map((participant) => participant.id)
        .join(",");
      let presenceChanged = false;
      if (p && Date.now() - p.seenAt >= PRESENCE_WRITE_INTERVAL_MS) {
        p.seenAt = Date.now();
        presenceChanged = true;
      }
      const departed = pruneParticipants(room);
      const rosterChanged =
        originalRoster !==
        room.participants.map((participant) => participant.id).join(",");
      if (presenceChanged || departed.length || rosterChanged) {
        await writeRoom(room);
        await announceDepartures(roomId, departed);
      }
      return json(res, 200, { room: publicRoom(room) });
    }
    if (parts[2] === "chat" && method === "POST") {
      const user = room.participants.find((p) => p.id === req.body?.userId);
      if (!user)
        return json(res, 403, { error: "Join this room before chatting." });
      const text = clean(req.body?.text, 240);
      if (!text) return json(res, 400, { error: "Message is empty." });
      const message = {
        id: `${Date.now()}-${randomBytes(3).toString("hex")}`,
        userId: user.id,
        name: user.name,
        text,
        at: Date.now(),
      };
      await saveMessage(roomId, message);
      return json(res, 200, { ok: true, message });
    }
    if (parts[2] === "controllers" && method === "POST") {
      if (req.body?.userId !== room.hostId)
        return json(res, 403, { error: "Only the host can grant playback access." });
      const targetUserId = String(req.body?.targetUserId || "");
      if (!room.participants.some((participant) => participant.id === targetUserId))
        return json(res, 404, { error: "That member is no longer in the room." });
      if (targetUserId === room.hostId)
        return json(res, 400, { error: "The host already has playback access." });
      const controllers = room.playbackControllers || [];
      room.playbackControllers = req.body?.allowed
        ? [targetUserId]
        : controllers.filter((id) => id !== targetUserId);
      await writeRoom(room);
      return json(res, 200, { ok: true, playbackControllers: room.playbackControllers });
    }
    if (parts[2] === "playback" && method === "POST") {
      const userId = String(req.body?.userId || "");
      const activeControllerId = room.playbackControllers?.[0] || "";
      const stoppingVideo = !req.body?.videoId && userId === room.hostId;
      const canControl = stoppingVideo || (activeControllerId
        ? userId === activeControllerId &&
          room.participants.some((participant) => participant.id === userId)
        : userId === room.hostId);
      if (!canControl)
        return json(res, 403, { error: "The host has not granted you playback access." });
      const videoId = req.body?.videoId || null;
      if (videoId && !/^[\w-]{11}$/.test(videoId))
        return json(res, 400, { error: "Invalid YouTube video ID." });
      room.playback = {
        videoId,
        title: clean(req.body?.title, 120) || "YouTube video",
        time: Math.max(0, Math.min(86400, Number(req.body?.time) || 0)),
        playing: Boolean(req.body?.playing),
        updatedBy: userId,
        updatedAt: Date.now(),
      };
      await writeRoom(room);
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "Not found." });
  } catch (error) {
    return json(res, 500, { error: error.message || "Server error." });
  } finally {
    if (releaseLock) await releaseLock();
  }
}
