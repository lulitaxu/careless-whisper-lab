export type EstimateKind =
    | 'foreground'
    | 'screen-on'
    | 'online'
    | 'standby'
    | 'offline'
    | 'calibrating'
    | 'uncertain'
    | 'unknown';

export type GroundTruth = 'in-hand' | 'locked' | 'airplane';

export interface StateProbabilities {
    foreground?: number;
    screenOn?: number;
    standby?: number;
    offline?: number;
}

export interface Estimate {
    kind: EstimateKind;
    label: string;
    rawLabel: string | null;
    confidence?: number;
    samples?: number;
    source: 'three-state' | 'legacy' | 'none';
    probabilities?: StateProbabilities;
}

export interface DeviceClassGuess {
    deviceClass: 'iOS' | 'Android' | 'Desktop' | 'Unknown';
    label: string;
    confidence?: number;
    reasons: string[];
    samples?: number;
}

export interface NormalizedDevice {
    key: string;
    label: string;
    estimate: Estimate;
    rtt?: number;
    avg?: number;
    median?: number;
    network?: {
        suspected?: boolean;
        confidence?: number;
        baselineMedian?: number;
        recentMedian?: number;
        ratio?: number;
        direction?: string | null;
        samples?: number;
        label?: string;
    };
    separability?: Separability;
    deviceClass?: DeviceClassGuess;
}

export interface Separability {
    verdict: 'Strong' | 'Moderate' | 'Weak' | 'Not separable' | 'Not enough data';
    detail: string;
    source: 'server' | 'local-rtt' | 'labels' | 'none';
    score?: number;
}

export interface LabelRecord {
    id: string;
    contactKey: string;
    truth: GroundTruth;
    estimateKind: EstimateKind;
    estimateLabel: string;
    confidence?: number;
    at: number;
}

export interface RttPoint {
    rtt: number;
    state: string;
    timestamp: number;
}

const KIND_LABELS: Record<EstimateKind, string> = {
    foreground: 'Foreground',
    'screen-on': 'Screen on',
    online: 'Online',
    standby: 'Standby',
    offline: 'Offline',
    calibrating: 'Calibrating',
    uncertain: 'Uncertain',
    unknown: 'Waiting for first sample'
};

const ESTIMATE_PRIORITY: EstimateKind[] = [
    'foreground',
    'screen-on',
    'online',
    'standby',
    'calibrating',
    'uncertain',
    'offline',
    'unknown'
];

export const GROUND_TRUTH_LABELS: Record<GroundTruth, string> = {
    'in-hand': 'In-hand',
    locked: 'Locked',
    airplane: 'Airplane'
};

export const MATRIX_COLUMNS: { key: string; label: string; kinds: EstimateKind[] }[] = [
    { key: 'foreground', label: 'Foreground', kinds: ['foreground'] },
    { key: 'screen-on', label: 'Screen on / Online', kinds: ['screen-on', 'online'] },
    { key: 'standby', label: 'Standby', kinds: ['standby'] },
    { key: 'offline', label: 'Offline', kinds: ['offline'] },
    { key: 'uncertain', label: 'Uncertain', kinds: ['calibrating', 'uncertain', 'unknown'] }
];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
}

export function finiteNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

export function normalizeConfidence(value: unknown): number | undefined {
    const parsed = finiteNumber(value);
    if (parsed === undefined || parsed < 0) return undefined;
    const percent = parsed <= 1 ? parsed * 100 : parsed;
    return Math.round(Math.min(100, percent));
}

export function normalizeEstimateKind(value: unknown): EstimateKind | null {
    if (typeof value !== 'string') return null;
    const compact = value.trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (!compact) return null;
    if (['foreground', 'appforeground', 'inforeground', 'foregroundapp', 'activeforeground'].includes(compact)) return 'foreground';
    if (['screenon', 'screenonbackground', 'backgroundscreenon', 'unlocked', 'screenawake'].includes(compact)) return 'screen-on';
    if (['online', 'active', 'available', 'reachable'].includes(compact)) return 'online';
    if (['standby', 'idle', 'locked', 'doze', 'dozing', 'sleeping', 'screenoff'].includes(compact)) return 'standby';
    if (['offline', 'unreachable', 'noreceipt', 'airplane', 'airplanemode', 'disconnected'].includes(compact)) return 'offline';
    if (compact.startsWith('calibrat')) return 'calibrating';
    if (['uncertain', 'unknown', 'inconclusive', 'ambiguous'].includes(compact)) return 'uncertain';
    return null;
}

function parseProbabilities(value: unknown): StateProbabilities | undefined {
    if (!isRecord(value)) return undefined;
    const pick = (keys: string[]): number | undefined => {
        for (const key of keys) {
            const parsed = finiteNumber(value[key]);
            if (parsed !== undefined && parsed >= 0) return parsed <= 1 ? parsed * 100 : parsed;
        }
        return undefined;
    };
    const probabilities: StateProbabilities = {
        foreground: pick(['foreground', 'Foreground', 'fg']),
        screenOn: pick(['screenOn', 'screen_on', 'ScreenOn', 'screen-on', 'online', 'Online']),
        standby: pick(['standby', 'Standby', 'idle']),
        offline: pick(['offline', 'Offline'])
    };
    const present = Object.values(probabilities).filter((entry): entry is number => entry !== undefined);
    if (present.length < 2) return undefined;
    const total = present.reduce((sum, entry) => sum + entry, 0);
    if (total <= 0) return undefined;
    (Object.keys(probabilities) as (keyof StateProbabilities)[]).forEach(key => {
        const entry = probabilities[key];
        if (entry !== undefined) probabilities[key] = Math.round((entry / total) * 100);
    });
    return probabilities;
}

function estimateFromRecord(record: Record<string, unknown>, depth: number): Estimate | null {
    const nestedKeys = ['research', 'researchEstimate', 'estimate', 'estimatedState', 'classification', 'result', 'activityEstimate', 'threeStateEstimate'];
    if (depth < 2) {
        for (const key of nestedKeys) {
            const nested = record[key];
            if (isRecord(nested)) {
                const fromNested = estimateFromRecord(nested, depth + 1);
                if (fromNested && fromNested.kind !== 'unknown') {
                    const outerConfidence = normalizeConfidence(
                        record.estimateConfidence ?? record.estimatedConfidence ?? record.confidence
                    );
                    return {
                        ...fromNested,
                        confidence: fromNested.confidence ?? outerConfidence,
                        samples: fromNested.samples ?? finiteNumber(record.samples ?? record.sampleCount)
                    };
                }
            }
        }
    }

    const probabilities = parseProbabilities(
        record.probabilities ?? record.stateProbabilities ?? record.estimateProbabilities ?? record.scores
    );
    const stateText = firstString(record, [
        'estimatedState',
        'estimateState',
        'activityState',
        'deviceState',
        'threeState',
        'stateEstimate',
        'estimate',
        'label',
        'kind',
        'state'
    ]);
    let kind = normalizeEstimateKind(stateText);
    let confidence = normalizeConfidence(
        record.estimateConfidence ?? record.estimatedConfidence ?? record.confidence ?? record.confidenceScore
    );

    if (!kind && probabilities) {
        const entries: [EstimateKind, number][] = [
            ['foreground', probabilities.foreground ?? -1],
            ['screen-on', probabilities.screenOn ?? -1],
            ['standby', probabilities.standby ?? -1],
            ['offline', probabilities.offline ?? -1]
        ];
        entries.sort((a, b) => b[1] - a[1]);
        if (entries[0][1] >= 0) {
            kind = entries[0][0];
            if (confidence === undefined) confidence = Math.round(entries[0][1]);
        }
    }

    if (!kind) return null;
    const threeState = kind === 'foreground' || kind === 'screen-on' || probabilities !== undefined ||
        firstString(record, ['estimatedState', 'estimateState', 'activityState', 'threeState', 'stateEstimate']) !== null;
    return {
        kind,
        label: KIND_LABELS[kind],
        rawLabel: stateText,
        confidence,
        samples: finiteNumber(record.samples ?? record.sampleCount ?? record.sample_count),
        source: threeState ? 'three-state' : 'legacy',
        probabilities
    };
}

export function parseEstimate(value: unknown): Estimate {
    if (isRecord(value)) {
        const parsed = estimateFromRecord(value, 0);
        if (parsed) return parsed;
    }
    const kind = normalizeEstimateKind(value);
    if (kind) {
        return {
            kind,
            label: KIND_LABELS[kind],
            rawLabel: typeof value === 'string' ? value : null,
            source: kind === 'foreground' || kind === 'screen-on' ? 'three-state' : 'legacy'
        };
    }
    return { kind: 'unknown', label: KIND_LABELS.unknown, rawLabel: null, source: 'none' };
}

export function parseSeparability(value: unknown): Separability | undefined {
    if (typeof value === 'string' && value.trim()) {
        const text = value.trim();
        const lower = text.toLowerCase();
        const verdict = lower === 'usable' || lower.includes('strong') || lower.includes('clear')
            ? 'Strong'
            : lower.includes('moderate') || lower.includes('medium')
                ? 'Moderate'
                : lower.includes('not separable') || lower.includes('inseparable') || lower.includes('no-usable') || lower.includes('no usable') || lower.includes('overlap')
                    ? 'Not separable'
                    : lower.includes('weak') || lower.includes('poor')
                        ? 'Weak'
                        : 'Not enough data';
        return { verdict, detail: text, source: 'server' };
    }
    const numeric = finiteNumber(value);
    if (numeric !== undefined) {
        const score = numeric <= 1 ? numeric * 100 : numeric;
        const verdict = score >= 70 ? 'Strong' : score >= 45 ? 'Moderate' : score >= 25 ? 'Weak' : 'Not separable';
        return {
            verdict,
            detail: `Server separability score ${Math.round(score)} out of 100.`,
            source: 'server',
            score: Math.round(score)
        };
    }
    if (!isRecord(value)) return undefined;
    const nested = value.separability ?? value.signalSeparability ?? value.separation;
    if (nested !== undefined && nested !== value) {
        const parsed = parseSeparability(nested);
        if (parsed) return parsed;
    }
    const text = firstString(value, ['verdict', 'label', 'level', 'separabilityVerdict', 'summary']);
    const scoreRaw = finiteNumber(value.score ?? value.separabilityScore ?? value.separationScore);
    const ratioRaw = finiteNumber(value.ratio ?? value.bandRatio ?? value.separationRatio ?? value.modeRatio);
    const detailText = firstString(value, ['detail', 'description', 'reason', 'message']);
    if (!text && scoreRaw === undefined && ratioRaw === undefined && !detailText) return undefined;
    const fromText = text ? parseSeparability(text) : undefined;
    const fromScore = scoreRaw !== undefined && scoreRaw <= 100 ? parseSeparability(scoreRaw) : undefined;
    const ratioVerdict: Separability['verdict'] | undefined = ratioRaw === undefined
        ? undefined
        : ratioRaw >= 1.8
            ? 'Strong'
            : ratioRaw >= 1.35
                ? 'Moderate'
                : ratioRaw > 1.1
                    ? 'Weak'
                    : 'Not separable';
    const ratioText = ratioRaw !== undefined && ratioRaw > 0 && ratioRaw <= 20 && !(detailText || '').includes('x apart')
        ? ` Mode ratio ${ratioRaw.toFixed(2)}x.`
        : '';
    const overlapRaw = finiteNumber(value.overlap);
    const overlapText = overlapRaw !== undefined && overlapRaw >= 0 && overlapRaw <= 1 && !(detailText || '').includes('overlap')
        ? ` Estimated overlap ${Math.round(overlapRaw * 100)}%.`
        : '';
    return {
        verdict: fromText?.verdict ?? fromScore?.verdict ?? ratioVerdict ?? 'Not enough data',
        detail: `${detailText || text || 'Server reported a separability verdict.'}${ratioText}${overlapText}`,
        source: 'server',
        score: fromScore?.score
    };
}

function deviceLabel(record: Record<string, unknown>, index: number): string {
    if (record.isPrimary === true) return 'Primary device';
    const named = firstString(record, ['label', 'name', 'deviceName', 'model', 'manufacturer', 'type', 'platform']);
    if (named && named.length <= 40 && !named.includes('@')) return named;
    const id = firstString(record, ['jid', 'id', 'deviceId', 'device_id']);
    if (id) {
        const companion = id.match(/:(\d+)@/);
        if (companion && companion[1] === '0') return 'Primary device';
        if (companion) return `Companion device ${companion[1]}`;
    }
    return `Device ${index + 1}`;
}

export function parseDeviceClass(value: unknown): DeviceClassGuess | undefined {
    if (!isRecord(value)) return undefined;
    const raw = firstString(value, ['deviceClass', 'class', 'kind', 'label']);
    if (!raw) return undefined;
    const compact = raw.toLowerCase();
    const deviceClass: DeviceClassGuess['deviceClass'] = compact.includes('ios') || compact.includes('iphone')
        ? 'iOS'
        : compact.includes('android')
            ? 'Android'
            : compact.includes('desktop') || compact.includes('companion')
                ? 'Desktop'
                : 'Unknown';
    const reasonsRaw = value.reasons;
    const reasons = Array.isArray(reasonsRaw)
        ? reasonsRaw.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).slice(0, 5)
        : [];
    return {
        deviceClass,
        label: deviceClass === 'Unknown' ? 'Unknown device class' : `Likely ${deviceClass}`,
        confidence: normalizeConfidence(value.confidence),
        reasons,
        samples: finiteNumber(value.samples)
    };
}

export function normalizeDevice(value: unknown, index: number): NormalizedDevice | null {
    if (!isRecord(value)) return null;
    const estimate = parseEstimate(value);
    const networkRaw = isRecord(value.network) ? value.network : undefined;
    const id = firstString(value, ['jid', 'id', 'deviceId', 'device_id']);
    return {
        key: id ? `device-${index}-${hashKey(id)}` : `device-${index}`,
        label: deviceLabel(value, index),
        estimate,
        rtt: finiteNumber(value.rtt ?? value.lastRtt),
        avg: finiteNumber(value.avg ?? value.smoothedRtt ?? value.averageRtt),
        median: finiteNumber(value.median ?? value.medianRtt),
        network: networkRaw
            ? {
                suspected: networkRaw.suspected === true,
                confidence: normalizeConfidence(networkRaw.confidence),
                baselineMedian: finiteNumber(networkRaw.baselineMedian),
                recentMedian: finiteNumber(networkRaw.recentMedian),
                ratio: finiteNumber(networkRaw.ratio),
                direction: typeof networkRaw.direction === 'string' ? networkRaw.direction : null,
                samples: finiteNumber(networkRaw.samples),
                label: firstString(networkRaw, ['label', 'message']) ?? undefined
            }
            : undefined,
        deviceClass: parseDeviceClass(value.deviceClass ?? value.device_class ?? value.osGuess),
        separability: parseSeparability(
            value.separability ?? value.signalSeparability ?? value.separation ??
            (isRecord(value.research) ? value.research.separability : undefined) ??
            (isRecord(value.researchEstimate) ? value.researchEstimate.separability : undefined)
        )
    };
}

export function normalizeDevices(value: unknown): NormalizedDevice[] {
    if (!Array.isArray(value)) return [];
    const devices: NormalizedDevice[] = [];
    value.forEach((entry, index) => {
        const device = normalizeDevice(entry, index);
        if (device) devices.push(device);
    });
    return devices;
}

export function summaryEstimate(contactEstimate: Estimate, devices: NormalizedDevice[]): Estimate {
    if (contactEstimate.kind !== 'unknown') return contactEstimate;
    let best: Estimate | null = null;
    for (const device of devices) {
        if (!best || ESTIMATE_PRIORITY.indexOf(device.estimate.kind) < ESTIMATE_PRIORITY.indexOf(best.kind)) {
            best = device.estimate;
        }
    }
    return best ?? contactEstimate;
}

export function isCompatible(truth: GroundTruth, kind: EstimateKind): boolean {
    if (truth === 'in-hand') return kind === 'foreground' || kind === 'screen-on' || kind === 'online';
    if (truth === 'locked') return kind === 'standby';
    return kind === 'offline';
}

export interface ConfusionSummary {
    total: number;
    correct: number;
    decided: number;
    decidedCorrect: number;
    accuracy?: number;
    decidedAccuracy?: number;
    matrix: Record<GroundTruth, Record<string, number>>;
    rowTotals: Record<GroundTruth, number>;
    rowCorrect: Record<GroundTruth, number>;
}

export function summarizeLabels(labels: LabelRecord[]): ConfusionSummary {
    const matrix: Record<GroundTruth, Record<string, number>> = {
        'in-hand': {},
        locked: {},
        airplane: {}
    };
    const rowTotals: Record<GroundTruth, number> = { 'in-hand': 0, locked: 0, airplane: 0 };
    const rowCorrect: Record<GroundTruth, number> = { 'in-hand': 0, locked: 0, airplane: 0 };
    let correct = 0;
    let decided = 0;
    let decidedCorrect = 0;
    labels.forEach(label => {
        const column = MATRIX_COLUMNS.find(entry => entry.kinds.includes(label.estimateKind)) ?? MATRIX_COLUMNS[4];
        matrix[label.truth][column.key] = (matrix[label.truth][column.key] || 0) + 1;
        rowTotals[label.truth] += 1;
        const compatible = isCompatible(label.truth, label.estimateKind);
        if (compatible) {
            correct += 1;
            rowCorrect[label.truth] += 1;
        }
        if (column.key !== 'uncertain') {
            decided += 1;
            if (compatible) decidedCorrect += 1;
        }
    });
    return {
        total: labels.length,
        correct,
        decided,
        decidedCorrect,
        accuracy: labels.length ? Math.round((correct / labels.length) * 100) : undefined,
        decidedAccuracy: decided ? Math.round((decidedCorrect / decided) * 100) : undefined,
        matrix,
        rowTotals,
        rowCorrect
    };
}

function medianOf(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quartile(values: number[], fraction: number): number {
    const sorted = [...values].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(fraction * sorted.length)));
    return sorted[index];
}

export function deriveSeparability(input: {
    server?: Separability;
    points: RttPoint[];
    labels: LabelRecord[];
}): Separability {
    const summary = summarizeLabels(input.labels);
    const labelNote = summary.decided >= 6 && summary.decidedAccuracy !== undefined
        ? ` Labelled samples so far: ${summary.decidedCorrect} of ${summary.decided} decided labels matched (${summary.decidedAccuracy}%).`
        : '';

    if (input.server) {
        return { ...input.server, detail: `${input.server.detail}${labelNote}` };
    }

    const active: number[] = [];
    const standby: number[] = [];
    input.points.forEach(point => {
        if (!Number.isFinite(point.rtt) || point.rtt <= 0) return;
        const kind = normalizeEstimateKind(point.state);
        if (kind === 'foreground' || kind === 'screen-on' || kind === 'online') active.push(point.rtt);
        if (kind === 'standby') standby.push(point.rtt);
    });

    if (active.length >= 5 && standby.length >= 5) {
        const activeMedian = medianOf(active);
        const standbyMedian = medianOf(standby);
        const ratio = activeMedian > 0 ? standbyMedian / activeMedian : 0;
        const activeHigh = quartile(active, 0.75);
        const standbyLow = quartile(standby, 0.25);
        const bandsApart = standbyLow > activeHigh;
        let verdict: Separability['verdict'];
        if (ratio >= 1.8 && bandsApart) verdict = 'Strong';
        else if (ratio >= 1.35 || (ratio >= 1.2 && bandsApart)) verdict = 'Moderate';
        else if (ratio > 1.1) verdict = 'Weak';
        else verdict = 'Not separable';
        if (summary.decided >= 9 && summary.decidedAccuracy !== undefined && summary.decidedAccuracy < 50 && verdict === 'Strong') {
            verdict = 'Weak';
        }
        return {
            verdict,
            detail:
                `Active median ${Math.round(activeMedian)} ms (${active.length} samples) versus standby median ` +
                `${Math.round(standbyMedian)} ms (${standby.length} samples), ratio ${ratio.toFixed(2)}x. ` +
                `${bandsApart ? 'The middle halves of the two bands do not overlap.' : 'The middle halves of the two bands overlap.'}` +
                labelNote,
            source: 'local-rtt'
        };
    }

    if (summary.decided >= 9 && summary.decidedAccuracy !== undefined) {
        const accuracy = summary.decidedAccuracy;
        const verdict = accuracy >= 80 ? 'Strong' : accuracy >= 65 ? 'Moderate' : accuracy >= 50 ? 'Weak' : 'Not separable';
        return {
            verdict,
            detail: `Based on labelled samples only, because there are not enough active and standby timing samples yet.${labelNote}`,
            source: 'labels'
        };
    }

    return {
        verdict: 'Not enough data',
        detail:
            'Needs timing samples in both an active state and standby, or at least 9 decided ground-truth labels. ' +
            'Label the phone in-hand, locked, and in airplane mode to measure this honestly.' +
            labelNote,
        source: 'none'
    };
}

export function hashKey(value: string): string {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

const LABELS_KEY = 'groundTruthLabels.v1';
const SLOW_PROBE_KEY = 'slowProbePrefs.v1';
const MAX_LABELS = 2000;

function readJson(storage: Storage | undefined, key: string): unknown {
    try {
        if (!storage) return null;
        const raw = storage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function sessionStore(): Storage | undefined {
    try {
        return window.sessionStorage;
    } catch {
        return undefined;
    }
}

function localStore(): Storage | undefined {
    try {
        return window.localStorage;
    } catch {
        return undefined;
    }
}

function isLabelRecord(value: unknown): value is LabelRecord {
    if (!isRecord(value)) return false;
    return typeof value.id === 'string' &&
        typeof value.contactKey === 'string' &&
        (value.truth === 'in-hand' || value.truth === 'locked' || value.truth === 'airplane') &&
        typeof value.estimateKind === 'string' &&
        typeof value.estimateLabel === 'string' &&
        typeof value.at === 'number' && Number.isFinite(value.at);
}

export function loadLabels(contactId: string): LabelRecord[] {
    const contactKey = hashKey(contactId);
    const parsed = readJson(sessionStore(), LABELS_KEY);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isLabelRecord).filter(label => label.contactKey === contactKey);
}

export function saveLabel(contactId: string, truth: GroundTruth, estimate: Estimate): LabelRecord[] {
    const contactKey = hashKey(contactId);
    const parsed = readJson(sessionStore(), LABELS_KEY);
    const existing = Array.isArray(parsed) ? parsed.filter(isLabelRecord) : [];
    const record: LabelRecord = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        contactKey,
        truth,
        estimateKind: estimate.kind,
        estimateLabel: estimate.label,
        confidence: estimate.confidence,
        at: Date.now()
    };
    const next = [...existing, record].slice(-MAX_LABELS);
    try {
        sessionStore()?.setItem(LABELS_KEY, JSON.stringify(next));
    } catch {
        return next.filter(label => label.contactKey === contactKey);
    }
    return next.filter(label => label.contactKey === contactKey);
}

export function clearLabels(contactId: string): void {
    const contactKey = hashKey(contactId);
    const parsed = readJson(sessionStore(), LABELS_KEY);
    const existing = Array.isArray(parsed) ? parsed.filter(isLabelRecord) : [];
    const next = existing.filter(label => label.contactKey !== contactKey);
    try {
        if (next.length) sessionStore()?.setItem(LABELS_KEY, JSON.stringify(next));
        else sessionStore()?.removeItem(LABELS_KEY);
    } catch {
        return;
    }
}

export function loadSlowProbePref(contactId: string): boolean {
    const parsed = readJson(localStore(), SLOW_PROBE_KEY);
    if (!isRecord(parsed)) return false;
    return parsed[hashKey(contactId)] === true;
}

export function saveSlowProbePref(contactId: string, enabled: boolean): void {
    const parsed = readJson(localStore(), SLOW_PROBE_KEY);
    const prefs: Record<string, boolean> = isRecord(parsed)
        ? Object.fromEntries(Object.entries(parsed).filter(([, value]) => value === true)) as Record<string, boolean>
        : {};
    if (enabled) prefs[hashKey(contactId)] = true;
    else delete prefs[hashKey(contactId)];
    try {
        if (Object.keys(prefs).length) localStore()?.setItem(SLOW_PROBE_KEY, JSON.stringify(prefs));
        else localStore()?.removeItem(SLOW_PROBE_KEY);
    } catch {
        return;
    }
}

export function parseSlowProbe(value: unknown): { slowProbe?: boolean; intervalMs?: number } {
    if (!isRecord(value)) return {};
    const intervalMs = finiteNumber(
        value.probeIntervalMs ?? value.intervalMs ?? value.probeInterval ?? value.slowProbeIntervalMs
    );
    const flag = value.slowProbe ?? value.samsungSlowProbe ?? value.slowProbeEnabled ?? value.slowProbeMode ?? value.enabled;
    const profile = firstString(value, ['probeProfile', 'profile']);
    let slowProbe: boolean | undefined;
    if (typeof flag === 'boolean') slowProbe = flag;
    else if (profile && /samsung|slow/i.test(profile)) slowProbe = true;
    else if (intervalMs !== undefined) slowProbe = intervalMs >= 20000;
    return { slowProbe, intervalMs };
}
