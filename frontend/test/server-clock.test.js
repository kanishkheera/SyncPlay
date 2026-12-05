import test from "node:test";
import assert from "node:assert/strict";
import { updateServerClockEstimate } from "../src/lib/serverClock.js";

test("server clock estimate ignores high-latency offset outliers", () => {
  let samples = [];
  let estimate = updateServerClockEstimate(samples, {
    startedAt: 1000,
    receivedAt: 1100,
    serverNow: 1600,
  });
  samples = estimate.samples;
  assert.equal(estimate.offset, 550);

  estimate = updateServerClockEstimate(samples, {
    startedAt: 2000,
    receivedAt: 2800,
    serverNow: 2700,
  });
  samples = estimate.samples;
  assert.equal(estimate.offset, 550);

  estimate = updateServerClockEstimate(samples, {
    startedAt: 3000,
    receivedAt: 3100,
    serverNow: 3600,
  });
  assert.equal(estimate.offset, 550);
});

test("clock estimate updates after multiple low-latency samples confirm an offset change", () => {
  let samples = [];
  for (const startedAt of [1000, 2000, 3000]) {
    const estimate = updateServerClockEstimate(samples, {
      startedAt,
      receivedAt: startedAt + 100,
      serverNow: startedAt + 600,
    });
    samples = estimate.samples;
    assert.equal(estimate.offset, 550);
  }
  for (const startedAt of [4000, 5000]) {
    const estimate = updateServerClockEstimate(samples, {
      startedAt,
      receivedAt: startedAt + 100,
      serverNow: startedAt + 800,
    });
    samples = estimate.samples;
    if (startedAt === 4000) assert.equal(estimate.offset, 550);
    if (startedAt === 5000) assert.equal(estimate.offset, 750);
  }
});
