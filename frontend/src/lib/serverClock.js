const MAX_CLOCK_SAMPLES = 9;
const BEST_SAMPLE_COUNT = 3;

/**
 * Estimate server/client clock offset from the least delayed recent requests.
 * A midpoint estimate from one slow poll can otherwise move the playback
 * timeline forward/backward when network latency changes.
 */
export function updateServerClockEstimate(samples, { startedAt, receivedAt, serverNow }) {
  const roundTripMs = Math.max(0, receivedAt - startedAt);
  const offsetMs = serverNow - (startedAt + receivedAt) / 2;
  const nextSamples = [...samples, { offsetMs, roundTripMs }].slice(-MAX_CLOCK_SAMPLES);
  const bestOffsets = nextSamples
    .map((sample, index) => ({ ...sample, index }))
    .sort((a, b) => a.roundTripMs - b.roundTripMs || b.index - a.index)
    .slice(0, BEST_SAMPLE_COUNT)
    .map((sample) => sample.offsetMs)
    .sort((a, b) => a - b);
  const offset = bestOffsets[Math.floor(bestOffsets.length / 2)];

  return { samples: nextSamples, offset };
}
