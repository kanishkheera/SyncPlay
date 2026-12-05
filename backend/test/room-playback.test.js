import test, { after } from "node:test";
import assert from "node:assert/strict";
import handler, { writePlaybackRoom } from "../api/[...route].js";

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
  const headers = {};
  let statusCode = 200;
  let payload;
  const req = {
    method,
    headers: {},
    query: { route: route.split("/"), ...query },
    body,
  };
  const res = {
    setHeader(name, value) { headers[name] = value; },
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
    end() {},
  };
  await handler(req, res);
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

  await call("POST", `rooms/${roomId}/leave`, { body: { userId: guest.payload.userId } });
  const reconnected = await call("POST", "rooms/join", {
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
    body: playbackBody(hostId, "host-tab-identity", 3, active, {
      action: "pause", playing: false, videoId: "zzzzzzzzzzz",
    }),
  });
  assert.equal(staleVideoEvent.statusCode, 409);
  assert.equal(staleVideoEvent.payload.playback.videoId, "abcdefghijk");

  const latest = await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } });
  assert.equal(latest.payload.room.playback.revision, paused.payload.playback.revision);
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
  const second = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 2, firstState, {
      action: "select", videoId: "zyxwvutsrqp", sessionId: "session-bravo-0002",
    }),
  });
  assert.equal(second.statusCode, 200);
  assert.equal(second.payload.playback.videoId, "zyxwvutsrqp");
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

test("the host retains playback authority when a listener has delegated access", async () => {
  const { roomId, hostId } = await createRoom();
  const joined = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const guestId = joined.payload.userId;
  await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: guestId, allowed: true },
  });
  const state = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  const guestPlay = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(guestId, "guest-tab-identity", 1, state, {
      action: "select", videoId: "abcdefghijk", sessionId: "session-guest-0001",
    }),
  });
  assert.equal(guestPlay.statusCode, 200);
  const hostPause = await call("POST", `rooms/${roomId}/playback`, {
    body: playbackBody(hostId, "host-tab-identity", 1, guestPlay.payload.playback, {
      action: "pause", playing: false,
    }),
  });
  assert.equal(hostPause.statusCode, 200);
  assert.equal(hostPause.payload.playback.playing, false);
});

test("simultaneous authorized video changes cannot replace a newer committed session", async () => {
  const { roomId, hostId } = await createRoom();
  const joined = await call("POST", "rooms/join", { body: { name: "Guest", roomId } });
  const guestId = joined.payload.userId;
  await call("POST", `rooms/${roomId}/controllers`, {
    body: { userId: hostId, targetUserId: guestId, allowed: true },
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
      }),
    }),
  ]);
  assert.deepEqual([hostSelect.statusCode, guestSelect.statusCode].sort(), [200, 409]);
  const latest = (await call("GET", `rooms/${roomId}/state`, { query: { userId: hostId } })).payload.room.playback;
  assert.ok(["abcdefghijk", "zyxwvutsrqp"].includes(latest.videoId));
  assert.equal(latest.revision, 1);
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
    const [command, script, _keys, key, expectedRevision, roomJson] = JSON.parse(options.body);
    let result;
    if (command === "EVAL" && script.includes("local raw =")) {
      assert.match(script, /type\(room\.playback\) == 'table'/);
      const current = JSON.parse(redisData.get(key) || "null");
      if (!current || Number(current.playback?.revision || 0) !== Number(expectedRevision)) result = 0;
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

test("a missing Redis key does not fall back to a stale warm-instance room", async () => {
  const { roomId, hostId } = await createRoom();
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ result: null }) });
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
