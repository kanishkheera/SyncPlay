import test from "node:test";
import assert from "node:assert/strict";
import {
  DRIFT_CORRECTION_THRESHOLD_SECONDS,
  PLAYER_STATE,
  isSeekDiscontinuity,
  observePlaybackDrift,
  playbackPositionAt,
  planPlaybackSync,
} from "../src/lib/playbackSync.js";

const basePlayback = {
  videoId: "abcdefghijk",
  title: "Video",
  time: 20,
  playing: true,
  playbackRate: 1,
  updatedAt: 10_000,
  sessionId: "session-one",
  sessionVersion: 1,
  revision: 1,
};

function local(overrides = {}) {
  return {
    videoId: basePlayback.videoId,
    sessionId: basePlayback.sessionId,
    playerState: PLAYER_STATE.PLAYING,
    currentTime: 21,
    playbackRate: 1,
    ...overrides,
  };
}

test("server timestamps extrapolate position using playback speed and freeze while paused", () => {
  assert.equal(playbackPositionAt(basePlayback, 12_000), 22);
  assert.equal(playbackPositionAt({ ...basePlayback, playbackRate: 1.5 }, 12_000), 23);
  assert.equal(playbackPositionAt({ ...basePlayback, playing: false }, 12_000), 20);
});

test("host and guests receive matching load, play, pause, and seek plans", () => {
  const changed = { ...basePlayback, videoId: "zyxwvutsrqp", sessionId: "session-two", sessionVersion: 2 };
  const load = planPlaybackSync({ playback: changed, local: local(), serverNow: 10_000, now: 10_000 });
  assert.equal(load[0].type, "load");
  assert.equal(load[0].videoId, "zyxwvutsrqp");
  assert.deepEqual(planPlaybackSync({
    playback: basePlayback,
    local: local({ playerState: PLAYER_STATE.PAUSED }),
    serverNow: 10_000,
    now: 10_000,
  }).map(({ type }) => type), ["play"]);
  assert.deepEqual(planPlaybackSync({
    playback: { ...basePlayback, playing: false },
    local: local(),
    serverNow: 10_000,
    now: 10_000,
  }).map(({ type }) => type), ["pause"]);
  const target = playbackPositionAt(basePlayback, 15_000);
  const seek = planPlaybackSync({
    playback: basePlayback,
    local: local({ currentTime: target - DRIFT_CORRECTION_THRESHOLD_SECONDS - 1 }),
    serverNow: 15_000,
    now: 15_000,
    lastDriftCorrectionAt: 0,
    driftCorrectionConfirmed: true,
  });
  assert.equal(seek[0].type, "seek");
  assert.equal(seek[0].seconds, target);
});

test("only sustained follower drift is corrected; the active controller never chases its own clock", () => {
  const followerLocal = local({ currentTime: 17 });
  const first = observePlaybackDrift({
    playback: basePlayback,
    local: followerLocal,
    serverNow: 10_000,
    now: 10_000,
  });
  assert.equal(first.confirmed, false);
  const second = observePlaybackDrift({
    playback: basePlayback,
    local: followerLocal,
    serverNow: 10_000,
    now: 11_000,
    candidate: first.candidate,
  });
  assert.equal(second.confirmed, false);
  const third = observePlaybackDrift({
    playback: basePlayback,
    local: followerLocal,
    serverNow: 10_000,
    now: 12_100,
    candidate: second.candidate,
  });
  assert.equal(third.confirmed, true);

  assert.equal(planPlaybackSync({
    playback: basePlayback,
    local: followerLocal,
    serverNow: 10_000,
    now: 12_100,
    driftCorrectionConfirmed: third.confirmed,
  })[0].type, "seek");

  assert.deepEqual(planPlaybackSync({
    playback: basePlayback,
    local: followerLocal,
    serverNow: 10_000,
    now: 12_100,
    driftCorrectionConfirmed: third.confirmed,
    canCorrectDrift: false,
  }), []);
});

test("ten minutes of alternating clock and polling jitter does not cause recurring seeks", () => {
  const start = 100_000;
  const playback = { ...basePlayback, time: 40, updatedAt: start };
  let candidate = null;
  let corrections = 0;
  let lastCorrectionAt = 0;

  for (let elapsedMs = 0; elapsedMs <= 10 * 60 * 1000; elapsedMs += 750) {
    const trueServerNow = start + elapsedMs;
    const localState = local({
      currentTime: 40 + elapsedMs / 1000,
    });
    // Deliberately model a noisy request-midpoint clock estimate. Real clients
    // use the filtered estimator, so this is a tougher case than normal use.
    const estimatedServerNow = trueServerNow + (Math.floor(elapsedMs / 750) % 2 ? 2600 : -2600);
    const observation = observePlaybackDrift({
      playback,
      local: localState,
      serverNow: estimatedServerNow,
      now: trueServerNow,
      candidate,
    });
    candidate = observation.candidate;
    const commands = planPlaybackSync({
      playback,
      local: localState,
      serverNow: estimatedServerNow,
      now: trueServerNow,
      lastDriftCorrectionAt: lastCorrectionAt,
      driftCorrectionConfirmed: observation.confirmed,
    });
    if (commands.some((command) => command.type === "seek")) {
      corrections += 1;
      lastCorrectionAt = trueServerNow;
    }
  }

  assert.equal(corrections, 0);
});

test("buffering stalls do not look like seeks, while forward and backward seeks do", () => {
  assert.equal(isSeekDiscontinuity(0, 1.5), false);
  assert.equal(isSeekDiscontinuity(-0.5, 1), false);
  assert.equal(isSeekDiscontinuity(5, 1), true);
  assert.equal(isSeekDiscontinuity(-2, 1), true);
});

test("buffering never becomes a pause and small drift does not interrupt playback", () => {
  assert.deepEqual(planPlaybackSync({
    playback: basePlayback,
    local: local({ playerState: PLAYER_STATE.BUFFERING, currentTime: 2 }),
    serverNow: 20_000,
    now: 20_000,
  }), []);
  assert.deepEqual(planPlaybackSync({
    playback: basePlayback,
    local: local({ currentTime: 20.5 }),
    serverNow: 10_500,
    now: 10_500,
  }), []);
});

test("playback speed differences are corrected without restarting the video", () => {
  assert.deepEqual(planPlaybackSync({
    playback: { ...basePlayback, playbackRate: 1.5 },
    local: local({ playbackRate: 1 }),
    serverNow: 10_000,
    now: 10_000,
  }), [{ type: "rate", playbackRate: 1.5 }]);
});

test("a paused new session cues the selected video and ended clients rejoin active playback", () => {
  const paused = { ...basePlayback, playing: false, sessionId: "session-paused" };
  assert.equal(planPlaybackSync({
    playback: paused,
    local: local(),
    serverNow: 10_000,
    now: 10_000,
  })[0].type, "cue");
  assert.deepEqual(planPlaybackSync({
    playback: basePlayback,
    local: local({ playerState: PLAYER_STATE.ENDED, currentTime: 0 }),
    serverNow: 10_000,
    now: 10_000,
  }).map(({ type }) => type), ["seek", "play"]);
});
