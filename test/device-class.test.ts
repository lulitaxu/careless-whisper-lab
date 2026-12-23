import test from 'node:test';
import assert from 'node:assert/strict';
import { assessDeviceClass } from '../src/device-class.js';

test('few samples stay Unknown', () => {
  const guess = assessDeviceClass({ samples: 5, medianRtt: 800, isPrimary: true });
  assert.equal(guess.deviceClass, 'Unknown');
  assert.ok(guess.confidence <= 40);
});

test('clean bimodal primary pattern leans iOS, capped confidence', () => {
  const guess = assessDeviceClass({
    samples: 90,
    medianRtt: 1100,
    madRtt: 120,
    isPrimary: true,
    receiptTypes: { delivery: 80, inactive: 10 },
    separability: { verdict: 'usable', lowModeRtt: 650, highModeRtt: 1650, modeRatio: 2.54, withinSigmaLog: 0.12, overlap: 0.08 }
  });
  assert.equal(guess.deviceClass, 'iOS');
  assert.ok(guess.confidence >= 42 && guess.confidence <= 78);
  assert.ok(guess.reasons.some((reason) => reason.includes('no model or OS version')));
});

test('high variance slow standby leans Android', () => {
  const guess = assessDeviceClass({
    samples: 90,
    medianRtt: 2100,
    madRtt: 700,
    isPrimary: true,
    receiptTypes: { delivery: 60, inactive: 30 },
    separability: { verdict: 'weak', lowModeRtt: 900, highModeRtt: 3400, modeRatio: 3.78, withinSigmaLog: 0.3, overlap: 0.35 }
  });
  assert.equal(guess.deviceClass, 'Android');
  assert.ok(guess.confidence <= 58);
});

test('fast stable companion leans Desktop', () => {
  const guess = assessDeviceClass({
    samples: 90,
    medianRtt: 420,
    madRtt: 40,
    isPrimary: false,
    receiptTypes: { delivery: 90 },
    separability: { verdict: 'no-usable-difference', lowModeRtt: 400, highModeRtt: 480, modeRatio: 1.2, withinSigmaLog: 0.1, overlap: 0.6 }
  });
  assert.equal(guess.deviceClass, 'Desktop');
});

test('ambiguous primary pattern stays Unknown', () => {
  const guess = assessDeviceClass({
    samples: 60,
    medianRtt: 1000,
    isPrimary: true,
    separability: { verdict: 'weak', lowModeRtt: 800, highModeRtt: 1250, modeRatio: 1.56, withinSigmaLog: 0.2, overlap: 0.4 }
  });
  assert.equal(guess.deviceClass, 'Unknown');
});
