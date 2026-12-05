import test, { after } from "node:test";
import assert from "node:assert/strict";
import handler, { writeControlRoom, writePlaybackRoom } from "../api/[...route].js";

const originalUpstashUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalUpstashToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const originalVercel = process.env.VERCEL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.VERCEL;
after(() => {
  if (originalUpstashUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalUpstashUrl;
  if (originalUpstashToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalUpstashToken;
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
});

async function call(method, route, { body = {}, query = {} } = {}) {
  const sessions = call.sessions || (call.sessions = new Map());
  call.sequence = (call.sequence || 0) + 1;
  const requestBody = { ...body };
  const requestQuery = { ...query };
  const requestHeaders = {};
  const routeParts = route.split("/");
  const roomIdFromPath = routeParts[0] === "rooms" && routeParts.length > 2 ? routeParts[1] : "";
  if (route === "rooms/join" && !requestBody.joinRequestId)
    requestBody.joinRequestId = `test-join-request-${String(call.sequence).padStart(12, "0")}`;
  if (requestBody.userId && !requestBody.sessionToken)
    requestBody.sessionToken = sessions.get(requestBody.userId) || "";
  if (requestBody.targetUserId && !requestBody.sessionToken && requestBody.userId)
    requestBody.sessionToken = sessions.get(requestBody.userId) || "";
  if (roomIdFromPath) {
    const userId = requestQuery.userId || requestBody.userId;
    if (userId) requestHeaders["x-syncplay-session"] = sessions.get(userId) || "";
  }
  if (route === "youtube/search" && requestQuery.roomId && requestQuery.userId)
    requestHeaders["x-syncplay-session"] = sessions.get(requestQuery.userId) || "";
  const headers = {};
  let statusCode = 200;
  let payload;
  const req = {
    method,
    headers: requestHeaders,
    query: { route: routeParts, ...requestQuery },
    body: requestBody,
  };
  const res = {
    setHeader(name, value) { headers[name] = value; },
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
    end() {},
  };
  await handler(req, res);
  if (payload?.userId && payload?.sessionToken) sessions.set(payload.userId, payload.sessionToken);
  if (payload?.room?.participants) {
    for (const participant of payload.room.participants)
      if (participant.sessionToken) sessions.set(participant.id, participant.sessionToken);
  }
  return { statusCode, payload, headers };
}

async function createRoom() {
  const created = await call("POST", "rooms/create", { body: { name: "Host" } });
  assert.equal(created.statusCode, 201);
  return { roomId: created.payload.room.id, hostId: created.payload.userId };
}

function playbackBody(userId, clientId, clientSequence, playback, extras = {}) {
  return {
    userId,
    clientId,
    clientSequence,
    action: "play",
    videoId: playback.videoId,
    title: "Test video",
    time: 0,
    playing: true,
    playbackRate: 1,
    sessionId: playback.sessionId,
    baseRevision: playback.revision,
    baseSessionVersion: playback.sessionVersion,
    playbackControlVersion: 0,
    ...extras,
  };
}

test("joining an active room returns its authoritative playback snapshot", async () => {
  const { roomId, hostId } = await createRoom();
  const empty = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  const initial = empty.payload.room.playback;
  const selected = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, initial, {
      action: "select",
      sessionId: "session-alpha-0001",
      videoId: "abcdefghijk",
      baseRevision: initial.revision,
      baseSessionVersion: initial.sessionVersion,
    }),
  });
  assert.equal(selected.statusCode, 200);
  assert.equal(selected.payload.playback.videoId, "abcdefghijk");
  assert.equal(selected.payload.playback.playing, true);
  assert.equal(selected.payload.playback.sessionVersion, 1);

  const joined = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  assert.equal(joined.statusCode, 200);
  assert.equal(joined.payload.room.playback.sessionId, "session-alpha-0001");
  assert.equal(joined.payload.room.playback.revision, selected.payload.playback.revision);
  assert.ok(Number.isFinite(joined.payload.serverNow));
});

test("a repeated join request reuses its guest identity and preserves the guest role", async () => {
  const { roomId, hostId } = await createRoom();
  const body = { name: "Guest", roomId, joinRequestId: "replayed-join-request-00001" };
  const [first, retry] = await Promise.all([
    call("POST", "rooms/join", { body }),
    call("POST", "rooms/join", { body }),
  ]);
  assert.equal(first.statusCode, 200);
  assert.equal(retry.statusCode, 200);
  assert.equal(first.payload.userId, retry.payload.userId);
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.equal(state.payload.room.participants.filter((person) => person.id === first.payload.userId).length, 1);
  assert.equal(state.payload.room.participants.find((person) => person.id === first.payload.userId).isHost, false);
});

test("repeating an owner room creation returns the same host session and does not duplicate membership", async () => {
  const ownerId = "stable-owner-session-for-test-0001";
  const first = await call("POST", "rooms/create", { body: { name: "Host", ownerId } });
  const retry = await call("POST", "rooms/create", { body: { name: "Host", ownerId } });
  assert.equal(first.statusCode, 201);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.payload.room.id, first.payload.room.id);
  assert.equal(retry.payload.userId, first.payload.userId);
  assert.equal(retry.payload.sessionToken, first.payload.sessionToken);
  assert.equal(retry.payload.room.participants.length, 1);
  assert.equal(retry.payload.room.participants[0].isHost, true);
});

test("a fresh join replaces obsolete pre-session guest memberships instead of duplicating them", async () => {
  const { roomId, hostId } = await createRoom();
  const legacyGuest = await call("POST", "rooms/join", { body: { name: "Legacy", roomId } });
  const storedRoom = globalThis.__syncplayRooms.get(roomId);
  delete storedRoom.participants.find((person) => person.id === legacyGuest.payload.userId).sessionToken;
  storedRoom.playbackControllers = [legacyGuest.payload.userId];

  const replacement = await call("POST", "rooms/join", { body: { name: "Legacy", roomId } });
  assert.equal(replacement.statusCode, 200);
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.equal(state.payload.room.participants.filter((person) => person.name === "Legacy").length, 1);
  assert.equal(state.payload.room.participants.find((person) => person.id === replacement.payload.userId).isHost, false);
  assert.deepEqual(state.payload.room.playbackControllers, []);
});

test("a guest can leave without removing the host or another guest", async () => {
  const { roomId, hostId } = await createRoom();
  const guestOne = await call("POST", "rooms/join", { body: { name: "One", roomId } });
  const guestTwo = await call("POST", "rooms/join", { body: { name: "Two", roomId } });
  const hostLeave = await call("POST", `rooms/${roomId}/leave`, { body: { userId: hostId } });
  assert.equal(hostLeave.statusCode, 403);
  const forgedLeave = await call("POST", `rooms/${roomId}/leave`, {
    body: { userId: guestTwo.payload.userId, sessionToken: call.sessions.get(guestOne.payload.userId) },
  });
  assert.equal(forgedLeave.statusCode, 403);
  const left = await call("POST", `rooms/${roomId}/leave`, { body: { userId: guestOne.payload.userId } });
  assert.equal(left.statusCode, 200);
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.deepEqual(state.payload.room.participants.map((person) => person.id), [hostId, guestTwo.payload.userId]);
  const messages = await call("GET", `rooms/${roomId}/messages`, { query: { userId: hostId } });
  assert.ok(messages.payload.messages.some((message) => message.kind === "system" && message.text === "One left the room."));
});

test("pagehide beacon credentials can remove a guest and publish their departure", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Beacon Guest", roomId } });
  const left = await call("POST", `rooms/${roomId}/leave`, {
    query: { userId: guest.payload.userId, sessionToken: guest.payload.sessionToken },
    body: {},
  });
  assert.equal(left.statusCode, 200);
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.deepEqual(state.payload.room.participants.map((person) => person.id), [hostId]);
  const messages = await call("GET", `rooms/${roomId}/messages`, { query: { userId: hostId } });
  assert.ok(messages.payload.messages.some((message) => message.text === "Beacon Guest left the room."));
});

test("only the host can kick a guest, and a kicked session cannot reconnect", async () => {
  const { roomId, hostId } = await createRoom();
  const target = await call("POST", "rooms/join", { body: { name: "Target", roomId } });
  const otherGuest = await call("POST", "rooms/join", { body: { name: "Other", roomId } });
  const stored = globalThis.__syncplayRooms.get(roomId);
  stored.participants.find((person) => person.id === target.payload.userId).flagged = true;

  const guestKick = await call("POST", `rooms/${roomId}/kick`, {
    body: { userId: otherGuest.payload.userId, targetUserId: target.payload.userId },
  });
  assert.equal(guestKick.statusCode, 403);
  const hostKick = await call("POST", `rooms/${roomId}/kick`, {
    body: { userId: hostId, targetUserId: target.payload.userId },
  });
  assert.equal(hostKick.statusCode, 200);
  assert.deepEqual(hostKick.payload.room.participants.map((person) => person.id), [hostId, otherGuest.payload.userId]);
  assert.equal(hostKick.payload.room.participants.filter((person) => person.flagged).length, 0);
  const messages = await call("GET", `rooms/${roomId}/messages`, { query: { userId: otherGuest.payload.userId } });
  assert.ok(messages.payload.messages.some((message) => message.text === "Target was removed from the room by the host."));

  const kickedState = await call("GET", `rooms/${roomId}/state`, { query: { userId: target.payload.userId } });
  assert.equal(kickedState.statusCode, 403);
  assert.equal(kickedState.payload.kicked, true);
  const reconnect = await call("POST", "rooms/reconnect", { body: { roomId, userId: target.payload.userId } });
  assert.equal(reconnect.statusCode, 403);
  const rejoin = await call("POST", "rooms/join", { body: { roomId, name: "Target" } });
  assert.equal(rejoin.statusCode, 200);
  assert.notEqual(rejoin.payload.userId, target.payload.userId);
});

test("the host cannot kick themselves and kicking an active controller restores host playback control", async () => {
  const { roomId, hostId } = await createRoom();
  const target = await call("POST", "rooms/join", { body: { name: "Controller", roomId } });
  const selfKick = await call("POST", `rooms/${roomId}/kick`, { body: { userId: hostId, targetUserId: hostId } });
  assert.equal(selfKick.statusCode, 400);
  await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: target.payload.userId, baseControlVersion: 0 },
  });
  const kicked = await call("POST", `rooms/${roomId}/kick`, {
    body: { userId: hostId, targetUserId: target.payload.userId },
  });
  assert.equal(kicked.statusCode, 200);
  assert.equal(kicked.payload.room.activePlaybackControllerId, hostId);
  assert.equal(kicked.payload.room.playbackControlVersion, 2);
});

test("only the host can atomically end a room and ended rooms reject join, reconnect, and playback", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const control = await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: guest.payload.userId, baseControlVersion: 0 },
  });
  assert.equal(control.statusCode, 200);
  const denied = await call("POST", `rooms/${roomId}/end`, { body: { userId: guest.payload.userId } });
  assert.equal(denied.statusCode, 403);

  const ended = await call("POST", `rooms/${roomId}/end`, { body: { userId: hostId } });
  assert.equal(ended.statusCode, 200);
  const repeated = await call("POST", `rooms/${roomId}/end`, { body: { userId: hostId } });
  assert.equal(repeated.statusCode, 200);
  assert.equal(repeated.payload.ended, true);
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: guest.payload.userId } });
  assert.equal(state.payload.room.status, "ended");
  assert.equal(state.payload.room.participants.length, 0);
  assert.equal(state.payload.room.playback.playing, false);
  assert.equal((await call("POST", "rooms/join", { body: { name: "New", roomId } })).statusCode, 410);
  assert.equal((await call("POST", "rooms/reconnect", { body: { roomId, userId: guest.payload.userId } })).statusCode, 410);
  assert.equal((await call("POST", `rooms/${roomId}/playback`, { body: { userId: hostId, action: "play" } })).statusCode, 410);
});

test("Upstash room creation and termination atomically persist ownership and an ended tombstone", async () => {
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const previousFetch = globalThis.fetch;
  const redisData = new Map();
  process.env.UPSTASH_REDIS_REST_URL = "https://redis-room-lifecycle.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  globalThis.fetch = async (_url, options) => {
    const command = JSON.parse(options.body);
    let result = null;
    if (command[0] === "GET") {
      result = redisData.get(command[1]) || null;
    } else if (command[0] === "SET") {
      const [, key, value, ...optionsList] = command;
      if (optionsList.includes("NX") && redisData.has(key)) result = null;
      else { redisData.set(key, value); result = "OK"; }
    } else if (command[0] === "EVAL" && command[1].includes("exists")) {
      const count = Number(command[2]);
      const [roomKey, ownerKey] = command.slice(3, 3 + count);
      const args = command.slice(3 + count);
      if (redisData.has(roomKey)) result = 0;
      else {
        redisData.set(roomKey, args[0]);
        if (count === 2) redisData.set(ownerKey, args[2]);
        result = 1;
      }
    } else if (command[0] === "EVAL" && command[1].includes("local valid = false")) {
      const count = Number(command[2]);
      const [roomKey, endedKey] = command.slice(3, 3 + count);
      const [hostId, ownerId, roomJson, _ttl, tombstone, token] = command.slice(3 + count);
      const current = JSON.parse(redisData.get(roomKey) || "null");
      if (!current || current.hostId !== hostId) result = 0;
      else if (current.status === "ended") result = 2;
      else if (current.ownerId && current.ownerId !== ownerId) result = 0;
      else if (!current.participants.some((person) => person.id === hostId && person.sessionToken === token)) result = 0;
      else {
        redisData.set(roomKey, roomJson);
        redisData.set(endedKey, tombstone);
        result = 1;
      }
    } else if (command[0] === "EVAL" && command[1].includes("redis.call('del'")) {
      redisData.delete(command[3]);
      result = 1;
    } else {
      throw new Error(`Unexpected mocked Redis command: ${command[0]}`);
    }
    return { ok: true, json: async () => ({ result }) };
  };
  try {
    const created = await call("POST", "rooms/create", {
      body: { name: "Host", ownerId: "stable-owner-identity-123456" },
    });
    assert.equal(created.statusCode, 201);
    const roomKey = `syncplay:room:${created.payload.room.id}`;
    const ownerKey = "syncplay:owner:stable-owner-identity-123456";
    assert.ok(redisData.has(roomKey));
    assert.equal(JSON.parse(redisData.get(ownerKey)).userId, created.payload.userId);

    const ended = await call("POST", `rooms/${created.payload.room.id}/end`, {
      body: { userId: created.payload.userId, ownerId: "stable-owner-identity-123456" },
    });
    assert.equal(ended.statusCode, 200);
    assert.equal(JSON.parse(redisData.get(roomKey)).status, "ended");
    assert.ok(redisData.has(`syncplay:ended:${created.payload.room.id}`));
    assert.equal((await call("POST", "rooms/join", {
      body: { roomId: created.payload.room.id, name: "Late guest" },
    })).statusCode, 410);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  }
});

test("reconnect requires the original member session and does not add a second member", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const denied = await call("POST", "rooms/reconnect", { body: { roomId, userId: guest.payload.userId, sessionToken: "forged-session-token" } });
  assert.equal(denied.statusCode, 403);
  const reconnected = await call("POST", "rooms/reconnect", { body: { roomId, userId: guest.payload.userId } });
  assert.equal(reconnected.statusCode, 200);
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.equal(state.payload.room.participants.filter((person) => person.id === guest.payload.userId).length, 1);
  assert.equal(state.payload.room.participants.find((person) => person.id === hostId).isHost, true);
});

test("the private owner mapping restores a legacy host identity without promoting the guest", async () => {
  const ownerId = "legacy-owner-session-for-test-0002";
  const created = await call("POST", "rooms/create", { body: { name: "Original host", ownerId } });
  const roomId = created.payload.room.id;
  const guest = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const storedRoom = globalThis.__syncplayRooms.get(roomId);
  storedRoom.participants = storedRoom.participants.filter((person) => person.id !== created.payload.userId);
  storedRoom.hostId = guest.payload.userId;
  storedRoom.participants[0].isHost = true;

  const restored = await call("POST", "rooms/reconnect", {
    body: { roomId, userId: created.payload.userId, ownerId, sessionToken: "legacy-session-missing" },
  });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.payload.room.hostId, created.payload.userId);
  assert.equal(restored.payload.room.participants.find((person) => person.id === created.payload.userId).isHost, true);
  assert.equal(restored.payload.room.participants.find((person) => person.id === guest.payload.userId).isHost, false);
  assert.equal(restored.payload.sessionToken.length, 64);
});

test("members joining or reconnecting after video changes receive the newest session", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const initial = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  const first = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, initial, {
      action: "select", videoId: "abcdefghijk", sessionId: "session-alpha-0001",
    }),
  });
  const second = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 2, first.payload.playback, {
      action: "select", videoId: "zyxwvutsrqp", sessionId: "session-bravo-0002",
    }),
  });
  const guestSnapshot = await call("GET", `rooms/${roomId}/state`, { query: { userId: guest.payload.userId } });
  assert.equal(guestSnapshot.payload.room.playback.sessionId, second.payload.playback.sessionId);
  assert.equal(guestSnapshot.payload.room.playback.videoId, "zyxwvutsrqp");

  const reconnected = await call("POST", "rooms/reconnect", {
    body: { name: "Guest", roomId, userId: guest.payload.userId },
  });
  assert.equal(reconnected.payload.room.playback.revision, second.payload.playback.revision);
  assert.equal(reconnected.payload.room.playback.sessionId, "session-bravo-0002");
});

test("authorized playback changes advance the server revision and reject stale sessions and commands", async () => {
  const { roomId, hostId } = await createRoom();
  const initialResponse = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  const initial = initialResponse.payload.room.playback;
  const selected = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, initial, {
      action: "select", videoId: "abcdefghijk", sessionId: "session-alpha-0001",
    }),
  });
  const active = selected.payload.playback;

  const paused = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 2, active, {
      action: "pause", playing: false, time: 15.25,
    }),
  });
  assert.equal(paused.statusCode, 200);
  assert.equal(paused.payload.playback.playing, false);
  assert.equal(paused.payload.playback.time, 15.25);
  assert.equal(paused.payload.playback.revision, active.revision + 1);
  assert.equal(paused.payload.playback.lastAction, "pause");

  const sought = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 3, paused.payload.playback, {
      action: "seek", playing: false, time: 7.5,
    }),
  });
  assert.equal(sought.statusCode, 200);
  assert.equal(sought.payload.playback.lastAction, "seek");
  assert.equal(sought.payload.playback.time, 7.5);

  const outOfOrder = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, active, { action: "play" }),
  });
  assert.equal(outOfOrder.statusCode, 409);

  const delayedSameVideoAction = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-other-device", 1, active, {
      action: "play", playing: true, videoId: "abcdefghijk",
    }),
  });
  assert.equal(delayedSameVideoAction.statusCode, 409);
  assert.equal(delayedSameVideoAction.payload.playback.playing, false);

  const staleVideoEvent = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 4, active, {
      action: "pause", playing: false, videoId: "zzzzzzzzzzz",
    }),
  });
  assert.equal(staleVideoEvent.statusCode, 409);
  assert.equal(staleVideoEvent.payload.playback.videoId, "abcdefghijk");

  const latest = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.equal(latest.payload.room.playback.revision, sought.payload.playback.revision);
  assert.equal(latest.payload.room.playback.lastAction, "seek");
});

test("a new video session invalidates delayed actions from the previous video", async () => {
  const { roomId, hostId } = await createRoom();
  const initial = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  const first = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, initial, {
      action: "select", videoId: "abcdefghijk", sessionId: "session-alpha-0001",
    }),
  });
  const firstState = first.payload.playback;
  assert.equal(firstState.lastAction, "select");
  const second = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 2, firstState, {
      action: "select", videoId: "zyxwvutsrqp", sessionId: "session-bravo-0002",
    }),
  });
  assert.equal(second.statusCode, 200);
  assert.equal(second.payload.playback.videoId, "zyxwvutsrqp");
  assert.equal(second.payload.playback.lastAction, "select");
  assert.equal(second.payload.playback.sessionVersion, firstState.sessionVersion + 1);

  const delayedOldPause = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 3, firstState, {
      action: "pause", videoId: "abcdefghijk", playing: false,
    }),
  });
  assert.equal(delayedOldPause.statusCode, 409);
  const finalState = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  assert.equal(finalState.videoId, "zyxwvutsrqp");
  assert.equal(finalState.sessionId, "session-bravo-0002");
});

test("playback control is exclusive, protects search, and supports explicit host reclaim", async () => {
  const { roomId, hostId } = await createRoom();
  const joined = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const listener = await call("POST", "rooms/join", { body: { name: "Listener", roomId } });
  const guestId = joined.payload.userId;
  const initial = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room;
  assert.equal(initial.activePlaybackControllerId, hostId);
  assert.equal(initial.playbackControlVersion, 0);
  const initialHostSearch = await call("GET", "youtube/search", { query: {
    roomId, userId: hostId, q: "test", playbackControlVersion: 0,
  } });
  assert.equal(initialHostSearch.statusCode, 503); // Host passed authorization; the test environment has no YouTube API key.
  const transfer = await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: guestId, baseControlVersion: 0 },
  });
  assert.equal(transfer.statusCode, 200);
  assert.equal(transfer.payload.activePlaybackControllerId, guestId);
  assert.equal(transfer.payload.playbackControlVersion, 1);
  assert.equal((await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.participants.find((person) => person.id === guestId).isHost, false);
  const hostSearch = await call("GET", "youtube/search", { query: {
    roomId, userId: hostId, q: "test", playbackControlVersion: 1,
  } });
  assert.equal(hostSearch.statusCode, 403);
  const guestSearch = await call("GET", "youtube/search", { query: {
    roomId, userId: guestId, q: "test", playbackControlVersion: 1,
  } });
  assert.equal(guestSearch.statusCode, 503); // Authorized; this test environment has no YouTube API key.
  const otherGuestSearch = await call("GET", "youtube/search", { query: {
    roomId, userId: listener.payload.userId, q: "test", playbackControlVersion: 1,
  } });
  assert.equal(otherGuestSearch.statusCode, 403);
  const state = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  const guestPlay = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(guestId, "guest-tab-identity", 1, state, {
      action: "select", videoId: "abcdefghijk", sessionId: "session-guest-0001",
      playbackControlVersion: 1,
    }),
  });
  assert.equal(guestPlay.statusCode, 200);
  const hostPause = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, guestPlay.payload.playback, {
      action: "pause", playing: false, playbackControlVersion: 1,
    }),
  });
  assert.equal(hostPause.statusCode, 403);
  const listenerPlay = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(listener.payload.userId, "listener-tab-identity", 1, guestPlay.payload.playback, {
      action: "pause", playing: false, playbackControlVersion: 1,
    }),
  });
  assert.equal(listenerPlay.statusCode, 403);
  const listenerSeek = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(listener.payload.userId, "listener-tab-identity", 2, guestPlay.payload.playback, {
      action: "seek", time: 30, playing: true, playbackControlVersion: 1,
    }),
  });
  assert.equal(listenerSeek.statusCode, 403);
  const staleGuestPlay = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(guestId, "guest-tab-identity", 2, guestPlay.payload.playback, {
      action: "pause", playing: false, playbackControlVersion: 0,
    }),
  });
  assert.equal(staleGuestPlay.statusCode, 409);
  const reclaimed = await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: hostId, baseControlVersion: 1 },
  });
  assert.equal(reclaimed.statusCode, 200);
  assert.equal(reclaimed.payload.activePlaybackControllerId, hostId);
  assert.equal(reclaimed.payload.playbackControlVersion, 2);
  const hostCanControlAgain = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, guestPlay.payload.playback, {
      action: "pause", playing: false, playbackControlVersion: 2,
    }),
  });
  assert.equal(hostCanControlAgain.statusCode, 200);
  const roles = await call("GET", `rooms/${roomId}/state`, { query: { userId: guestId } });
  assert.equal(roles.payload.room.participants.find((person) => person.id === guestId).isHost, false);
});

test("only the active controller can change video when host and guest race", async () => {
  const { roomId, hostId } = await createRoom();
  const joined = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const guestId = joined.payload.userId;
  await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: guestId, baseControlVersion: 0 },
  });
  const initial = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  const [hostSelect, guestSelect] = await Promise.all([
    call("POST", `rooms/${roomId}/playback`, {
      body: playbackBody(hostId, "host-tab-identity", 1, initial, {
        action: "select", videoId: "abcdefghijk", sessionId: "session-host-0001",
      }),
    }),
    call("POST", `rooms/${roomId}/playback`, {
      body: playbackBody(guestId, "guest-tab-identity", 1, initial, {
        action: "select", videoId: "zyxwvutsrqp", sessionId: "session-guest-0001",
        playbackControlVersion: 1,
      }),
    }),
  ]);
  assert.equal(hostSelect.statusCode, 409);
  assert.equal(guestSelect.statusCode, 200);
  const latest = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  assert.ok(["abcdefghijk", "zyxwvutsrqp"].includes(latest.videoId));
  assert.equal(latest.revision, 1);
});

test("simultaneous controller transfers use the version to elect one exclusive controller", async () => {
  const { roomId, hostId } = await createRoom();
  const guestA = await call("POST", "rooms/join", { body: { name: "A", roomId } });
  const guestB = await call("POST", "rooms/join", { body: { name: "B", roomId } });
  const transfers = await Promise.all([
    call("POST", `rooms/${roomId}/controllers`, { body: { userId: hostId, targetUserId: guestA.payload.userId, baseControlVersion: 0 } }),
    call("POST", `rooms/${roomId}/controllers`, { body: { userId: hostId, targetUserId: guestB.payload.userId, baseControlVersion: 0 } }),
  ]);
  assert.deepEqual(transfers.map((response) => response.statusCode).sort(), [200, 409]);
  const room = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room;
  assert.equal(room.playbackControlVersion, 1);
  assert.ok([guestA.payload.userId, guestB.payload.userId].includes(room.activePlaybackControllerId));
  assert.equal(room.playbackControllers.length, 1);
});

test("leaving playback controller returns exclusive control to the host", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  await call("POST", `rooms/${roomId}/controllers`, { body: { userId: hostId, targetUserId: guest.payload.userId, baseControlVersion: 0 } });
  const left = await call("POST", `rooms/${roomId}/leave`, { body: { userId: guest.payload.userId } });
  assert.equal(left.statusCode, 200);
  const room = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room;
  assert.equal(room.activePlaybackControllerId, hostId);
  assert.equal(room.playbackControlVersion, 2);
  assert.deepEqual(room.playbackControllers, []);
});

test("a stale delegated controller returns to the host after presence timeout", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  await call("POST", `rooms/${roomId}/controllers`, { body: { userId: hostId, targetUserId: guest.payload.userId, baseControlVersion: 0 } });
  const storedRoom = globalThis.__syncplayRooms.get(roomId);
  storedRoom.participants.forEach((person) => { person.seenAt = Date.now() - 120_000; });
  const heartbeat = await call("POST", `rooms/${roomId}/heartbeat`, { body: { userId: hostId } });
  assert.equal(heartbeat.statusCode, 200);
  const room = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room;
  assert.equal(room.activePlaybackControllerId, hostId);
  assert.equal(room.playbackControlVersion, 2);
  const guestAction = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(guest.payload.userId, "guest-tab-identity", 1, room.playback, { playbackControlVersion: 1 }),
  });
  assert.equal(guestAction.statusCode, 403);
  assert.equal(room.participants.some((person) => person.id === hostId), true);
});

test("presence grace marks a guest away, then restores Online on heartbeat without duplicating them", async () => {
  const { roomId, hostId } = await createRoom();
  const guest = await call("POST", "rooms/join", { body: { name: "Returning Guest", roomId } });
  const storedRoom = globalThis.__syncplayRooms.get(roomId);
  storedRoom.participants.find((person) => person.id === guest.payload.userId).seenAt = Date.now() - 45_000;
  const away = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  const awayMember = away.payload.room.participants.find((person) => person.id === guest.payload.userId);
  assert.equal(awayMember.online, false);
  const heartbeat = await call("POST", `rooms/${roomId}/heartbeat`, { body: { userId: guest.payload.userId } });
  assert.equal(heartbeat.statusCode, 200);
  const returned = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.equal(returned.payload.room.participants.filter((person) => person.id === guest.payload.userId).length, 1);
  assert.equal(returned.payload.room.participants.find((person) => person.id === guest.payload.userId).online, true);
});

test("heartbeat expiry removes simultaneous stale guests, announces each, and preserves the disconnected host", async () => {
  const { roomId, hostId } = await createRoom();
  const guestOne = await call("POST", "rooms/join", { body: { name: "Expired One", roomId } });
  const guestTwo = await call("POST", "rooms/join", { body: { name: "Expired Two", roomId } });
  const watcher = await call("POST", "rooms/join", { body: { name: "Watcher", roomId } });
  const storedRoom = globalThis.__syncplayRooms.get(roomId);
  storedRoom.participants.find((person) => person.id === guestOne.payload.userId).seenAt = Date.now() - 120_000;
  storedRoom.participants.find((person) => person.id === guestTwo.payload.userId).seenAt = Date.now() - 120_000;
  storedRoom.participants.find((person) => person.id === hostId).seenAt = Date.now() - 120_000;
  const state = await call("GET", `rooms/${roomId}/state`, { query: { userId: watcher.payload.userId } });
  assert.deepEqual(state.payload.room.participants.map((person) => person.id), [hostId, watcher.payload.userId]);
  assert.equal(state.payload.room.participants.find((person) => person.id === hostId).online, false);
  const messages = await call("GET", `rooms/${roomId}/messages`, { query: { userId: watcher.payload.userId } });
  assert.ok(messages.payload.messages.some((message) => message.text === "Expired One left the room."));
  assert.ok(messages.payload.messages.some((message) => message.text === "Expired Two left the room."));

  const restored = await call("POST", "rooms/reconnect", { body: { roomId, userId: guestOne.payload.userId } });
  assert.equal(restored.statusCode, 200);
  const afterReturn = await call("GET", `rooms/${roomId}/state`, { query: { userId: watcher.payload.userId } });
  assert.equal(afterReturn.payload.room.participants.filter((person) => person.id === guestOne.payload.userId).length, 1);
  assert.equal(afterReturn.payload.room.participants.find((person) => person.id === guestOne.payload.userId).isHost, false);
});

test("Upstash playback compare-and-write commits only one command at a revision", async () => {
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const previousFetch = globalThis.fetch;
  const redisData = new Map();
  const redisPlaybackKey = "syncplay:room:atomic-test";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  redisData.set(redisPlaybackKey, JSON.stringify({ playback: { revision: 4 } }));
  globalThis.fetch = async (_url, options) => {
    const [command, script, _keys, key, expectedRevision, expectedControlVersion, roomJson] = JSON.parse(options.body);
    let result;
    if (command === "EVAL" && script.includes("local raw =")) {
      assert.match(script, /type\(room\.playback\) == 'table'/);
      const current = JSON.parse(redisData.get(key) || "null");
      if (!current || current.status === "ended" || Number(current.playback?.revision || 0) !== Number(expectedRevision) || Number(current.playbackControlVersion || 0) !== Number(expectedControlVersion)) result = 0;
      else {
        redisData.set(key, roomJson);
        result = 1;
      }
    } else {
      throw new Error(`Unexpected mocked Redis command: ${command}`);
    }
    return { ok: true, json: async () => ({ result }) };
  };
  try {
    const candidateA = { id: "atomic-test", playback: { revision: 5, videoId: "abcdefghijk" } };
    const candidateB = { id: "atomic-test", playback: { revision: 5, videoId: "zyxwvutsrqp" } };
    const results = await Promise.all([
      writePlaybackRoom(candidateA, 4),
      writePlaybackRoom(candidateB, 4),
    ]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(JSON.parse(redisData.get(redisPlaybackKey)).playback.revision, 5);
    redisData.set(redisPlaybackKey, JSON.stringify({ status: "ended", playbackControlVersion: 0, playback: { revision: 5 } }));
    assert.equal(await writePlaybackRoom({ id: "atomic-test", playbackControlVersion: 0, playback: { revision: 6 } }, 5), false);
    assert.equal(JSON.parse(redisData.get(redisPlaybackKey)).status, "ended");
    const legacyKey = "syncplay:room:legacy-null-playback";
    redisData.set(legacyKey, JSON.stringify({ playback: null }));
    assert.equal(await writePlaybackRoom({
      id: "legacy-null-playback",
      playback: { revision: 1, videoId: "abcdefghijk" },
    }, 0), true);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  }
});

test("Upstash control transfer compare-and-write preserves newer playback revisions", async () => {
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const previousFetch = globalThis.fetch;
  const redisData = new Map();
  const key = "syncplay:room:control-atomic-test";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis-control.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  redisData.set(key, JSON.stringify({ playbackControlVersion: 3, playback: { revision: 8 }, hostId: "h" }));
  globalThis.fetch = async (_url, options) => {
    const [command, script, _keys, redisKey, expectedVersion, expectedRevision, roomJson] = JSON.parse(options.body);
    assert.equal(command, "EVAL");
    assert.match(script, /revision ~= tonumber\(ARGV\[2\]\)/);
    assert.match(script, /current\.status == 'ended'/);
    const current = JSON.parse(redisData.get(redisKey) || "null");
    const result = !current || current.status === "ended" || current.playbackControlVersion !== Number(expectedVersion) || current.playback.revision !== Number(expectedRevision)
      ? 0
      : (redisData.set(redisKey, roomJson), 1);
    return { ok: true, json: async () => ({ result }) };
  };
  try {
    const staleTransfer = { id: "control-atomic-test", playbackControlVersion: 4, hostId: "h", activePlaybackControllerId: "g", playback: { revision: 7, videoId: "abcdefghijk" } };
    assert.equal(await writeControlRoom(staleTransfer, 3, 7), false);
    assert.equal(JSON.parse(redisData.get(key)).playback.revision, 8);
    const validTransfer = { ...staleTransfer, playback: { revision: 8, videoId: "abcdefghijk" } };
    assert.equal(await writeControlRoom(validTransfer, 3, 8), true);
    const saved = JSON.parse(redisData.get(key));
    assert.equal(saved.playbackControlVersion, 4);
    assert.equal(saved.playback.revision, 8);
    saved.status = "ended";
    redisData.set(key, JSON.stringify(saved));
    assert.equal(await writeControlRoom({ ...validTransfer, playbackControlVersion: 5 }, 4, 8), false);
    assert.equal(JSON.parse(redisData.get(key)).status, "ended");
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  }
});

test("a missing Redis key does not fall back to a stale warm-instance room", async () => {
  const { roomId, hostId } = await createRoom();
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  globalThis.fetch = async (_url, options) => {
    const [command] = JSON.parse(options.body);
    return { ok: true, json: async () => ({ result: command === "SET" ? "OK" : command === "EVAL" ? 1 : null }) };
  };
  try {
    const response = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
    assert.equal(response.statusCode, 404);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  }
});
