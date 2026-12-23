export interface NetworkAssessment {
  suspected: boolean;
  confidence: number;
  baselineMedian: number;
  recentMedian: number;
  ratio: number;
  direction: 'faster' | 'slower' | null;
  samples: number;
  label: string;
}
const MAX_RTT_MS = 5000;
const MAX_HISTORY = 96;
const RECENT_WINDOW = 8;
const BASELINE_WINDOW = 48;
const MIN_SAMPLES = 24;
const SLOWER_RATIO = 1.8;
const FASTER_RATIO = 0.55;
const SOFT_RATIO = 1.5;
const MIN_CONSISTENT = 6;
const EXTREME_FACTOR = 6;
const EXTREME_STREAK = 4;
const EXTREME_REFERENCE_MIN = 12;
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function sigmaLog(values: number[]): number {
  if (values.length < 2) return 0;
  const logs = values.map((value) => Math.log(value));
  const center = median(logs);
  return 1.4826 * median(logs.map((value) => Math.abs(value - center)));
}
interface Sample {
  value: number;
  at: number | null;
}
export class NetworkChangeDetector {
  private history: Sample[] = [];
  private pendingExtreme: Sample[] = [];
  add(rtt: number, now?: number): NetworkAssessment {
    const at = now !== undefined && Number.isFinite(now) ? now : null;
    if (!Number.isFinite(rtt) || rtt <= 0 || rtt > MAX_RTT_MS) {
      this.pendingExtreme = [];
      return this.snapshot();
    }
    if (this.isExtreme(rtt)) {
      this.noteExtreme({ value: rtt, at });
      return this.snapshot();
    }
    this.pendingExtreme = [];
    this.accept({ value: rtt, at });
    return this.snapshot();
  }
  snapshot(): NetworkAssessment {
    const samples = this.history.length;
    if (!samples) {
      return {
        suspected: false,
        confidence: 0,
        baselineMedian: 0,
        recentMedian: 0,
        ratio: 1,
        direction: null,
        samples: 0,
        label: 'No network change suspected'
      };
    }
    const values = this.history.map((sample) => sample.value);
    const recent = values.slice(-RECENT_WINDOW);
    const older = values.slice(0, -RECENT_WINDOW).slice(-BASELINE_WINDOW);
    const recentMedian = median(recent);
    const baselineMedian = older.length ? median(older) : recentMedian;
    const ratio = baselineMedian > 0 ? recentMedian / baselineMedian : 1;
    const slower = ratio >= SLOWER_RATIO;
    const faster = ratio <= FASTER_RATIO;
    const consistent = this.consistentCount(recent, baselineMedian, ratio);
    const suspected = samples >= MIN_SAMPLES && (slower || faster) && consistent >= MIN_CONSISTENT;
    const direction = suspected ? (slower ? 'slower' : 'faster') : null;
    return {
      suspected,
      confidence: this.confidence(ratio, samples, consistent, older, recent, suspected),
      baselineMedian,
      recentMedian,
      ratio,
      direction,
      samples,
      label: suspected
        ? `Possible network change: ${direction} path (WiFi/data switch?)`
        : 'No network change suspected'
    };
  }
  private isExtreme(rtt: number): boolean {
    if (this.history.length < EXTREME_REFERENCE_MIN) return false;
    const reference = median(this.history.slice(-RECENT_WINDOW).map((sample) => sample.value));
    return reference > 0 && (rtt > reference * EXTREME_FACTOR || rtt < reference / EXTREME_FACTOR);
  }
  private noteExtreme(sample: Sample): void {
    if (this.pendingExtreme.length) {
      const center = median(this.pendingExtreme.map((entry) => Math.log(entry.value)));
      if (Math.abs(Math.log(sample.value) - center) > Math.log(2)) this.pendingExtreme = [];
    }
    this.pendingExtreme.push(sample);
    if (this.pendingExtreme.length >= EXTREME_STREAK) {
      for (const entry of this.pendingExtreme) this.accept(entry);
      this.pendingExtreme = [];
    }
  }
  private accept(sample: Sample): void {
    this.history.push(sample);
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
  }
  private consistentCount(recent: number[], baselineMedian: number, ratio: number): number {
    if (baselineMedian <= 0 || ratio === 1) return 0;
    if (ratio > 1) return recent.filter((value) => value >= baselineMedian * SOFT_RATIO).length;
    return recent.filter((value) => value <= baselineMedian / SOFT_RATIO).length;
  }
  private confidence(
    ratio: number,
    samples: number,
    consistent: number,
    older: number[],
    recent: number[],
    suspected: boolean
  ): number {
    if (samples < 2 || ratio === 1 || !older.length) return 0;
    const magnitude = Math.abs(Math.log(ratio));
    const threshold = ratio > 1 ? Math.log(SLOWER_RATIO) : Math.abs(Math.log(FASTER_RATIO));
    const progress = magnitude / threshold;
    const progressScore = 62 * Math.min(progress, 1) ** 1.5;
    const excessScore = progress > 1 ? 25 * (1 - Math.exp(-(magnitude - threshold) / 0.45)) : 0;
    const sampleProgress = clamp((samples - MIN_SAMPLES) / (MAX_HISTORY - MIN_SAMPLES), 0, 1);
    const sampleScore = 8 * sampleProgress * Math.min(progress, 1);
    const consistencyFactor = 0.65 + 0.35 * (consistent / RECENT_WINDOW);
    const dispersion = (sigmaLog(older) + sigmaLog(recent)) / 2;
    const dispersionFactor = clamp(1 - Math.max(0, dispersion - 0.2) * 0.8, 0.65, 1);
    let score = (progressScore + excessScore + sampleScore) * consistencyFactor * dispersionFactor;
    if (samples < MIN_SAMPLES) score = Math.min(score, 10 + 30 * (samples / MIN_SAMPLES));
    if (!suspected) score = Math.min(score, 49);
    if ((ratio >= SLOWER_RATIO || ratio <= FASTER_RATIO) && consistent < MIN_CONSISTENT) {
      score = Math.min(score, 45);
    }
    if (suspected) score = Math.max(score, 55);
    return Math.round(clamp(score, 0, 95));
  }
}
