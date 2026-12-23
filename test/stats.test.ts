import test from 'node:test';
import assert from 'node:assert/strict';
import { RttClassifier, median, mad } from '../src/stats.js';

const T0 = 1700000000000;

function feed(classifier: RttClassifier, rtt: number, count: number, startIndex = 0) {
  let out = classifier.snapshot(T0 + startIndex * 3000);
  for (let i = 0; i < count; i++) out = classifier.add(rtt, T0 + (startIndex + i) * 3000);
  return out;
}

test('median handles empty, single, odd, even, duplicates and negatives', () => {
  assert.equal(median([]), 0);
  assert.equal(median([7]), 7);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([5, 5, 5]), 5);
  assert.equal(median([-10, 0, 10]), 0);
});

test('median ignores non-finite values and does not mutate its input', () => {
  const input = [9, 1, Number.NaN, 5, Number.POSITIVE_INFINITY];
  assert.equal(median(input), 5);
  assert.deepEqual(input, [9, 1, Number.NaN, 5, Number.POSITIVE_INFINITY]);
  assert.equal(median([Number.NaN, Number.NEGATIVE_INFINITY]), 0);
});

test('mad handles empty, constant, known spread and explicit center', () => {
  assert.equal(mad([]), 0);
  assert.equal(mad([1000, 1000, 1000]), 0);
  assert.equal(mad([1, 2, 3]), 1);
  assert.equal(mad([1, 2, 9], 2), 1);
  assert.equal(mad([1, Number.NaN, 3]), 1);
  assert.equal(mad([1, 2], Number.NaN), 0);
});

test('classifier initial snapshot is calibrating with no samples', () => {
  const snap = new RttClassifier().snapshot(T0);
  assert.equal(snap.state, 'Calibrating...');
  assert.equal(snap.confidence, 0);
  assert.equal(snap.samples, 0);
  assert.equal(snap.median, 0);
  assert.equal(snap.smoothedRtt, 0);
  assert.equal(snap.accepted, false);
  assert.equal(snap.pendingState, null);
  assert.equal(snap.lastSampleAt, null);
});

test('classifier stays calibrating below minSamples and scales confidence', () => {
  const classifier = new RttClassifier(12, 300, 3);
  const out = feed(classifier, 1000, 6);
  assert.equal(out.state, 'Calibrating...');
  assert.equal(out.samples, 6);
  assert.equal(out.confidence, 23);
  assert.equal(out.median, 1000);
  assert.equal(out.accepted, true);
  assert.equal(out.lastSampleAt, T0 + 5 * 3000);
});

test('classifier needs confirmations after calibration before naming a state', () => {
  const classifier = new RttClassifier(12, 300, 3);
  const at12 = feed(classifier, 1000, 12);
  assert.equal(at12.state, 'Calibrating...');
  assert.equal(at12.pendingState, 'Online');
  const at14 = feed(classifier, 1000, 2, 12);
  assert.equal(at14.state, 'Online');
  assert.equal(at14.pendingState, null);
  assert.ok(at14.thresholdLow < at14.threshold && at14.threshold < at14.thresholdHigh);
});

test('classifier moves Online to Standby only after confirmation score is met', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  assert.equal(classifier.snapshot().state, 'Online');
  const first = classifier.add(1600, T0 + 20 * 3000);
  assert.equal(first.state, 'Online');
  assert.equal(first.pendingState, 'Standby');
  const second = classifier.add(1600, T0 + 21 * 3000);
  assert.equal(second.state, 'Online');
  assert.equal(second.pendingState, 'Standby');
  const third = classifier.add(1600, T0 + 22 * 3000);
  assert.equal(third.state, 'Standby');
  assert.equal(third.pendingState, null);
});

test('classifier returns Standby to Online on sustained low RTT', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  feed(classifier, 1600, 5, 20);
  assert.equal(classifier.snapshot().state, 'Standby');
  const out = feed(classifier, 650, 4, 25);
  assert.equal(out.state, 'Online');
});

test('classifier separates bimodal low and high RTT modes', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 60; i++) out = classifier.add(i % 2 ? 1600 : 650, T0 + i * 3000);
  assert.ok(out.threshold > 900 && out.threshold < 1150, `threshold ${out.threshold}`);
  out = feed(classifier, 650, 4, 60);
  assert.equal(out.state, 'Online');
  assert.ok(out.confidence >= 80);
  out = feed(classifier, 1600, 6, 64);
  assert.equal(out.state, 'Standby');
  assert.ok(out.confidence >= 80);
});

test('classifier rejects invalid RTT values without recording samples', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 5001]) {
    const out = classifier.add(bad, T0 + 60000);
    assert.equal(out.accepted, false);
    assert.equal(out.samples, 20);
    assert.ok(Math.abs(out.smoothedRtt - 1000) < 0.001);
  }
  assert.equal(classifier.snapshot().rejectedOutliers, 5);
});

test('classifier accepts boundary RTT values before calibration', () => {
  assert.equal(new RttClassifier().add(1, T0).accepted, true);
  const out = new RttClassifier().add(5000, T0);
  assert.equal(out.accepted, true);
  assert.equal(out.samples, 1);
  assert.equal(out.median, 5000);
});

test('classifier rejects a lone extreme outlier after calibration', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  const out = classifier.add(4900, T0 + 20 * 3000);
  assert.equal(out.accepted, false);
  assert.equal(out.rejectedOutliers, 1);
  assert.equal(out.samples, 20);
  assert.equal(out.state, 'Online');
  const next = classifier.add(1000, T0 + 21 * 3000);
  assert.equal(next.accepted, true);
  assert.equal(next.samples, 21);
});

test('classifier reseeds after a consistent outlier streak', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  let out = feed(classifier, 4900, 5, 20);
  assert.equal(out.accepted, false);
  assert.equal(out.samples, 20);
  out = classifier.add(4900, T0 + 25 * 3000);
  assert.equal(out.accepted, true);
  assert.equal(out.state, 'Calibrating...');
  assert.equal(out.samples, 6);
  assert.equal(out.median, 4900);
});

test('classifier prunes samples older than the retention window', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 12);
  const out = classifier.add(800, T0 + 46 * 60000);
  assert.equal(out.samples, 1);
  assert.equal(out.state, 'Calibrating...');
  assert.ok(Math.abs(out.smoothedRtt - 800) < 0.001);
});

test('classifier caps history at the configured window', () => {
  const classifier = new RttClassifier(4, 5, 1);
  const out = feed(classifier, 1000, 20);
  assert.equal(out.samples, 5);
});

test('classifier constructor clamps unsafe parameters', () => {
  const classifier = new RttClassifier(1, 2, 0);
  assert.equal(feed(classifier, 1000, 3).state, 'Calibrating...');
  assert.equal(classifier.add(1000, T0 + 9000).state, 'Online');
  assert.equal(feed(classifier, 1000, 10, 4).samples, 4);
  const fallback = new RttClassifier(Number.NaN, Number.NaN, Number.NaN);
  assert.equal(feed(fallback, 1000, 6).state, 'Calibrating...');
});

test('markOffline raises confidence with repeated misses and caps it', () => {
  const classifier = new RttClassifier();
  assert.equal(classifier.markOffline(T0).state, 'OFFLINE');
  assert.equal(classifier.snapshot(T0).confidence, 72);
  classifier.markOffline(T0 + 1000);
  const out = classifier.markOffline(T0 + 2000);
  assert.equal(out.confidence, 95);
  assert.equal(out.accepted, false);
});

test('classifier recovers from OFFLINE only after confirmations', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  assert.equal(classifier.markOffline(T0 + 60000).state, 'OFFLINE');
  assert.equal(classifier.add(650, T0 + 63000).state, 'OFFLINE');
  assert.equal(classifier.add(650, T0 + 66000).state, 'OFFLINE');
  assert.equal(classifier.add(650, T0 + 69000).state, 'Online');
});

test('confidence decays when the last sample is stale', () => {
  const classifier = new RttClassifier(12, 300, 3);
  const fresh = feed(classifier, 1000, 20);
  const stale = classifier.snapshot(T0 + 19 * 3000 + 600000);
  assert.ok(stale.confidence < fresh.confidence, `${stale.confidence} !< ${fresh.confidence}`);
  assert.ok(stale.confidence >= 20 && stale.confidence <= 95);
});
