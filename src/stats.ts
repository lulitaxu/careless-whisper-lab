export type DeviceState = 'Online' | 'Standby' | 'OFFLINE' | 'Calibrating...';
export interface Classification {
  state: DeviceState;
  confidence: number;
  median: number;
  mad: number;
  sigma: number;
  threshold: number;
  thresholdLow: number;
  thresholdHigh: number;
  smoothedRtt: number;
  samples: number;
  rejectedOutliers: number;
  accepted: boolean;
  pendingState: DeviceState | null;
  lastSampleAt: number | null;
}
const MAX_RTT_MS = 5000;
const SAMPLE_MAX_AGE_MS = 45 * 60 * 1000;
const SMOOTHING_RESET_GAP_MS = 90 * 1000;
const STALE_AFTER_MS = 20 * 1000;
const OUTLIER_STREAK_TO_RESEED = 6;
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
function finiteValues(values: number[]): number[] {
  return values.filter((value) => Number.isFinite(value));
}
export function median(values: number[]): number {
  const finite = finiteValues(values);
  if (!finite.length) return 0;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
export function mad(values: number[], center = median(values)): number {
  const finite = finiteValues(values);
  if (!finite.length || !Number.isFinite(center)) return 0;
  return median(finite.map((value) => Math.abs(value - center)));
}
function percentile(sorted: number[], fraction: number): number {
  if (!sorted.length) return 0;
  const index = clamp(Math.floor(fraction * sorted.length), 0, sorted.length - 1);
  return sorted[index];
}
interface Sample {
  value: number;
  at: number;
}
interface Baseline {
  center: number;
  centerLog: number;
  madValue: number;
  sigma: number;
  withinSigmaLog: number;
  lowModeLog: number;
  highModeLog: number;
  thresholdLog: number;
  hysteresisLog: number;
  separationLog: number;
  bimodal: boolean;
}
export class RttClassifier {
  private samples: Sample[] = [];
  private smoothedLog = 0;
  private hasSmoothed = false;
  private state: DeviceState = 'Calibrating...';
  private pending: DeviceState | null = null;
  private pendingScore = 0;
  private rejected = 0;
  private acceptedCount = 0;
  private lastAccepted = false;
  private outlierStreak: number[] = [];
  private offlineMisses = 0;
  private lastSampleAt: number | null = null;
  private lastSeenAt: number | null = null;
  private baselineCache: Baseline | null = null;
  private readonly minSamples: number;
  private readonly window: number;
  private readonly confirmations: number;
  constructor(minSamples = 12, window = 300, confirmations = 3) {
    this.minSamples = Number.isFinite(minSamples) ? Math.max(4, Math.floor(minSamples)) : 12;
    this.window = Number.isFinite(window) ? Math.max(this.minSamples, Math.floor(window)) : Math.max(this.minSamples, 300);
    this.confirmations = Number.isFinite(confirmations) ? Math.max(1, Math.floor(confirmations)) : 3;
  }
  add(rtt: number, now: number = Date.now()): Classification {
    const at = Number.isFinite(now) ? now : Date.now();
    this.lastAccepted = false;
    if (!Number.isFinite(rtt) || rtt <= 0 || rtt > MAX_RTT_MS) {
      this.rejected++;
      if (Number.isFinite(rtt) && rtt > 0) this.noteResponseWhileOffline(at);
      return this.snapshot(at);
    }
    this.lastSeenAt = at;
    this.prune(at);
    if (this.samples.length >= this.minSamples) {
      const base = this.baseline();
      const logRtt = Math.log(rtt);
      const distance = base.bimodal
        ? Math.min(Math.abs(logRtt - base.lowModeLog), Math.abs(logRtt - base.highModeLog))
        : Math.abs(logRtt - base.centerLog);
      const limit = Math.max(5 * base.withinSigmaLog, 0.8);
      if (distance > limit) {
        this.rejected++;
        if (this.noteOutlier(rtt)) {
          this.reseed(at);
          this.lastAccepted = true;
          return this.snapshot(at);
        }
        this.noteResponseWhileOffline(at);
        return this.snapshot(at);
      }
    }
    this.outlierStreak = [];
    this.accept(rtt, at);
    this.lastAccepted = true;
    if (this.samples.length < this.minSamples) {
      this.state = 'Calibrating...';
      this.pending = null;
      this.pendingScore = 0;
      return this.snapshot(at);
    }
    this.classify();
    return this.snapshot(at);
  }
  markOffline(now: number = Date.now()): Classification {
    const at = Number.isFinite(now) ? now : Date.now();
    this.state = 'OFFLINE';
    this.pending = null;
    this.pendingScore = 0;
    this.offlineMisses++;
    this.lastAccepted = false;
    return this.snapshot(at);
  }
  snapshot(now?: number): Classification {
    const at = now !== undefined && Number.isFinite(now) ? now : (this.lastSeenAt ?? this.lastSampleAt ?? Date.now());
    const base = this.samples.length ? this.baseline() : null;
    return {
      state: this.state,
      confidence: this.confidence(at, base),
      median: base ? base.center : 0,
      mad: base ? base.madValue : 0,
      sigma: base ? base.sigma : 0,
      threshold: base ? Math.exp(base.thresholdLog) : 0,
      thresholdLow: base ? Math.exp(base.thresholdLog - base.hysteresisLog) : 0,
      thresholdHigh: base ? Math.exp(base.thresholdLog + base.hysteresisLog) : 0,
      smoothedRtt: this.hasSmoothed ? Math.exp(this.smoothedLog) : 0,
      samples: this.samples.length,
      rejectedOutliers: this.rejected,
      accepted: this.lastAccepted,
      pendingState: this.pending,
      lastSampleAt: this.lastSampleAt
    };
  }
  private noteResponseWhileOffline(at: number): void {
    this.lastSeenAt = at;
    if (this.state === 'OFFLINE') {
      this.state = 'Calibrating...';
      this.pending = null;
      this.pendingScore = 0;
      this.offlineMisses = 0;
    }
  }
  private noteOutlier(rtt: number): boolean {
    if (this.outlierStreak.length) {
      const streakCenter = median(this.outlierStreak.map((value) => Math.log(value)));
      if (Math.abs(Math.log(rtt) - streakCenter) > 0.35) this.outlierStreak = [];
    }
    this.outlierStreak.push(rtt);
    return this.outlierStreak.length >= OUTLIER_STREAK_TO_RESEED;
  }
  private reseed(at: number): void {
    this.samples = this.outlierStreak.map((value) => ({ value, at }));
    this.outlierStreak = [];
    this.smoothedLog = median(this.samples.map((sample) => Math.log(sample.value)));
    this.hasSmoothed = true;
    this.state = 'Calibrating...';
    this.pending = null;
    this.pendingScore = 0;
    this.offlineMisses = 0;
    this.lastSampleAt = at;
    this.acceptedCount += this.samples.length;
    this.baselineCache = null;
  }
  private accept(rtt: number, at: number): void {
    const gap = this.lastSampleAt === null ? Number.POSITIVE_INFINITY : at - this.lastSampleAt;
    let logRtt = Math.log(rtt);
    if (this.samples.length >= this.minSamples && gap <= SMOOTHING_RESET_GAP_MS) {
      const base = this.baseline();
      const nearestMode = base.bimodal
        ? (Math.abs(logRtt - base.lowModeLog) <= Math.abs(logRtt - base.highModeLog) ? base.lowModeLog : base.highModeLog)
        : base.centerLog;
      const clip = Math.max(3 * base.withinSigmaLog, 0.35);
      logRtt = nearestMode + clamp(logRtt - nearestMode, -clip, clip);
    }
    if (!this.hasSmoothed || gap > SMOOTHING_RESET_GAP_MS) {
      this.smoothedLog = Math.log(rtt);
      this.hasSmoothed = true;
    } else {
      const alpha = gap > STALE_AFTER_MS ? 0.6 : 0.35;
      this.smoothedLog = this.smoothedLog * (1 - alpha) + logRtt * alpha;
    }
    this.samples.push({ value: rtt, at });
    if (this.samples.length > this.window) this.samples.splice(0, this.samples.length - this.window);
    this.lastSampleAt = at;
    this.acceptedCount++;
    this.offlineMisses = 0;
    this.baselineCache = null;
  }
  private classify(): void {
    const base = this.baseline();
    const lowBound = base.thresholdLog - base.hysteresisLog;
    const highBound = base.thresholdLog + base.hysteresisLog;
    let candidate: DeviceState;
    let marginLog = 0;
    let weak = false;
    if (this.smoothedLog < lowBound) {
      candidate = 'Online';
      marginLog = lowBound - this.smoothedLog;
    } else if (this.smoothedLog > highBound) {
      candidate = 'Standby';
      marginLog = this.smoothedLog - highBound;
    } else if (this.state === 'Online' || this.state === 'Standby') {
      candidate = this.state;
    } else {
      candidate = this.smoothedLog <= base.thresholdLog ? 'Online' : 'Standby';
      weak = true;
    }
    if (candidate === this.state) {
      this.pending = null;
      this.pendingScore = 0;
      return;
    }
    if (weak && this.state === 'Calibrating...' && this.samples.length >= this.minSamples + 2 * this.confirmations) {
      this.state = candidate;
      this.pending = null;
      this.pendingScore = 0;
      return;
    }
    const weight = marginLog > 2 * base.withinSigmaLog ? 2 : 1;
    if (candidate === this.pending) {
      this.pendingScore += weight;
    } else if (weak && this.pending && this.pendingScore > 1) {
      this.pendingScore--;
      return;
    } else {
      this.pending = candidate;
      this.pendingScore = weight;
    }
    if (this.pendingScore >= this.confirmations) {
      this.state = candidate;
      this.pending = null;
      this.pendingScore = 0;
    }
  }
  private prune(at: number): void {
    const cutoff = at - SAMPLE_MAX_AGE_MS;
    const kept = this.samples.filter((sample) => sample.at >= cutoff);
    if (kept.length !== this.samples.length) {
      this.samples = kept;
      this.baselineCache = null;
    }
  }
  private baseline(): Baseline {
    if (this.baselineCache) return this.baselineCache;
    const values = this.samples.map((sample) => sample.value);
    const logs = values.map((value) => Math.log(value)).sort((a, b) => a - b);
    const center = median(values);
    const centerLog = median(logs);
    const madValue = mad(values, center);
    const overallSigmaLog = clamp(1.4826 * mad(logs, centerLog), 0.08, 0.6);
    let lowModeLog = percentile(logs, 0.25);
    let highModeLog = percentile(logs, 0.75);
    let lowGroup: number[] = [];
    let highGroup: number[] = [];
    if (highModeLog > lowModeLog) {
      for (let iteration = 0; iteration < 12; iteration++) {
        lowGroup = [];
        highGroup = [];
        for (const logValue of logs) {
          if (Math.abs(logValue - lowModeLog) <= Math.abs(logValue - highModeLog)) lowGroup.push(logValue);
          else highGroup.push(logValue);
        }
        if (!lowGroup.length || !highGroup.length) break;
        const nextLow = median(lowGroup);
        const nextHigh = median(highGroup);
        const converged = Math.abs(nextLow - lowModeLog) < 1e-9 && Math.abs(nextHigh - highModeLog) < 1e-9;
        lowModeLog = nextLow;
        highModeLog = nextHigh;
        if (converged) break;
      }
    }
    const separationLog = Math.max(0, highModeLog - lowModeLog);
    const pooledMad = lowGroup.length && highGroup.length
      ? Math.sqrt((lowGroup.length * mad(lowGroup, lowModeLog) ** 2 + highGroup.length * mad(highGroup, highModeLog) ** 2) / logs.length)
      : mad(logs, centerLog);
    const withinSigmaLog = clamp(1.4826 * pooledMad, 0.05, 0.35);
    const minGroup = Math.min(lowGroup.length, highGroup.length);
    const bimodal = logs.length >= this.minSamples
      && separationLog >= Math.max(0.2, 2.4 * withinSigmaLog)
      && minGroup >= Math.max(4, Math.ceil(logs.length * 0.15));
    const thresholdLog = bimodal ? (lowModeLog + highModeLog) / 2 : centerLog;
    const hysteresisLog = bimodal
      ? clamp(Math.max(separationLog * 0.16, withinSigmaLog * 0.6), 0.04, separationLog * 0.38)
      : clamp(0.75 * overallSigmaLog, 0.06, 0.3);
    const effectiveSigmaLog = bimodal ? withinSigmaLog : overallSigmaLog;
    this.baselineCache = {
      center,
      centerLog,
      madValue,
      sigma: center * effectiveSigmaLog,
      withinSigmaLog: effectiveSigmaLog,
      lowModeLog: bimodal ? lowModeLog : centerLog,
      highModeLog: bimodal ? highModeLog : centerLog,
      thresholdLog,
      hysteresisLog,
      separationLog: bimodal ? separationLog : 0,
      bimodal
    };
    return this.baselineCache;
  }
  private confidence(at: number, base: Baseline | null): number {
    if (!this.samples.length || !base) return this.state === 'OFFLINE' ? Math.min(95, 60 + 12 * Math.min(this.offlineMisses, 3)) : 0;
    if (this.state === 'OFFLINE') return Math.min(95, 60 + 12 * Math.min(this.offlineMisses, 3));
    if (this.samples.length < this.minSamples || this.state === 'Calibrating...') {
      return Math.round(clamp(45 * (this.samples.length / this.minSamples), 0, 45));
    }
    const marginLog = Math.max(0, Math.abs(this.smoothedLog - base.thresholdLog) - base.hysteresisLog);
    const marginScore = 1 - Math.exp(-marginLog / (base.withinSigmaLog * 1.5));
    const sampleScore = Math.sqrt(Math.min(this.samples.length, 90) / 90);
    const separationScore = base.bimodal ? clamp(base.separationLog / (base.withinSigmaLog * 4), 0.35, 1) : 0.55;
    const total = this.acceptedCount + this.rejected;
    const outlierPenalty = total ? 15 * (this.rejected / total) : 0;
    const pendingPenalty = this.pending && this.pending !== this.state ? 18 : 0;
    const age = this.lastSampleAt === null ? 0 : Math.max(0, at - this.lastSampleAt);
    const stalePenalty = age <= STALE_AFTER_MS ? 0 : Math.min(30, (age - STALE_AFTER_MS) / 10000);
    const score = 38 + 28 * marginScore + 14 * sampleScore + 12 * separationScore - outlierPenalty - pendingPenalty - stalePenalty;
    return Math.round(clamp(score, 20, 95));
  }
}
