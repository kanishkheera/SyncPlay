import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAYER_STATE,
  isSeekDiscontinuity,
  observePlaybackDrift,
  playbackPositionAt,
  planPlaybackSync,
  planSmoothDriftCorrection,
  shouldSuppressLoadCommand,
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
    local: local({ currentTime: target - 10 }),
    serverNow: 15_000,
    now: 15_000,
    lastDriftCorrectionAt: 0,
    driftCorrectionConfirmed: true,
    smoothCorrectionAvailable: false,
  });
  assert.equal(seek[0].type, "seek");
  assert.equal(seek[0].seconds, target);
});

test("an explicit controller seek is applied once per playback revision", () => {
  const seekPlayback = { ...basePlayback, time: 34, lastAction: "seek", revision: 2 };
  const localState = local({ currentTime: 31 });
  const commands = planPlaybackSync({
    playback: seekPlayback,
    local: localState,
    serverNow: 10_000,
    now: 10_000,
    lastAppliedSeekRevision: 1,
  });
  assert.deepEqual(commands, [{
    type: "seek",
    seconds: 34,
    reason: "controller-seek",
    revision: 2,
  }]);
  assert.deepEqual(planPlaybackSync({
    playback: seekPlayback,
    local: localState,
    serverNow: 10_000,
    now: 10_000,
    lastAppliedSeekRevision: 2,
  }), []);
  assert.deepEqual(planPlaybackSync({
    playback: seekPlayback,
    local: local({ playerState: PLAYER_STATE.BUFFERING, currentTime: 31 }),
    serverNow: 10_000,
    now: 10_000,
    lastAppliedSeekRevision: 1,
  }), []);
});

test("the controller's click-initiated load suppresses a duplicate 750ms sync load", () => {
  const directLoad = { sessionId: "session-two", at: 5_000 };
  assert.equal(shouldSuppressLoadCommand(directLoad, "session-two", 5_750), true);
  assert.equal(shouldSuppressLoadCommand(directLoad, "session-two", 13_001), false);
  assert.equal(shouldSuppressLoadCommand(directLoad, "session-three", 5_750), false);
});

test("the controller never follows a polled playhead or transport state on its current session", () => {
  const staleRoom = { ...basePlayback, time: 10, playing: false };
  assert.deepEqual(planPlaybackSync({
    playback: staleRoom,
    local: local({ currentTime: 35, playerState: PLAYER_STATE.PLAYING }),
    serverNow: 10_000,
    now: 10_000,
    isController: true,
    driftCorrectionConfirmed: true,
  }), []);
  assert.deepEqual(planPlaybackSync({
    playback: { ...basePlayback, playing: true },
    local: local({ currentTime: 20, playerState: PLAYER_STATE.PAUSED }),
    serverNow: 10_000,
    now: 10_000,
    isController: true,
  }), []);
});

test("only sustained follower drift is corrected; the active controller never chases its own clock", () => {
  const followerLocal = local({ currentTime: 10 });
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
  let rateCorrections = 0;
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
    if (commands.some((command) => command.type === "rate")) rateCorrections += 1;
  }

  assert.equal(corrections, 0);
  assert.equal(rateCorrections, 0);
});

test("buffering stalls do not look like seeks, while forward and backward seeks do", () => {
  assert.equal(isSeekDiscontinuity(0, 1.5), false);
  assert.equal(isSeekDiscontinuity(-0.5, 1), false);
  assert.equal(isSeekDiscontinuity(5, 1), true);
  assert.equal(isSeekDiscontinuity(-2, 1), true);
});

test("confirmed follower drift uses a supported temporary rate and restores the room rate", () => {
  assert.deepEqual(planSmoothDriftCorrection({
    drift: 1.1,
    baseRate: 1,
    availableRates: [0.5, 0.75, 1, 1.25, 1.5],
    confirmed: true,
  }), { active: true, rate: 1.25, available: true });
  assert.deepEqual(planSmoothDriftCorrection({
    drift: -0.9,
    baseRate: 1,
    availableRates: [0.5, 0.75, 1, 1.25, 1.5],
    active: true,
  }), { active: true, rate: 0.75, available: true });
  assert.deepEqual(planSmoothDriftCorrection({
    drift: 0.1,
    baseRate: 1,
    availableRates: [0.75, 1, 1.25],
    active: true,
  }), { active: false, rate: 1, available: false });

  const driftPlayback = { ...basePlayback, updatedAt: 10_000 };
  assert.deepEqual(planPlaybackSync({
    playback: driftPlayback,
    local: local({ currentTime: 10, playbackRate: 1 }),
    serverNow: 10_000,
    now: 10_000,
    driftCorrectionConfirmed: true,
    driftCorrectionRate: 1.25,
    smoothCorrectionAvailable: true,
  }), [{ type: "rate", playbackRate: 1.25 }]);
});

test("multiple guests stay on a shared timeline for fifteen simulated minutes without seek corrections", () => {
  const start = 100_000;
  const playback = { ...basePlayback, time: 30, updatedAt: start };
  const guests = [0.999, 1.001].map((clockRate) => ({
    clockRate,
    currentTime: 30,
    playbackRate: 1,
    driftCandidate: null,
    rateCorrection: null,
    lastCorrectionAt: 0,
    seeks: 0,
    rateChanges: 0,
    maxDrift: 0,
  }));

  for (let elapsedMs = 0; elapsedMs <= 15 * 60 * 1000; elapsedMs += 750) {
    const now = start + elapsedMs;
    for (const guest of guests) {
      const localState = local({ currentTime: guest.currentTime, playbackRate: guest.playbackRate });
      const estimatedServerNow = now + (Math.floor(elapsedMs / 750) % 4 - 1.5) * 30;
      const drift = playbackPositionAt(playback, estimatedServerNow) - guest.currentTime;
      guest.maxDrift = Math.max(guest.maxDrift, Math.abs(drift));
      const observation = observePlaybackDrift({
        playback,
        local: localState,
        serverNow: estimatedServerNow,
        now,
        candidate: guest.driftCandidate,
      });
      guest.driftCandidate = observation.candidate;
      const correction = planSmoothDriftCorrection({
        drift,
        baseRate: 1,
        availableRates: [0.5, 0.75, 1, 1.25, 1.5, 2],
        active: !!guest.rateCorrection,
        confirmed: observation.confirmed,
        allowed: true,
      });
      guest.rateCorrection = correction.active ? correction : null;
      const commands = planPlaybackSync({
        playback,
        local: localState,
        serverNow: estimatedServerNow,
        now,
        lastDriftCorrectionAt: guest.lastCorrectionAt,
        driftCorrectionConfirmed: observation.confirmed,
        canCorrectDrift: true,
        driftCorrectionRate: correction.active ? correction.rate : null,
        smoothCorrectionAvailable: correction.available,
      });
      for (const command of commands) {
        if (command.type === "seek") {
          guest.seeks += 1;
          guest.lastCorrectionAt = now;
        }
        if (command.type === "rate") {
          guest.playbackRate = command.playbackRate;
          guest.rateChanges += 1;
        }
      }
      guest.currentTime += 0.75 / 1000 * 1000 * guest.clockRate * guest.playbackRate;
    }
  }

  for (const guest of guests) {
    assert.equal(guest.seeks, 0);
    assert.ok(guest.rateChanges > 0, "expected smooth rate correction to run");
    assert.ok(guest.maxDrift < 2.25, `max drift was ${guest.maxDrift}s`);
  }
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
