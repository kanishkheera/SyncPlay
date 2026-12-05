export const PLAYER_STATE = Object.freeze({
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
});

export const DRIFT_CONFIRMATION_MS = 2000;
export const DRIFT_RATE_ACTIVATION_SECONDS = 0.75;
export const DRIFT_RATE_SETTLE_SECONDS = 0.2;
export const HARD_SEEK_DRIFT_SECONDS = 8;
export const HARD_SEEK_COOLDOWN_MS = 4000;
export const SEEK_DISCONTINUITY_SECONDS = 2.5;

/** Distinguish an actual seek from a playback stall that merely fell behind. */
export function isSeekDiscontinuity(actualAdvance, expectedAdvance) {
  const unexpectedForwardJump = actualAdvance - expectedAdvance > SEEK_DISCONTINUITY_SECONDS;
  const actualBackwardJump = actualAdvance < -1.25;
  return unexpectedForwardJump || actualBackwardJump;
}

export function shouldSuppressLoadCommand(lastLoad, sessionId, now, windowMs = 8000) {
  return lastLoad?.sessionId === sessionId && now - lastLoad.at < windowMs;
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
  if (Math.abs(drift) < DRIFT_RATE_ACTIVATION_SECONDS) {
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

export function planSmoothDriftCorrection({
  drift,
  baseRate,
  availableRates = [],
  active = false,
  confirmed = false,
  allowed = true,
}) {
  if (!allowed || (!active && !confirmed) || Math.abs(drift) <= DRIFT_RATE_SETTLE_SECONDS) {
    return { active: false, rate: baseRate, available: false };
  }

  const rates = [...new Set(availableRates.map(Number).filter((rate) => Number.isFinite(rate)))].sort((a, b) => a - b);
  const correctionRate = drift > 0
    ? rates.find((rate) => rate > baseRate + 0.01)
    : rates.filter((rate) => rate < baseRate - 0.01).at(-1);
  if (correctionRate === undefined)
    return { active: false, rate: baseRate, available: false };

  return { active: true, rate: correctionRate, available: true };
}

export function planPlaybackSync({
  playback,
  local,
  serverNow,
  now = Date.now(),
  lastDriftCorrectionAt = 0,
  driftCorrectionConfirmed = false,
  canCorrectDrift = true,
  driftCorrectionRate = null,
  smoothCorrectionAvailable = false,
  lastAppliedSeekRevision = null,
  applyExplicitSeek = true,
  isController = false,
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

  const targetRate = Number(playback.playbackRate) || 1;
  const commandedRate = driftCorrectionRate ?? targetRate;
  if (Math.abs((Number(local.playbackRate) || 1) - commandedRate) > 0.01)
    commands.push({ type: "rate", playbackRate: commandedRate });

  // BUFFERING is a temporary delivery state, not a user pause. Keep its
  // transport alone and let YouTube recover without seek corrections.
  if (local.playerState === PLAYER_STATE.BUFFERING) return commands;

  if (applyExplicitSeek && playback.lastAction === "seek" &&
      playback.revision !== lastAppliedSeekRevision &&
      [PLAYER_STATE.PLAYING, PLAYER_STATE.PAUSED, PLAYER_STATE.CUED, PLAYER_STATE.ENDED].includes(local.playerState)) {
    commands.push({ type: "seek", seconds: targetTime, reason: "controller-seek", revision: playback.revision });
    if (playback.playing && local.playerState !== PLAYER_STATE.PLAYING)
      commands.push({ type: "play" });
    return commands;
  }

  // Once the controller is on the authoritative session, its local player is
  // the source of truth. It must not chase its own polled snapshot.
  if (isController) return commands;

  if (playback.playing && local.playerState !== PLAYER_STATE.PLAYING) {
    if (local.playerState === PLAYER_STATE.ENDED)
      commands.push({ type: "seek", seconds: targetTime, reason: "ended-recovery" });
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
      canCorrectDrift && driftCorrectionConfirmed && !smoothCorrectionAvailable &&
      Math.abs(drift) >= HARD_SEEK_DRIFT_SECONDS &&
      now - lastDriftCorrectionAt >= HARD_SEEK_COOLDOWN_MS
    ) commands.push({ type: "seek", seconds: targetTime });
  }
  return commands;
}
