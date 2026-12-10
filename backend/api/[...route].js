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
const youtubeSearchThrottle =
  globalThis.__syncplayYoutubeSearchThrottle ||
  (globalThis.__syncplayYoutubeSearchThrottle = new Map());
const YOUTUBE_SEARCH_THROTTLE_MS = 2_000;
const PRESENCE_WRITE_INTERVAL_MS = 10_000;
const CONTROLLER_PRESENCE_TIMEOUT_MS = 60_000;
const PRESENCE_GRACE_MS = Math.max(
  15_000,
  Number(process.env.SYNCPLAY_PRESENCE_GRACE_MS) || 90_000,
);
const PRESENCE_OFFLINE_MS = Math.min(
  PRESENCE_GRACE_MS,
  Math.max(15_000, Number(process.env.SYNCPLAY_PRESENCE_OFFLINE_MS) || 30_000),
);
const OWNER_ROOM_TTL_SECONDS = 30 * 24 * 60 * 60;
const ENDED_ROOM_TTL_SECONDS = 24 * 60 * 60;
const PLAYBACK_RATES = new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
const clean = (v, max) =>
  String(v ?? "")
    .replace(/[<>\u0000-\u001f]/g, "")
    .trim()
    .slice(0, max);
const id = () => randomBytes(3).toString("hex").toUpperCase();
const newSessionToken = () => randomBytes(32).toString("hex");
function hasMemberSession(room, userId, token, includeEnded = false) {
  if (!userId || typeof token !== "string" || token.length < 32) return false;
  const participant = room.participants?.find((item) => item.id === userId);
  if (participant?.sessionToken === token) return true;
  return (
    includeEnded &&
    room.status === "ended" &&
    room.endedMembers?.[userId] === token
  );
}
const sessionFrom = (req) =>
  req.body?.sessionToken ||
  req.query?.sessionToken ||
  req.headers?.["x-syncplay-session"] ||
  "";

function normalizePlaybackControl(room) {
  const previousControllerId =
    room.activePlaybackControllerId ||
    room.playbackControllers?.[0] ||
    room.hostId;
  const version = Number(room.playbackControlVersion);
  room.playbackControlVersion =
    Number.isSafeInteger(version) && version >= 0 ? version : 0;
  const controllerExists = room.participants?.some(
    (participant) => participant.id === previousControllerId,
  );
  room.activePlaybackControllerId = controllerExists
    ? previousControllerId
    : room.hostId;
  if (!controllerExists && previousControllerId !== room.hostId)
    room.playbackControlVersion += 1;
  room.playbackControllers =
    room.activePlaybackControllerId === room.hostId
      ? []
      : [room.activePlaybackControllerId];
  return room.activePlaybackControllerId;
}

function returnPlaybackControlToHost(room) {
  normalizePlaybackControl(room);
  if (room.activePlaybackControllerId === room.hostId) return false;
  room.activePlaybackControllerId = room.hostId;
  room.playbackControllers = [];
  room.playbackControlVersion += 1;
  return true;
}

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
  if (
    !process.env.UPSTASH_REDIS_REST_URL ||
    !process.env.UPSTASH_REDIS_REST_TOKEN
  )
    return acquireLocalLock(key);
  const lockKey = `syncplay:lock:${key}`;
  const token = randomBytes(12).toString("hex");
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const acquired = await redis(["SET", lockKey, token, "NX", "PX", 30000]);
    if (acquired === "OK") {
      let renewalInFlight = false;
      const renewalTimer = setInterval(async () => {
        if (renewalInFlight) return;
        renewalInFlight = true;
        try {
          await redis([
            "EVAL",
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], 30000) else return 0 end",
            1,
            lockKey,
            token,
          ]);
        } catch {
          // Playback commits also use a revision compare-and-write guard.
        } finally {
          renewalInFlight = false;
        }
      }, 10000);
      renewalTimer.unref?.();
      return async () => {
        clearInterval(renewalTimer);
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
  const hasRedis = !!(
    process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  );
  const room =
    result === null
      ? hasRedis
        ? null
        : memory.get(roomId) || null
      : result
        ? JSON.parse(result)
        : null;
  if (room) {
    room.status ||= "active";
    normalizePlaybackControl(room);
    room.playback ||= emptyPlayback();
    room.playback.playbackRate = PLAYBACK_RATES.has(
      Number(room.playback.playbackRate),
    )
      ? Number(room.playback.playbackRate)
      : 1;
    room.playback.sessionVersion = Number(room.playback.sessionVersion) || 0;
    room.playback.revision = Number(room.playback.revision) || 0;
    room.playback.sessionId ||= room.playback.videoId
      ? `legacy-${room.playback.videoId}`
      : null;
    room.playback.clientSequences ||= {};
  }
  return room;
}
async function readOwnerRoom(ownerId) {
  const result = await redis(["GET", `syncplay:owner:${ownerId}`]);
  return result === null
    ? process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
      ? null
      : ownerRooms.get(ownerId) || null
    : result
      ? JSON.parse(result)
      : null;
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
async function createRoomAtomic(room) {
  const ownerKey = room.ownerId ? `syncplay:owner:${room.ownerId}` : "";
  const mapping = JSON.stringify({ roomId: room.id, userId: room.hostId });
  if (
    !process.env.UPSTASH_REDIS_REST_URL ||
    !process.env.UPSTASH_REDIS_REST_TOKEN
  ) {
    if (memory.has(room.id)) return false;
    memory.set(room.id, room);
    if (room.ownerId)
      ownerRooms.set(room.ownerId, { roomId: room.id, userId: room.hostId });
    return true;
  }
  const result = await redis([
    "EVAL",
    "if redis.call('exists', KEYS[1]) == 1 then return 0 end; redis.call('set', KEYS[1], ARGV[1], 'EX', ARGV[2]); if ARGV[3] ~= '' then redis.call('set', KEYS[2], ARGV[3], 'EX', ARGV[4]) end; return 1",
    room.ownerId ? 2 : 1,
    `syncplay:room:${room.id}`,
    ...(room.ownerId ? [ownerKey] : []),
    JSON.stringify(room),
    room.ownerId ? OWNER_ROOM_TTL_SECONDS : 86400,
    room.ownerId ? mapping : "",
    OWNER_ROOM_TTL_SECONDS,
  ]);
  if (Number(result) !== 1) return false;
  memory.set(room.id, room);
  if (room.ownerId)
    ownerRooms.set(room.ownerId, { roomId: room.id, userId: room.hostId });
  return true;
}
export async function writePlaybackRoom(room, expectedRevision) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    await writeRoom(room);
    return true;
  }
  const ttl = room.ownerId ? OWNER_ROOM_TTL_SECONDS : 86400;
  const committed = await redis([
    "EVAL",
    "local raw = redis.call('get', KEYS[1]); if not raw then return 0 end; local room = cjson.decode(raw); if room.status == 'ended' then return 0 end; local revision = 0; if type(room.playback) == 'table' then revision = tonumber(room.playback.revision or 0) or 0 end; local controlVersion = tonumber(room.playbackControlVersion or 0) or 0; if revision ~= tonumber(ARGV[1]) or controlVersion ~= tonumber(ARGV[2]) then return 0 end; redis.call('set', KEYS[1], ARGV[3], 'EX', ARGV[4]); return 1",
    1,
    `syncplay:room:${room.id}`,
    expectedRevision,
    Number(room.playbackControlVersion) || 0,
    JSON.stringify(room),
    ttl,
  ]);
  if (Number(committed) !== 1) return false;
  memory.set(room.id, room);
  return true;
}
export async function writeControlRoom(
  room,
  expectedControlVersion,
  expectedPlaybackRevision,
) {
  if (
    !process.env.UPSTASH_REDIS_REST_URL ||
    !process.env.UPSTASH_REDIS_REST_TOKEN
  ) {
    await writeRoom(room);
    return true;
  }
  const ttl = room.ownerId ? OWNER_ROOM_TTL_SECONDS : 86400;
  const committed = await redis([
    "EVAL",
    "local raw = redis.call('get', KEYS[1]); if not raw then return 0 end; local current = cjson.decode(raw); if current.status == 'ended' then return 0 end; local version = tonumber(current.playbackControlVersion or 0) or 0; local revision = 0; if type(current.playback) == 'table' then revision = tonumber(current.playback.revision or 0) or 0 end; if version ~= tonumber(ARGV[1]) or revision ~= tonumber(ARGV[2]) then return 0 end; redis.call('set', KEYS[1], ARGV[3], 'EX', ARGV[4]); return 1",
    1,
    `syncplay:room:${room.id}`,
    expectedControlVersion,
    expectedPlaybackRevision,
    JSON.stringify(room),
    ttl,
  ]);
  if (Number(committed) !== 1) return false;
  memory.set(room.id, room);
  return true;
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
function pruneParticipants(room, now = Date.now()) {
  const departed = [];
  room.departedMembers ||= {};
  room.participants = (room.participants || []).flatMap((participant) => {
    const isHost = participant.id === room.hostId;
    const lastSeenAgo = now - Number(participant.seenAt || 0);
    const online = lastSeenAgo <= PRESENCE_OFFLINE_MS;
    if (!isHost && lastSeenAgo > PRESENCE_GRACE_MS) {
      departed.push({ ...participant, isHost: false, online: false });
      room.departedMembers[participant.id] = { ...participant, isHost: false };
      return [];
    }
    return [{ ...participant, isHost, online }];
  });
  if (departed.length) {
    const departedIds = new Set(departed.map((participant) => participant.id));
    room.playbackControllers = (room.playbackControllers || []).filter(
      (memberId) => !departedIds.has(memberId),
    );
    room.joinRequests = Object.fromEntries(
      Object.entries(room.joinRequests || {}).filter(
        ([, memberId]) => !departedIds.has(memberId),
      ),
    );
    normalizePlaybackControl(room);
  }
  return departed;
}
function restoreDepartedMember(room, userId, token, now = Date.now()) {
  const departed = room.departedMembers?.[userId];
  if (
    !departed ||
    !token ||
    departed.sessionToken !== token ||
    userId === room.hostId
  )
    return null;
  const participant = { ...departed, isHost: false, online: true, seenAt: now };
  delete room.departedMembers[userId];
  room.participants.push(participant);
  return participant;
}
function removeParticipant(room, userId) {
  const departed = room.participants.filter((p) => p.id === userId);
  if (userId === room.hostId) return [];
  room.participants = room.participants.filter((p) => p.id !== userId);
  room.playbackControllers = (room.playbackControllers || []).filter(
    (id) => id !== userId,
  );
  room.departedMembers && delete room.departedMembers[userId];
  room.participants = room.participants.map((p) => ({
    ...p,
    isHost: p.id === room.hostId,
  }));
  normalizePlaybackControl(room);
  return departed;
}
async function announceDepartures(roomId, participants) {
  for (const participant of participants) {
    await saveMessage(roomId, {
      id: `${Date.now()}-${randomBytes(3).toString("hex")}`,
      kind: "system",
      name: "SyncPlay",
      text: `${participant.name} left the room.`,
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
  normalizePlaybackControl(room);
  const {
    ownerId,
    joinRequests,
    departedMembers,
    kickedMembers,
    ...visibleRoom
  } = room;
  visibleRoom.participants = (visibleRoom.participants || []).map(
    ({ sessionToken, ...participant }) => participant,
  );
  delete visibleRoom.endedMembers;
  if (visibleRoom.playback)
    visibleRoom.playback = publicPlayback(visibleRoom.playback);
  return visibleRoom;
}
function publicPlayback(playback) {
  const { clientSequences, ...visiblePlayback } = playback;
  return visiblePlayback;
}
function emptyPlayback() {
  return {
    videoId: null,
    title: "Nothing playing yet",
    time: 0,
    playing: false,
    playbackRate: 1,
    updatedBy: null,
    updatedAt: Date.now(),
    lastAction: null,
    sessionId: null,
    sessionVersion: 0,
    revision: 0,
    clientSequences: {},
  };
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
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-SyncPlay-Session",
  );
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
      (parts[1] === "reconnect" ||
        [
          "leave",
          "kick",
          "end",
          "chat",
          "playback",
          "controllers",
          "heartbeat",
        ].includes(parts[2])) &&
      method === "POST"
    ) {
      const target = String(
        parts[1] === "reconnect" ? req.body?.roomId : parts[1] || "",
      ).toUpperCase();
      if (/^[A-Z0-9]{6}$/.test(target)) lockKey = `room:${target}`;
    } else if (
      parts[0] === "rooms" &&
      parts[2] === "state" &&
      method === "GET"
    ) {
      const target = String(parts[1] || "").toUpperCase();
      if (/^[A-Z0-9]{6}$/.test(target)) lockKey = `room:${target}`;
    }
    if (lockKey) releaseLock = await acquireLock(lockKey);
    if (parts[0] === "youtube" && parts[1] === "search" && method === "GET") {
      const query = clean(req.query.q, 100);
      const relatedVideoId = String(req.query.relatedToVideoId || "");
      if (!query)
        return json(res, 400, {
          error: "Enter a search query or choose a video for recommendations.",
        });
      if (relatedVideoId && !/^[\w-]{11}$/.test(relatedVideoId))
        return json(res, 400, {
          error: "Invalid video ID for recommendations.",
        });
      const roomId = String(req.query.roomId || "").toUpperCase();
      const userId = String(req.query.userId || "");
      if (!/^[A-Z0-9]{6}$/.test(roomId) || !userId)
        return json(res, 400, {
          error: "Join a room before searching for videos.",
        });
      const searchRoom = await readRoom(roomId);
      if (
        !searchRoom ||
        !searchRoom.participants.some(
          (participant) => participant.id === userId,
        ) ||
        !hasMemberSession(searchRoom, userId, sessionFrom(req))
      )
        return json(res, 403, {
          error: "Join the room before searching for videos.",
        });
      normalizePlaybackControl(searchRoom);
      const activeControllerId = searchRoom.activePlaybackControllerId;
      const controlVersion = Number(req.query.playbackControlVersion);
      if (
        !Number.isSafeInteger(controlVersion) ||
        controlVersion !== searchRoom.playbackControlVersion
      )
        return json(res, 409, {
          error: "Playback control changed. Refresh the room and try again.",
          playbackControlVersion: searchRoom.playbackControlVersion,
        });
      if (userId !== activeControllerId)
        return json(res, 403, {
          error: "Only the active playback controller can search for videos.",
        });
      const apiKey = process.env.YOUTUBE_API_KEY;
      if (!apiKey)
        return json(res, 503, {
          error:
            "YouTube search is not configured. Add YOUTUBE_API_KEY to the server environment.",
        });
      const pageToken = String(req.query.pageToken || "").slice(0, 300);
      const cacheKey = relatedVideoId
        ? `syncplay:related:${relatedVideoId}:${pageToken || "first"}`
        : `syncplay:search:${encodeURIComponent(query.toLocaleLowerCase())}:${pageToken || "first"}`;
      if (cacheKey) {
        const localHit = relatedCache.get(cacheKey);
        if (localHit && localHit.expiresAt > Date.now())
          return json(res, 200, localHit.result);
        if (localHit) relatedCache.delete(cacheKey);
        const cached = await redis(["GET", cacheKey]);
        if (cached) {
          const result = JSON.parse(cached);
          relatedCache.set(cacheKey, {
            result,
            expiresAt: Date.now() + 3600000,
          });
          return json(res, 200, result);
        }
      }
      const throttleKey = `syncplay:youtube-search-throttle:${roomId}:${userId}`;
      if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
        const allowed = await redis([
          "SET",
          throttleKey,
          "1",
          "NX",
          "PX",
          YOUTUBE_SEARCH_THROTTLE_MS,
        ]);
        if (allowed !== "OK")
          return json(res, 429, {
            error: "Please wait a moment before searching again.",
            retryAfterMs: YOUTUBE_SEARCH_THROTTLE_MS,
          });
      } else {
        const now = Date.now();
        const retryAt = youtubeSearchThrottle.get(throttleKey) || 0;
        if (retryAt > now)
          return json(res, 429, {
            error: "Please wait a moment before searching again.",
            retryAfterMs: retryAt - now,
          });
        youtubeSearchThrottle.set(throttleKey, now + YOUTUBE_SEARCH_THROTTLE_MS);
      }
      const params = new URLSearchParams({
        part: "snippet",
        type: "video",
        maxResults: "12",
        key: apiKey,
      });
      if (pageToken) params.set("pageToken", pageToken);
      params.set("q", query);
      params.set("videoEmbeddable", "true");
      params.set("safeSearch", "moderate");
      const response = await fetch(
        `https://www.googleapis.com/youtube/v3/search?${params}`,
      );
      const payload = await response.json();
      if (!response.ok) {
        if (response.status === 403) {
          const googleError = payload.error || {};
          const reason =
            googleError.errors?.[0]?.reason ||
            googleError.status ||
            "forbidden";
          let nextStep =
            "Check that this key belongs to the project where YouTube Data API v3 is enabled and that its API restrictions allow YouTube Data API v3.";
          if (/quota|dailyLimit/i.test(reason))
            nextStep =
              "The YouTube Data API quota for this project has been exceeded. Check Quotas in Google Cloud Console.";
          else if (/accessNotConfigured|serviceDisabled/i.test(reason))
            nextStep =
              "Enable YouTube Data API v3 in the Google Cloud project that owns this key.";
          else if (/keyInvalid|ipRefererBlocked|refererBlocked/i.test(reason))
            nextStep =
              "Check that this is the correct API key. Server-side requests cannot use HTTP referrer restrictions.";
          return json(res, 502, {
            error: `YouTube API ${reason}: ${googleError.message || "permission denied"}. ${nextStep}`,
            code: reason,
          });
        }
        return json(res, 502, {
          error: payload.error?.message || "YouTube search failed.",
        });
      }
      const videos = (payload.items || [])
        .filter((item) => item.id?.videoId)
        .map((item) => ({
          videoId: item.id.videoId,
          title: item.snippet?.title || "YouTube video",
          channel: item.snippet?.channelTitle || "YouTube creator",
          thumbnail:
            item.snippet?.thumbnails?.medium?.url ||
            item.snippet?.thumbnails?.default?.url ||
            "",
        }));
      const result = { videos, nextPageToken: payload.nextPageToken || null };
      relatedCache.set(cacheKey, { result, expiresAt: Date.now() + 86400000 });
      await redis(["SET", cacheKey, JSON.stringify(result), "EX", 86400]);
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
          if (
            existingRoom?.ownerId === ownerId &&
            existingRoom.status !== "ended"
          ) {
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
            owner.sessionToken ||= newSessionToken();
            existingRoom.hostId = owner.id;
            normalizePlaybackControl(existingRoom);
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
              sessionToken: owner.sessionToken,
              serverNow: Date.now(),
            });
          }
        }
      }
      let roomId = id();
      let userId;
      let room;
      do {
        if (await readRoom(roomId)) {
          roomId = id();
          continue;
        }
        userId = randomBytes(12).toString("hex");
        room = {
          id: roomId,
          ownerId: ownerId || null,
          status: "active",
          hostId: userId,
          activePlaybackControllerId: userId,
          playbackControlVersion: 0,
          participants: [
            {
              id: userId,
              name: hostName,
              isHost: true,
              seenAt: Date.now(),
              sessionToken: newSessionToken(),
            },
          ],
          playbackControllers: [],
          joinRequests: {},
          playback: emptyPlayback(),
        };
        if (await createRoomAtomic(room)) break;
        roomId = id();
      } while (true);
      return json(res, 201, {
        room: publicRoom(room),
        userId,
        sessionToken: room.participants[0].sessionToken,
        serverNow: Date.now(),
      });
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
      if (room.status === "ended")
        return json(res, 410, {
          error: "This room has ended. Ask the host for a new room.",
        });
      // Pre-session guest records cannot authenticate after upgrade. Remove those
      // obsolete memberships atomically with this join so rejoining cannot duplicate them.
      const legacyGuestIds = new Set(
        room.participants
          .filter(
            (participant) =>
              participant.id !== room.hostId && !participant.sessionToken,
          )
          .map((participant) => participant.id),
      );
      if (legacyGuestIds.size) {
        room.participants = room.participants.filter(
          (participant) => !legacyGuestIds.has(participant.id),
        );
        room.playbackControllers = (room.playbackControllers || []).filter(
          (memberId) => !legacyGuestIds.has(memberId),
        );
        room.joinRequests = Object.fromEntries(
          Object.entries(room.joinRequests || {}).filter(
            ([, memberId]) => !legacyGuestIds.has(memberId),
          ),
        );
        if (legacyGuestIds.has(room.activePlaybackControllerId))
          returnPlaybackControlToHost(room);
      }
      const joinRequestId = clean(req.body?.joinRequestId, 64);
      if (!/^[a-zA-Z0-9_-]{16,64}$/.test(joinRequestId))
        return json(res, 400, {
          error: "Could not validate this join request. Please try again.",
        });
      room.joinRequests ||= {};
      const previousUserId = room.joinRequests[joinRequestId];
      const previousParticipant = room.participants.find(
        (participant) => participant.id === previousUserId,
      );
      if (previousParticipant) {
        previousParticipant.name = guestName;
        previousParticipant.seenAt = Date.now();
        previousParticipant.online = true;
        await writeRoom(room);
        return json(res, 200, {
          room: publicRoom(room),
          userId: previousParticipant.id,
          sessionToken: previousParticipant.sessionToken,
          serverNow: Date.now(),
        });
      }
      const pruned = pruneParticipants(room);
      const userId = randomBytes(12).toString("hex");
      const memberSessionToken = newSessionToken();
      room.participants.push({
        id: userId,
        name: guestName,
        isHost: false,
        online: true,
        seenAt: Date.now(),
        sessionToken: memberSessionToken,
      });
      room.joinRequests[joinRequestId] = userId;
      await writeRoom(room);
      await announceDepartures(target, pruned);
      return json(res, 200, {
        room: publicRoom(room),
        userId,
        sessionToken: memberSessionToken,
        serverNow: Date.now(),
      });
    }
    if (parts[1] === "reconnect" && method === "POST") {
      const target = String(req.body?.roomId || "").toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(target))
        return json(res, 400, {
          error: "Enter a valid six character room code.",
        });
      const room = await readRoom(target);
      if (!room) {
        const ended = await redis(["GET", `syncplay:ended:${target}`]);
        return ended
          ? json(res, 410, { error: "The host has ended the room." })
          : json(res, 404, {
              error: "Room not found. Ask the host to create a room first.",
            });
      }
      if (room.status === "ended")
        return json(res, 410, { error: "The host has ended the room." });
      const userId = clean(req.body?.userId, 64);
      let participant = room.participants.find((item) => item.id === userId);
      const ownerId = clean(req.body?.ownerId, 64);
      const ownerMapping =
        room.ownerId && ownerId === room.ownerId
          ? await readOwnerRoom(room.ownerId)
          : null;
      const verifiedOwner =
        ownerMapping?.roomId === target && ownerMapping?.userId === userId;
      if (verifiedOwner) {
        if (!participant) {
          participant = {
            id: userId,
            name: clean(req.body?.name, 24) || "Host",
            seenAt: Date.now(),
          };
          room.participants.push(participant);
        }
        // Recover legacy rooms using the private owner mapping, not the client role.
        participant.sessionToken ||= newSessionToken();
        participant.seenAt = Date.now();
        participant.online = true;
        room.hostId = userId;
        room.participants = room.participants.map((person) => ({
          ...person,
          isHost: person.id === userId,
        }));
        await writeRoom(room);
        return json(res, 200, {
          room: publicRoom(room),
          userId,
          sessionToken: participant.sessionToken,
          serverNow: Date.now(),
        });
      }
      if (!participant)
        participant = restoreDepartedMember(room, userId, sessionFrom(req));
      if (!participant)
        return json(res, 403, {
          error:
            "This room session is no longer active. Join as a guest instead.",
        });
      if (!hasMemberSession(room, userId, sessionFrom(req)))
        return json(res, 403, {
          error: "Room session validation failed. Please join again.",
        });
      participant.seenAt = Date.now();
      participant.online = true;
      await writeRoom(room);
      return json(res, 200, {
        room: publicRoom(room),
        userId,
        sessionToken: participant.sessionToken,
        serverNow: Date.now(),
      });
    }
    if (!/^[A-Z0-9]{6}$/.test(roomId))
      return json(res, 400, { error: "Invalid room code." });
    if (parts[2] === "messages" && method === "GET") {
      const room = await readRoom(roomId);
      if (!room) return json(res, 404, { error: "Room not found." });
      const messageUserId = String(req.query.userId || "");
      if (!hasMemberSession(room, messageUserId, sessionFrom(req)))
        return json(res, room.status === "ended" ? 410 : 403, {
          error:
            room.status === "ended"
              ? "The host has ended the room."
              : "Join the room before reading messages.",
        });
      const { messages, cursor } = await messagesAfter(
        roomId,
        String(req.query.after || ""),
      );
      return json(res, 200, { messages, cursor });
    }
    const room = await readRoom(roomId);
    if (!room) return json(res, 404, { error: "Room not found." });
    if (parts[2] === "end" && method === "POST") {
      const userId = clean(req.body?.userId, 64);
      const ownerId = clean(req.body?.ownerId, 64);
      if (
        userId !== room.hostId ||
        (room.ownerId && ownerId !== room.ownerId) ||
        !hasMemberSession(room, userId, sessionFrom(req), true)
      )
        return json(res, 403, { error: "Only the host can end this room." });
      if (room.status === "ended")
        return json(res, 200, { ok: true, ended: true, alreadyEnded: true });
      const now = Date.now();
      const endedRoom = {
        ...room,
        status: "ended",
        endedAt: now,
        endedMembers: Object.fromEntries(
          (room.participants || []).map((participant) => [
            participant.id,
            participant.sessionToken,
          ]),
        ),
        participants: [],
        playbackControllers: [],
        joinRequests: {},
        playback: {
          ...room.playback,
          videoId: null,
          title: "Nothing playing yet",
          time: 0,
          playing: false,
          updatedBy: userId,
          updatedAt: now,
          sessionId: randomBytes(12).toString("hex"),
          sessionVersion: (Number(room.playback?.sessionVersion) || 0) + 1,
          revision: (Number(room.playback?.revision) || 0) + 1,
          clientSequences: {},
        },
      };
      const raw = JSON.stringify(endedRoom);
      const committed = await redis([
        "EVAL",
        "local raw = redis.call('get', KEYS[1]); if not raw then return 0 end; local room = cjson.decode(raw); if room.hostId ~= ARGV[1] then return 0 end; if room.ownerId and room.ownerId ~= cjson.null and room.ownerId ~= ARGV[2] then return 0 end; if room.status == 'ended' then return 2 end; local valid = false; for _, p in ipairs(room.participants or {}) do if p.id == ARGV[1] and p.sessionToken == ARGV[6] then valid = true end end; if not valid then return 0 end; redis.call('set', KEYS[1], ARGV[3], 'EX', ARGV[4]); redis.call('set', KEYS[2], ARGV[5], 'EX', ARGV[4]); return 1",
        2,
        `syncplay:room:${roomId}`,
        `syncplay:ended:${roomId}`,
        userId,
        ownerId,
        raw,
        ENDED_ROOM_TTL_SECONDS,
        JSON.stringify({ endedAt: now, hostId: userId }),
        sessionFrom(req),
      ]);
      if (committed === null) {
        endedRoom.status = "ended";
        await writeRoom(endedRoom);
      } else if (Number(committed) === 0) {
        const latest = await readRoom(roomId);
        if (latest?.status === "ended")
          return json(res, 200, { ok: true, ended: true, alreadyEnded: true });
        return json(res, 403, { error: "Only the host can end this room." });
      }
      memory.set(roomId, endedRoom);
      return json(res, 200, { ok: true, ended: true });
    }
    if (room.status === "ended" && !["state", "end"].includes(parts[2]))
      return json(res, 410, {
        error: "The host has ended the room.",
        ended: true,
      });
    if (parts[2] === "kick" && method === "POST") {
      const userId = clean(req.body?.userId, 64);
      const targetUserId = clean(req.body?.targetUserId, 64);
      if (
        userId !== room.hostId ||
        !hasMemberSession(room, userId, sessionFrom(req))
      )
        return json(res, 403, {
          error: "Only the host can remove room members.",
        });
      if (!targetUserId || targetUserId === room.hostId)
        return json(res, 400, { error: "The host cannot remove themselves." });
      const target = room.participants.find(
        (participant) => participant.id === targetUserId,
      );
      if (!target)
        return json(res, 404, {
          error: "This member is no longer in the room.",
        });
      removeParticipant(room, targetUserId);
      room.joinRequests = Object.fromEntries(
        Object.entries(room.joinRequests || {}).filter(
          ([, memberId]) => memberId !== targetUserId,
        ),
      );
      room.kickedMembers ||= {};
      room.kickedMembers[targetUserId] = {
        sessionToken: target.sessionToken,
        name: target.name,
        at: Date.now(),
      };
      await writeRoom(room);
      await saveMessage(roomId, {
        id: `${Date.now()}-${randomBytes(3).toString("hex")}`,
        kind: "system",
        name: "SyncPlay",
        text: `${target.name} was removed from the room by the host.`,
        at: Date.now(),
      });
      return json(res, 200, { ok: true, room: publicRoom(room) });
    }
    if (parts[2] === "leave" && method === "POST") {
      const userId = String(req.query.userId || req.body?.userId || "");
      if (!room.participants.some((participant) => participant.id === userId))
        return json(res, 403, { error: "You are not a member of this room." });
      if (userId === room.hostId)
        return json(res, 403, {
          error: "The host cannot leave the room. Use End Room instead.",
        });
      if (!hasMemberSession(room, userId, sessionFrom(req)))
        return json(res, 403, { error: "Room session validation failed." });
      const departed = removeParticipant(room, userId);
      if (!departed.length)
        return json(res, 403, { error: "You are not a member of this room." });
      room.joinRequests = Object.fromEntries(
        Object.entries(room.joinRequests || {}).filter(
          ([, memberId]) => memberId !== userId,
        ),
      );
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
    if (parts[2] === "heartbeat" && method === "POST") {
      const userId = String(req.body?.userId || "");
      let participant = room.participants.find((x) => x.id === userId);
      const restored =
        !participant && restoreDepartedMember(room, userId, sessionFrom(req));
      participant ||= restored;
      if (
        !participant &&
        room.kickedMembers?.[userId]?.sessionToken === sessionFrom(req)
      )
        return json(res, 403, {
          error: "You have been removed from the room by the host.",
          kicked: true,
        });
      if (!participant || !hasMemberSession(room, userId, sessionFrom(req)))
        return json(res, 403, {
          error: "You are no longer a member of this room. Rejoin to continue.",
        });
      const originalRoster = room.participants
        .map((participant) => participant.id)
        .join(",");
      let presenceChanged = false;
      if (Date.now() - participant.seenAt >= PRESENCE_WRITE_INTERVAL_MS) {
        participant.seenAt = Date.now();
        presenceChanged = true;
      }
      participant.online = true;
      const departed = pruneParticipants(room);
      const rosterChanged =
        originalRoster !==
        room.participants.map((participant) => participant.id).join(",");
      if (presenceChanged || departed.length || rosterChanged || restored) {
        normalizePlaybackControl(room);
        if (room.activePlaybackControllerId !== room.hostId) {
          const activeController = room.participants.find(
            (person) => person.id === room.activePlaybackControllerId,
          );
          if (
            !activeController ||
            Date.now() - Number(activeController.seenAt || 0) >=
              CONTROLLER_PRESENCE_TIMEOUT_MS
          )
            returnPlaybackControlToHost(room);
        }
        await writeRoom(room);
        await announceDepartures(roomId, departed);
      }
      return json(res, 200, { ok: true, serverNow: Date.now() });
    }
    if (parts[2] === "state" && method === "GET") {
      const userId = String(req.query.userId || "");
      const before = (room.participants || [])
        .map((person) => `${person.id}:${person.online}:${person.seenAt}`)
        .join("|");
      const departed = pruneParticipants(room);
      let participant = room.participants.find(
        (person) => person.id === userId,
      );
      let restored = null;
      if (!participant) {
        restored = restoreDepartedMember(room, userId, sessionFrom(req));
        participant = restored;
      }
      const after = (room.participants || [])
        .map((person) => `${person.id}:${person.online}:${person.seenAt}`)
        .join("|");
      if (departed.length || restored || before !== after) {
        await writeRoom(room);
        await announceDepartures(roomId, departed);
      }
      if (!hasMemberSession(room, userId, sessionFrom(req), true))
        if (room.kickedMembers?.[userId]?.sessionToken === sessionFrom(req))
          return json(res, 403, {
            error: "You have been removed from the room by the host.",
            kicked: true,
          });
      if (!hasMemberSession(room, userId, sessionFrom(req), true))
        return json(res, room.status === "ended" ? 410 : 403, {
          error:
            room.status === "ended"
              ? "The host has ended the room."
              : "Join the room to read its state.",
        });
      if (
        participant &&
        (Date.now() - Number(participant.seenAt || 0) >=
          PRESENCE_WRITE_INTERVAL_MS ||
          participant.online === false)
      ) {
        participant.seenAt = Date.now();
        participant.online = true;
        await writeRoom(room);
      }
      return json(res, 200, { room: publicRoom(room), serverNow: Date.now() });
    }
    if (parts[2] === "chat" && method === "POST") {
      const user = room.participants.find((p) => p.id === req.body?.userId);
      if (!user || !hasMemberSession(room, user.id, sessionFrom(req)))
        return json(res, 403, { error: "Join this room before chatting." });
      const text = clean(req.body?.text, 240);
      if (!text) return json(res, 400, { error: "Message is empty." });
      const message = {
        id: `${Date.now()}-${randomBytes(3).toString("hex")}`,
        userId: user.id,
        name: user.name,
        text,
        replyTo: req.body?.replyTo && typeof req.body.replyTo === "object" ? {
          id: clean(req.body.replyTo.id, 100),
          name: clean(req.body.replyTo.name, 40),
          text: clean(req.body.replyTo.text, 240),
        } : null,
        at: Date.now(),
      };
      await saveMessage(roomId, message);
      return json(res, 200, { ok: true, message });
    }
    if (parts[2] === "controllers" && method === "POST") {
      if (
        req.body?.userId !== room.hostId ||
        !hasMemberSession(room, room.hostId, sessionFrom(req))
      )
        return json(res, 403, {
          error: "Only the host can change playback control.",
        });
      normalizePlaybackControl(room);
      const targetUserId = String(req.body?.targetUserId || room.hostId);
      if (Number(req.body?.baseControlVersion) !== room.playbackControlVersion)
        return json(res, 409, {
          error:
            "Playback control changed. Refresh the room before transferring control.",
          activePlaybackControllerId: room.activePlaybackControllerId,
          playbackControllers: room.playbackControllers,
          playbackControlVersion: room.playbackControlVersion,
        });
      if (
        targetUserId !== room.hostId &&
        !room.participants.some(
          (participant) => participant.id === targetUserId,
        )
      )
        return json(res, 404, {
          error: "That member is no longer in the room.",
        });
      if (targetUserId === room.activePlaybackControllerId)
        return json(res, 200, {
          ok: true,
          activePlaybackControllerId: room.activePlaybackControllerId,
          playbackControllers: room.playbackControllers,
          playbackControlVersion: room.playbackControlVersion,
        });
      const previousVersion = room.playbackControlVersion;
      const previousPlaybackRevision = Number(room.playback?.revision) || 0;
      room.activePlaybackControllerId = targetUserId;
      room.playbackControllers =
        targetUserId === room.hostId ? [] : [targetUserId];
      room.playbackControlVersion = previousVersion + 1;
      const committed = await writeControlRoom(
        room,
        previousVersion,
        previousPlaybackRevision,
      );
      if (!committed) {
        const latest = (await readRoom(roomId)) || room;
        return json(res, 409, {
          error:
            "Playback control changed during transfer. The latest controller was restored.",
          activePlaybackControllerId: latest.activePlaybackControllerId,
          playbackControllers: latest.playbackControllers,
          playbackControlVersion: latest.playbackControlVersion,
        });
      }
      return json(res, 200, {
        ok: true,
        activePlaybackControllerId: room.activePlaybackControllerId,
        playbackControllers: room.playbackControllers,
        playbackControlVersion: room.playbackControlVersion,
      });
    }
    if (parts[2] === "playback" && method === "POST") {
      const userId = String(req.body?.userId || "");
      if (!room.participants.some((participant) => participant.id === userId))
        return json(res, 403, {
          error: "Join this room before controlling playback.",
        });
      if (!hasMemberSession(room, userId, sessionFrom(req)))
        return json(res, 403, { error: "Room session validation failed." });
      normalizePlaybackControl(room);
      const baseControlVersion = Number(req.body?.playbackControlVersion);
      if (
        !Number.isSafeInteger(baseControlVersion) ||
        baseControlVersion !== room.playbackControlVersion
      )
        return json(res, 409, {
          error:
            "Playback control changed. This command is no longer authorized.",
          playback: publicPlayback(room.playback || emptyPlayback()),
          activePlaybackControllerId: room.activePlaybackControllerId,
          playbackControlVersion: room.playbackControlVersion,
          serverNow: Date.now(),
        });
      if (userId !== room.activePlaybackControllerId)
        return json(res, 403, {
          error: "Only the active playback controller can control playback.",
        });
      const videoId = req.body?.videoId || null;
      if (videoId && !/^[\w-]{11}$/.test(videoId))
        return json(res, 400, { error: "Invalid YouTube video ID." });
      const current = room.playback || emptyPlayback();
      const action = clean(req.body?.action, 16) || "state";
      if (
        ![
          "select",
          "stop",
          "play",
          "pause",
          "seek",
          "rate",
          "ended",
          "state",
        ].includes(action)
      )
        return json(res, 400, { error: "Unknown playback action." });
      const clientId = clean(req.body?.clientId, 64);
      const clientSequence = Number(req.body?.clientSequence);
      if (!/^[a-zA-Z0-9_-]{12,64}$/.test(clientId))
        return json(res, 400, { error: "Invalid playback client identity." });
      const sequenceKey = `${userId}:${clientId}`;
      const latestClientSequence =
        Number(current.clientSequences?.[sequenceKey]) || 0;
      const conflict = (message) =>
        json(res, 409, {
          error: message,
          playback: publicPlayback(current),
          latestClientSequence,
          serverNow: Date.now(),
        });
      if (!Number.isSafeInteger(clientSequence) || clientSequence < 1)
        return json(res, 400, { error: "Missing playback command sequence." });
      if (clientSequence <= latestClientSequence)
        return conflict(
          "This playback command arrived after a newer command and was ignored.",
        );

      const baseRevision = Number(req.body?.baseRevision);
      const baseSessionVersion = Number(req.body?.baseSessionVersion);
      const selectingVideo = action === "select" || action === "stop";
      if (!selectingVideo && videoId !== current.videoId)
        return conflict(
          "This playback event belongs to a different video and was ignored.",
        );
      if (action === "select" && !videoId)
        return json(res, 400, {
          error: "Choose a video before starting a video session.",
        });
      if (
        !Number.isSafeInteger(baseRevision) ||
        baseRevision !== current.revision
      )
        return conflict(
          "A newer playback state already exists. The latest room state was restored.",
        );
      if (!selectingVideo && baseSessionVersion !== current.sessionVersion)
        return conflict(
          "This action belongs to an older video session and was ignored.",
        );
      if (!selectingVideo && req.body?.sessionId !== current.sessionId)
        return conflict(
          "This action belongs to an older video session and was ignored.",
        );

      const now = Date.now();
      const sequences = { ...(current.clientSequences || {}) };
      delete sequences[sequenceKey];
      sequences[sequenceKey] = clientSequence;
      const sequenceKeys = Object.keys(sequences);
      for (const expiredKey of sequenceKeys.slice(
        0,
        Math.max(0, sequenceKeys.length - 32),
      ))
        delete sequences[expiredKey];
      let sessionId = current.sessionId;
      let sessionVersion = current.sessionVersion;
      if (selectingVideo) {
        sessionVersion += 1;
        sessionId =
          clean(req.body?.sessionId, 80) || randomBytes(12).toString("hex");
        if (sessionId === current.sessionId)
          sessionId = randomBytes(12).toString("hex");
      }
      const requestedRate = Number(
        req.body?.playbackRate ?? current.playbackRate ?? 1,
      );
      if (!PLAYBACK_RATES.has(requestedRate))
        return json(res, 400, { error: "Unsupported YouTube playback speed." });
      const requestedTime = Number(req.body?.time);
      const time = Number.isFinite(requestedTime)
        ? Math.max(0, Math.min(86400, requestedTime))
        : 0;
      const playbackRate = requestedRate;
      const playing =
        action === "play"
          ? true
          : ["pause", "ended", "stop"].includes(action)
            ? false
            : Boolean(req.body?.playing);
      room.playback = {
        videoId,
        title: videoId
          ? clean(req.body?.title, 120) || current.title || "YouTube video"
          : "Nothing playing yet",
        time: videoId ? time : 0,
        playing: videoId ? playing : false,
        playbackRate: videoId ? playbackRate : 1,
        updatedBy: userId,
        updatedAt: now,
        lastAction: action,
        sessionId,
        sessionVersion,
        revision: current.revision + 1,
        clientSequences: sequences,
      };
      const committed = await writePlaybackRoom(room, current.revision);
      if (!committed) {
        const latest = (await readRoom(roomId)) || room;
        return json(res, 409, {
          error:
            "The room changed while this command was being committed. The latest state was restored.",
          playback: publicPlayback(latest.playback),
          latestClientSequence:
            Number(latest.playback.clientSequences?.[sequenceKey]) || 0,
          serverNow: Date.now(),
        });
      }
      if (process.env.SYNCPLAY_DEBUG === "true")
        console.info("[SyncPlay] authoritative playback update", {
          roomId,
          action,
          actorId: userId,
          revision: room.playback.revision,
          sessionVersion,
          videoId,
          time,
          playing: room.playback.playing,
          playbackRate,
        });
      return json(res, 200, {
        ok: true,
        playback: publicPlayback(room.playback),
        serverNow: now,
      });
    }
    return json(res, 404, { error: "Not found." });
  } catch (error) {
    return json(res, 500, { error: error.message || "Server error." });
  } finally {
    if (releaseLock) await releaseLock();
  }
}
