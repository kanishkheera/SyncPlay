export const PLAYER_STATE = Object.freeze({
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
});

export const DRIFT_CORRECTION_THRESHOLD_SECONDS = 2.25;
export const DRIFT_CORRECTION_COOLDOWN_MS = 4000;
export const DRIFT_CONFIRMATION_MS = 2000;
export const SEEK_DISCONTINUITY_SECONDS = 2.5;

/** Distinguish an actual seek from a playback stall that merely fell behind. */
export function isSeekDiscontinuity(actualAdvance, expectedAdvance) {
  const unexpectedForwardJump = actualAdvance - expectedAdvance > SEEK_DISCONTINUITY_SECONDS;
  const actualBackwardJump = actualAdvance < -1.25;
  return unexpectedForwardJump || actualBackwardJump;
}

export function playbackPositionAt(playback, serverNow) {
  if (!playback?.videoId) return 0;
  const elapsed = playback.playing
    ? Math.max(0, (serverNow - Number(playback.updatedAt || serverNow)) / 1000)
    : 0;
  return Math.max(0, Number(playback.time) || 0) + elapsed * (Number(playback.playbackRate) || 1);
}

export function observePlaybackDrift({
  playback,
  local,
  serverNow,
  now,
  candidate = null,
  canCorrect = true,
}) {
  if (!canCorrect || ![PLAYER_STATE.PLAYING, PLAYER_STATE.PAUSED, PLAYER_STATE.CUED].includes(local.playerState)) {
    return { candidate: null, confirmed: false };
  }

  const drift = playbackPositionAt(playback, serverNow) - (Number(local.currentTime) || 0);
  if (Math.abs(drift) < DRIFT_CORRECTION_THRESHOLD_SECONDS) {
    return { candidate: null, confirmed: false };
  }

  const direction = Math.sign(drift);
  const sameObservation = candidate?.revision === playback.revision &&
    candidate?.sessionId === playback.sessionId &&
    candidate?.direction === direction &&
    now - candidate.lastObservedAt <= 1500;
  const nextCandidate = sameObservation
    ? { ...candidate, lastObservedAt: now }
    : { revision: playback.revision, sessionId: playback.sessionId, direction, startedAt: now, lastObservedAt: now };

  return {
    candidate: nextCandidate,
    confirmed: sameObservation && now - nextCandidate.startedAt >= DRIFT_CONFIRMATION_MS,
  };
}

export function planPlaybackSync({
  playback,
  local,
  serverNow,
  now = Date.now(),
  lastDriftCorrectionAt = 0,
  driftCorrectionConfirmed = false,
  canCorrectDrift = true,
}) {
  const commands = [];
  if (!playback?.videoId) {
    if (local.videoId || ![PLAYER_STATE.UNSTARTED, PLAYER_STATE.ENDED].includes(local.playerState))
      commands.push({ type: "stop" });
    return commands;
  }

  const targetTime = playbackPositionAt(playback, serverNow);
  const sessionChanged = playback.sessionId && local.sessionId !== playback.sessionId;
  if (sessionChanged || local.videoId !== playback.videoId) {
    commands.push({
      type: playback.playing ? "load" : "cue",
      videoId: playback.videoId,
      startSeconds: targetTime,
      playbackRate: Number(playback.playbackRate) || 1,
      sessionId: playback.sessionId,
    });
    return commands;
  }

  // BUFFERING is a temporary delivery state, not a user pause. Let YouTube
  // recover naturally and do not seek or publish a conflicting state.
  if (local.playerState === PLAYER_STATE.BUFFERING) return commands;

  const targetRate = Number(playback.playbackRate) || 1;
  if (Math.abs((Number(local.playbackRate) || 1) - targetRate) > 0.01)
    commands.push({ type: "rate", playbackRate: targetRate });

  if (playback.playing && local.playerState !== PLAYER_STATE.PLAYING) {
    if (local.playerState === PLAYER_STATE.ENDED)
      commands.push({ type: "seek", seconds: targetTime });
    commands.push({ type: "play" });
    return commands;
  }
  if (!playback.playing && local.playerState === PLAYER_STATE.PLAYING) {
    commands.push({ type: "pause" });
    return commands;
  }

  if ([PLAYER_STATE.PLAYING, PLAYER_STATE.PAUSED, PLAYER_STATE.CUED].includes(local.playerState)) {
    const drift = targetTime - (Number(local.currentTime) || 0);
    if (
      canCorrectDrift && driftCorrectionConfirmed &&
      Math.abs(drift) >= DRIFT_CORRECTION_THRESHOLD_SECONDS &&
      now - lastDriftCorrectionAt >= DRIFT_CORRECTION_COOLDOWN_MS
    ) commands.push({ type: "seek", seconds: targetTime });
  }
  return commands;
}
