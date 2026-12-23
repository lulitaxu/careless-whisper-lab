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
  assert.equal(classifier.snapshot(T0).confidence, 20);
  classifier.markOffline(T0 + 1000);
  const out = classifier.markOffline(T0 + 2000);
  assert.equal(out.confidence, 30);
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

test('research estimate starts calibrating with an insufficient-samples separability reason', () => {
  const empty = new RttClassifier().snapshot(T0);
  assert.equal(empty.state, 'Calibrating...');
  assert.equal(empty.research.state, 'Calibrating');
  assert.equal(empty.research.confidence, 0);
  assert.equal(empty.research.separability.verdict, 'no-usable-difference');
  assert.equal(empty.research.separability.samples, 0);
  assert.equal(empty.research.separability.overlap, 1);
  assert.match(empty.research.separability.reason, /Only 0 samples/);
  const few = feed(new RttClassifier(12, 300, 3), 1000, 6);
  assert.equal(few.research.state, 'Calibrating');
  assert.equal(few.research.confidence, few.confidence);
  assert.match(few.research.separability.reason, /Only 6 samples/);
  assert.match(few.research.separability.reason, /overlap/);
});

test('research estimate maps strong bimodal modes to Foreground and Standby', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 60; i++) out = classifier.add(i % 2 ? 1600 : 650, T0 + i * 3000);
  out = feed(classifier, 650, 4, 60);
  assert.equal(out.state, 'Online');
  assert.equal(out.research.state, 'Foreground');
  assert.ok(out.research.confidence >= 70 && out.research.confidence <= 90);
  assert.equal(out.research.separability.verdict, 'usable');
  assert.ok(Math.abs(out.research.separability.lowModeRtt - 650) < 1);
  assert.ok(Math.abs(out.research.separability.highModeRtt - 1600) < 1);
  assert.ok(out.research.separability.modeRatio > 2.4);
  assert.ok(out.research.separability.overlap < 0.05);
  assert.equal(out.research.separability.middleModeSupported, false);
  assert.match(out.research.separability.reason, /64 samples/);
  assert.match(out.research.separability.reason, /estimated overlap/);
  out = feed(classifier, 1600, 6, 64);
  assert.equal(out.state, 'Standby');
  assert.equal(out.research.state, 'Standby');
  assert.ok(out.research.confidence >= 70 && out.research.confidence <= 90);
  assert.equal(out.research.separability.verdict, 'usable');
});

test('research estimate supports ScreenOn only with a real middle mode', () => {
  const build = (tail: number) => {
    const classifier = new RttClassifier(12, 300, 3);
    let out = classifier.snapshot(T0);
    for (let i = 0; i < 60; i++) out = classifier.add([500, 1000, 1800][i % 3], T0 + i * 3000);
    return feed(classifier, tail, 4, 60);
  };
  const middle = build(1000);
  assert.equal(middle.research.state, 'ScreenOn');
  assert.equal(middle.research.separability.verdict, 'usable');
  assert.equal(middle.research.separability.middleModeSupported, true);
  assert.ok(Math.abs(middle.research.separability.middleModeRtt - 1000) < 1);
  assert.ok(middle.research.separability.middleModeShare >= 0.12);
  assert.ok(middle.research.confidence > 55 && middle.research.confidence <= 85);
  assert.equal(build(500).research.state, 'Foreground');
  assert.equal(build(1800).research.state, 'Standby');
});

test('research ScreenOn without a middle mode stays low confidence', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 60; i++) out = classifier.add(i % 2 ? 1600 : 650, T0 + i * 3000);
  out = feed(classifier, 650, 4, 60);
  out = feed(classifier, 1020, 3, 64);
  assert.equal(out.research.state, 'ScreenOn');
  assert.equal(out.research.separability.middleModeSupported, false);
  assert.ok(out.research.confidence <= 55);
});

test('constant RTT is a single mode with no usable difference', () => {
  const out = feed(new RttClassifier(12, 300, 3), 1000, 20);
  assert.equal(out.state, 'Online');
  assert.equal(out.research.state, 'ScreenOn');
  assert.ok(out.research.confidence <= 35);
  assert.equal(out.research.separability.verdict, 'no-usable-difference');
  assert.equal(out.research.separability.modeRatio, 1);
  assert.equal(out.research.separability.overlap, 1);
  assert.match(out.research.separability.reason, /single timing mode/);
});

test('nearby modes report no usable difference despite clean clusters', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 60; i++) out = classifier.add(i % 2 ? 1100 : 1000, T0 + i * 3000);
  out = feed(classifier, 1000, 4, 60);
  assert.equal(out.research.separability.verdict, 'no-usable-difference');
  assert.ok(out.research.separability.modeRatio < 1.2);
  assert.ok(out.research.confidence <= 35);
  assert.match(out.research.separability.reason, /no usable timing difference/);
});

test('one broad unimodal distribution is not split into a usable signal', () => {
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const normal = () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 60; i++) {
    out = classifier.add(Math.round(1000 * Math.exp(0.2 * normal())), T0 + i * 3000);
  }
  assert.equal(out.research.separability.verdict, 'no-usable-difference');
  assert.ok(out.research.separability.bimodalityCoefficient < 0.4);
  assert.ok(out.research.confidence <= 35);
  assert.match(out.research.separability.reason, /one broad distribution/);
});

test('overlapping modes report a weak separability verdict with capped confidence', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  let index = 0;
  for (let i = 0; i < 30; i++) {
    out = classifier.add(Math.round(900 * Math.exp(0.12 * Math.sin(i * 2.399963))), T0 + index++ * 3000);
    out = classifier.add(Math.round(1250 * Math.exp(0.12 * Math.cos(i * 1.7))), T0 + index++ * 3000);
  }
  out = feed(classifier, 900, 4, index);
  assert.equal(out.research.state, 'Foreground');
  assert.equal(out.research.separability.verdict, 'weak');
  assert.ok(out.research.separability.overlap > 0.05 && out.research.separability.overlap <= 0.45);
  assert.ok(out.research.confidence <= 65);
  assert.match(out.research.separability.reason, /weakly separable/);
});

test('strong modes with few samples stay weak until more samples arrive', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 12; i++) out = classifier.add(i % 2 ? 1600 : 650, T0 + i * 3000);
  assert.equal(out.research.state, 'Calibrating');
  assert.equal(out.research.separability.verdict, 'weak');
  assert.match(out.research.separability.reason, /Only 12 samples/);
});

test('research estimate mirrors Offline with separability still reported', () => {
  const classifier = new RttClassifier(12, 300, 3);
  feed(classifier, 1000, 20);
  const out = classifier.markOffline(T0 + 60000);
  assert.equal(out.state, 'OFFLINE');
  assert.equal(out.research.state, 'Offline');
  assert.equal(out.research.confidence, out.confidence);
  assert.equal(out.research.separability.samples, 20);
  assert.equal(out.research.separability.verdict, 'no-usable-difference');
});

test('research confidence decays when the last sample is stale', () => {
  const classifier = new RttClassifier(12, 300, 3);
  let out = classifier.snapshot(T0);
  for (let i = 0; i < 60; i++) out = classifier.add(i % 2 ? 1600 : 650, T0 + i * 3000);
  const fresh = feed(classifier, 650, 4, 60);
  const stale = classifier.snapshot(T0 + 63 * 3000 + 600000);
  assert.equal(stale.research.state, 'Foreground');
  assert.ok(stale.research.confidence < fresh.research.confidence);
  assert.ok(stale.research.confidence >= 10);
});
