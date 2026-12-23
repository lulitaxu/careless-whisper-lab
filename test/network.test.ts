import test from 'node:test';
import assert from 'node:assert/strict';
import { NetworkChangeDetector } from '../src/network.js';

const T0 = 1700000000000;

function feed(detector: NetworkChangeDetector, rtt: number, count: number, startIndex = 0) {
  let out = detector.add(rtt, T0 + startIndex * 3000);
  for (let i = 1; i < count; i++) out = detector.add(rtt, T0 + (startIndex + i) * 3000);
  return out;
}

test('insufficient samples are not suspected', () => {
  const detector = new NetworkChangeDetector();
  const out = feed(detector, 100, 3);
  assert.equal(out.suspected, false);
  assert.equal(out.samples, 3);
  assert.equal(typeof out.label, 'string');
  assert.ok(out.label.length > 0);
  assert.ok(out.confidence >= 0 && out.confidence <= 100);
});

test('stable RTT is not suspected', () => {
  const detector = new NetworkChangeDetector();
  let out = detector.add(100, T0);
  for (let i = 1; i < 40; i++) out = detector.add(95 + (i % 3) * 5, T0 + i * 3000);
  assert.equal(out.suspected, false);
  assert.equal(out.samples, 40);
  assert.ok(out.baselineMedian >= 90 && out.baselineMedian <= 110, `baselineMedian ${out.baselineMedian}`);
  assert.ok(out.recentMedian >= 90 && out.recentMedian <= 110, `recentMedian ${out.recentMedian}`);
  assert.ok(out.ratio >= 0.9 && out.ratio <= 1.1, `ratio ${out.ratio}`);
  assert.notEqual(out.direction, 'slower');
  assert.notEqual(out.direction, 'faster');
  assert.equal(typeof out.label, 'string');
  assert.ok(out.label.length > 0);
});

test('sustained slower shift is suspected with direction slower', () => {
  const detector = new NetworkChangeDetector();
  feed(detector, 100, 30);
  const out = feed(detector, 300, 12, 30);
  assert.equal(out.suspected, true);
  assert.equal(out.direction, 'slower');
  assert.equal(out.samples, 42);
  assert.ok(out.baselineMedian < 150, `baselineMedian ${out.baselineMedian}`);
  assert.ok(out.recentMedian > 200, `recentMedian ${out.recentMedian}`);
  assert.ok(out.ratio > 1.5, `ratio ${out.ratio}`);
  assert.ok(out.confidence > 0 && out.confidence <= 100);
  assert.equal(typeof out.label, 'string');
  assert.ok(out.label.length > 0);
});

test('sustained faster shift is suspected with direction faster', () => {
  const detector = new NetworkChangeDetector();
  feed(detector, 300, 30);
  const out = feed(detector, 100, 12, 30);
  assert.equal(out.suspected, true);
  assert.equal(out.direction, 'faster');
  assert.equal(out.samples, 42);
  assert.ok(out.baselineMedian > 200, `baselineMedian ${out.baselineMedian}`);
  assert.ok(out.recentMedian < 150, `recentMedian ${out.recentMedian}`);
  assert.ok(out.ratio < 0.67, `ratio ${out.ratio}`);
  assert.ok(out.confidence > 0 && out.confidence <= 100);
  assert.equal(typeof out.label, 'string');
  assert.ok(out.label.length > 0);
});

test('single outlier is not suspected', () => {
  const detector = new NetworkChangeDetector();
  feed(detector, 100, 30);
  const out = detector.add(1000, T0 + 30 * 3000);
  assert.equal(out.suspected, false);
  assert.notEqual(out.direction, 'slower');
  const next = detector.add(100, T0 + 31 * 3000);
  assert.equal(next.suspected, false);
});

test('invalid RTT values are ignored', () => {
  const detector = new NetworkChangeDetector();
  const before = feed(detector, 100, 30);
  assert.equal(before.suspected, false);
  assert.equal(before.samples, 30);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const out = detector.add(bad, T0 + 30 * 3000);
    assert.equal(out.suspected, false);
    assert.equal(out.samples, 30);
    assert.equal(out.baselineMedian, before.baselineMedian);
    assert.equal(out.recentMedian, before.recentMedian);
  }
  const after = detector.add(100, T0 + 31 * 3000);
  assert.equal(after.samples, 31);
  assert.equal(after.suspected, false);
});
