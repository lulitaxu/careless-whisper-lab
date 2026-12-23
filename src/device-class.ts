export type DeviceClass = 'iOS' | 'Android' | 'Desktop' | 'Unknown';
export interface DeviceClassGuess {
  deviceClass: DeviceClass;
  label: string;
  confidence: number;
  reasons: string[];
  samples: number;
  scores: Record<'iOS' | 'Android' | 'Desktop', number>;
}
export interface DeviceClassInput {
  samples: number;
  medianRtt: number;
  madRtt?: number;
  isPrimary?: boolean | null;
  receiptCount?: number;
  receiptTypes?: Record<string, number>;
  separability?: {
    verdict?: string;
    lowModeRtt?: number;
    highModeRtt?: number;
    modeRatio?: number;
    withinSigmaLog?: number;
    overlap?: number;
  } | null;
}
const MIN_SAMPLES = 24;
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
export function assessDeviceClass(input: DeviceClassInput): DeviceClassGuess {
  const samples = Math.max(0, Math.floor(finite(input.samples)));
  const median = finite(input.medianRtt);
  const sep = input.separability || {};
  const low = finite(sep.lowModeRtt);
  const high = finite(sep.highModeRtt);
  const ratio = finite(sep.modeRatio) > 0 ? finite(sep.modeRatio) : low > 0 && high > 0 ? high / low : 1;
  const sigma = finite(sep.withinSigmaLog);
  const overlap = sep.overlap === undefined ? 1 : clamp(finite(sep.overlap), 0, 1);
  const verdict = String(sep.verdict || '');
  const madRatio = median > 0 ? finite(input.madRtt) / median : 0;
  const variance = sigma > 0 ? sigma : clamp(madRatio, 0, 0.6);
  const types = input.receiptTypes || {};
  const receiptTotal = Object.values(types).reduce((sum, value) => sum + Math.max(0, finite(value)), 0);
  const inactiveShare = receiptTotal > 0 ? Math.max(0, finite(types.inactive)) / receiptTotal : 0;
  const scores = { iOS: 0, Android: 0, Desktop: 0 };
  const reasons: Record<'iOS' | 'Android' | 'Desktop', string[]> = { iOS: [], Android: [], Desktop: [] };
  const add = (key: keyof typeof scores, points: number, reason: string) => {
    scores[key] += points;
    reasons[key].push(reason);
  };
  if (input.isPrimary === false) {
    add('Desktop', 34, 'Companion-device receipt, not the primary phone');
  } else if (input.isPrimary === true) {
    add('iOS', 6, 'Primary-device receipt');
    add('Android', 6, 'Primary-device receipt');
  }
  if (median > 0 && median < 700) add('Desktop', 18, `Fast median RTT ${Math.round(median)}ms`);
  if (median >= 700 && median <= 1600) {
    add('iOS', 8, `Median RTT ${Math.round(median)}ms in typical phone range`);
    add('Android', 8, `Median RTT ${Math.round(median)}ms in typical phone range`);
  }
  if (median > 1800) add('Android', 10, `Slow median RTT ${Math.round(median)}ms, heavier background delay`);
  if (ratio >= 1.5 && ratio <= 3.2 && verdict === 'usable') {
    add('iOS', 26, `Clean standby jump ${ratio.toFixed(2)}x with usable separability`);
  }
  if (ratio >= 1.4 && verdict === 'weak') {
    add('iOS', 10, `Standby jump ${ratio.toFixed(2)}x but only weak separability`);
    add('Android', 12, `Standby jump ${ratio.toFixed(2)}x with weak separability`);
  }
  if (ratio > 2.6) add('Android', 16, `Large standby jump ${ratio.toFixed(2)}x, aggressive sleep pattern`);
  if (ratio < 1.35 && samples >= MIN_SAMPLES) {
    add('Desktop', 20, `No real standby jump, mode ratio only ${ratio.toFixed(2)}x`);
  }
  if (low > 0 && low <= 1000 && high >= 1200 && high <= 2800) {
    add('iOS', 14, `Modes near ${Math.round(low)}ms and ${Math.round(high)}ms, screen-on/off pattern`);
  }
  if (high > 2800) add('Android', 12, `Standby mode ${Math.round(high)}ms, slow wake from sleep`);
  if (variance > 0 && variance <= 0.16) {
    add('iOS', 12, 'Low timing variance within modes');
    add('Desktop', 10, 'Low timing variance');
  }
  if (variance >= 0.24) add('Android', 18, 'High timing variance, varied background handling');
  if (overlap <= 0.2 && verdict === 'usable') add('iOS', 8, `Low mode overlap ${Math.round(overlap * 100)}%`);
  if (inactiveShare >= 0.15) {
    add('Android', 8, `${Math.round(inactiveShare * 100)}% inactive receipts`);
    add('iOS', 4, `${Math.round(inactiveShare * 100)}% inactive receipts`);
  }
  if (receiptTotal >= MIN_SAMPLES && inactiveShare === 0 && ratio < 1.35) {
    add('Desktop', 8, 'Delivery receipts only, no inactive pattern');
  }
  const ranked = (Object.entries(scores) as [keyof typeof scores, number][]).sort((a, b) => b[1] - a[1]);
  const [topKey, topScore] = ranked[0];
  const margin = topScore - ranked[1][1];
  const sampleFactor = clamp(samples / 90, 0, 1);
  let confidence = Math.round(clamp(18 + topScore * 0.55 + margin * 0.7 + sampleFactor * 12, 0, 78));
  if (verdict !== 'usable' && topKey !== 'Desktop') confidence = Math.min(confidence, 58);
  const weak = samples < MIN_SAMPLES || topScore < 38 || margin < 14 || confidence < 48;
  if (weak) {
    const why = samples < MIN_SAMPLES
      ? `Only ${samples} samples, at least ${MIN_SAMPLES} needed for a device-class guess`
      : margin < 14
        ? 'Timing pattern fits more than one device class almost equally'
        : 'Timing pattern is too weak to separate iOS, Android and Desktop';
    return {
      deviceClass: 'Unknown',
      label: 'Unknown device class',
      confidence: Math.min(confidence, 40),
      reasons: [why, 'Heuristic from receipt timing only, no model or OS version is read'],
      samples,
      scores
    };
  }
  return {
    deviceClass: topKey,
    label: `Likely ${topKey}`,
    confidence,
    reasons: [...reasons[topKey].slice(0, 4), 'Heuristic from receipt timing only, no model or OS version is read'],
    samples,
    scores
  };
}
