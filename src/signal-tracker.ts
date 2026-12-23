import WebSocket from 'ws';
import { RttClassifier } from './stats.js';
import { NetworkChangeDetector } from './network.js';
import { assessDeviceClass } from './device-class.js';
import { maskId } from './privacy.js';

export type ProbeMethod = 'reaction' | 'message';

const PROBE_INTERVAL_MS = 4000;
const MIN_PROBE_GAP_MS = 500;
const DEFAULT_PROBE_TIMEOUT_MS = 15000;
const MAX_PROBE_TIMEOUT_MS = 30000;
const SEND_TIMEOUT_MS = 10000;
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 60000;

interface DeviceMetrics {
    recentRtts: number[];
    state: string;
    lastRtt: number;
    lastUpdate: number;
    classifier: RttClassifier;
    network: NetworkChangeDetector;
    confidence: number;
}

interface JsonRpcMessage {
    jsonrpc: string;
    method?: string;
    params?: {
        envelope?: {
            source?: string;
            sourceNumber?: string;
            timestamp?: number;
            receiptMessage?: {
                when: number;
                isDelivery: boolean;
                isRead: boolean;
                timestamps: number[];
            };
        };
    };
}

interface PendingProbe {
    startMono: number;
    timeout: NodeJS.Timeout | null;
    resolve: () => void;
}

class TrackerLogger {
    private isDebugMode: boolean;

    constructor(debugMode: boolean = false) {
        this.isDebugMode = debugMode;
    }

    setDebugMode(enabled: boolean) {
        this.isDebugMode = enabled;
    }

    debug(...args: any[]) {
        if (this.isDebugMode) {
            console.log('[SIGNAL]', ...args);
        }
    }

    info(...args: any[]) {
        console.log('[SIGNAL]', ...args);
    }
}

const logger = new TrackerLogger(false);

function digitsOnly(value: string): string {
    return value.replace(/[^\d]/g, '');
}

export class SignalTracker {
    private apiUrl: string;
    private senderNumber: string;
    private targetNumber: string;
    private isTracking: boolean = false;
    private generation: number = 0;
    private deviceMetrics: Map<string, DeviceMetrics> = new Map();
    private probeMethod: ProbeMethod = 'reaction';
    private ws: WebSocket | null = null;
    private reconnectTimeout: NodeJS.Timeout | null = null;
    private reconnectAttempts: number = 0;
    private pendingProbe: PendingProbe | null = null;
    public onUpdate?: (data: any) => void;

    constructor(
        apiUrl: string,
        senderNumber: string,
        targetNumber: string,
        debugMode: boolean = false
    ) {
        this.apiUrl = apiUrl.replace(/\/$/, '');
        this.senderNumber = senderNumber;
        this.targetNumber = targetNumber;
        logger.setDebugMode(debugMode);
    }

    public setProbeMethod(method: ProbeMethod) {
        this.probeMethod = method;
        logger.info(`Probe method changed to: ${method}`);
    }

    public getProbeMethod(): ProbeMethod {
        return this.probeMethod;
    }

    private isCurrent(generation: number): boolean {
        return this.isTracking && generation === this.generation;
    }

    public async startTracking() {
        if (this.isTracking) return;
        this.isTracking = true;
        const generation = ++this.generation;
        this.reconnectAttempts = 0;
        logger.info(`Tracking started for ${maskId(this.targetNumber)}`);
        logger.info(`Probe method: ${this.probeMethod}`);

        if (this.onUpdate) {
            this.onUpdate({
                devices: [],
                deviceCount: 1,
                presence: null,
                median: 0,
                threshold: 0
            });
        }

        this.connectWebSocket(generation);
        void this.probeLoop(generation);
    }

    private connectWebSocket(generation: number) {
        if (!this.isCurrent(generation)) return;
        if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

        const wsUrl = this.apiUrl.replace(/^http/, 'ws') + '/v1/receive/' + encodeURIComponent(this.senderNumber);
        logger.debug(`Connecting WebSocket to ${wsUrl}`);

        let socket: WebSocket;
        try {
            socket = new WebSocket(wsUrl);
        } catch (err) {
            logger.debug('Error creating WebSocket:', err);
            this.scheduleReconnect(generation);
            return;
        }
        this.ws = socket;

        socket.on('open', () => {
            if (this.ws !== socket || !this.isCurrent(generation)) return;
            this.reconnectAttempts = 0;
            logger.info('WebSocket connected for receiving receipts');
        });

        socket.on('message', (data: WebSocket.Data) => {
            if (this.ws !== socket || !this.isCurrent(generation)) return;
            try {
                const message = JSON.parse(data.toString()) as JsonRpcMessage;
                this.processJsonRpcMessage(message);
            } catch (err) {
                logger.debug('Error parsing WebSocket message:', err);
            }
        });

        socket.on('close', () => {
            if (this.ws !== socket) return;
            this.ws = null;
            logger.debug('WebSocket closed');
            this.scheduleReconnect(generation);
        });

        socket.on('error', (err) => {
            if (this.ws !== socket) return;
            logger.debug('WebSocket error:', err);
        });
    }

    private scheduleReconnect(generation: number) {
        if (!this.isCurrent(generation) || this.reconnectTimeout) return;
        const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempts);
        this.reconnectAttempts++;
        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null;
            if (this.isCurrent(generation)) {
                logger.debug('Reconnecting WebSocket...');
                this.connectWebSocket(generation);
            }
        }, delay);
        this.reconnectTimeout.unref?.();
    }

    private processJsonRpcMessage(message: any) {
        const envelope = message.params?.envelope || message.envelope;
        if (!envelope) {
            logger.debug('No envelope in message');
            return;
        }

        const sourceNumber = envelope.sourceNumber || envelope.source;
        if (!envelope.receiptMessage?.isDelivery) return;
        logger.debug(`Delivery receipt from ${maskId(String(sourceNumber || ''))}`);

        const pending = this.pendingProbe;
        if (!pending || !sourceNumber || digitsOnly(String(sourceNumber)) !== digitsOnly(this.targetNumber)) return;

        const rtt = Math.max(1, Math.round(performance.now() - pending.startMono));
        logger.info(`Delivery receipt matched! RTT: ${rtt}ms`);
        this.settlePendingProbe(pending);
        this.addMeasurementForDevice(this.targetNumber, rtt);
    }

    private settlePendingProbe(pending: PendingProbe) {
        if (pending.timeout) clearTimeout(pending.timeout);
        if (this.pendingProbe === pending) this.pendingProbe = null;
        pending.resolve();
    }

    private async probeLoop(generation: number) {
        while (this.isCurrent(generation)) {
            const cycleStart = performance.now();
            try {
                await this.sendSerializedProbe(generation);
            } catch (err) {
                logger.debug('Error sending probe:', err);
            }
            if (!this.isCurrent(generation)) return;
            const elapsed = performance.now() - cycleStart;
            const delay = Math.max(MIN_PROBE_GAP_MS, PROBE_INTERVAL_MS - elapsed);
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, delay);
                timer.unref?.();
            });
        }
    }

    private probeTimeoutMs(): number {
        const metrics = this.deviceMetrics.get(this.targetNumber);
        if (!metrics) return DEFAULT_PROBE_TIMEOUT_MS;
        const snap = metrics.classifier.snapshot();
        if (snap.samples < 12 || snap.median <= 0) return DEFAULT_PROBE_TIMEOUT_MS;
        return Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(DEFAULT_PROBE_TIMEOUT_MS, Math.round(snap.median * 6)));
    }

    private sendSerializedProbe(generation: number): Promise<void> {
        return new Promise<void>((resolve) => {
            const pending: PendingProbe = {
                startMono: performance.now(),
                timeout: null,
                resolve
            };
            this.pendingProbe = pending;
            pending.timeout = setTimeout(() => {
                if (this.pendingProbe !== pending) return;
                const elapsed = Math.round(performance.now() - pending.startMono);
                logger.debug(`Probe timeout after ${elapsed}ms`);
                this.settlePendingProbe(pending);
                if (this.isCurrent(generation)) this.markDeviceOffline(this.targetNumber, elapsed);
            }, this.probeTimeoutMs());

            void this.sendProbe().then((sent) => {
                if (!sent && this.pendingProbe === pending) {
                    logger.debug('Probe send failed locally; not marking device offline');
                    this.settlePendingProbe(pending);
                }
            }).catch((err) => {
                logger.debug('Error sending probe:', err);
                if (this.pendingProbe === pending) this.settlePendingProbe(pending);
            });
        });
    }

    private async sendProbe(): Promise<boolean> {
        if (this.probeMethod === 'reaction') {
            return this.sendReactionProbe();
        }
        return this.sendMessageProbe();
    }

    private async sendReactionProbe(): Promise<boolean> {
        const timestamp = Date.now();
        const reactions = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
        const randomReaction = reactions[Math.floor(Math.random() * reactions.length)];

        try {
            const response = await fetch(`${this.apiUrl}/v1/reactions/${encodeURIComponent(this.senderNumber)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
                body: JSON.stringify({
                    reaction: randomReaction,
                    recipient: this.targetNumber,
                    target_author: this.targetNumber,
                    timestamp: timestamp - 86400000
                })
            });

            if (response.ok || response.status === 204) {
                logger.debug(`Reaction probe sent: ${randomReaction}`);
                return true;
            }
            const errorText = await response.text().catch(() => '');
            logger.debug(`Failed to send reaction probe: ${response.status} - ${errorText}`);
            return false;
        } catch (err) {
            logger.debug('Error sending reaction probe:', err);
            return false;
        }
    }

    private async sendMessageProbe(): Promise<boolean> {
        try {
            const response = await fetch(`${this.apiUrl}/v2/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
                body: JSON.stringify({
                    number: this.senderNumber,
                    recipients: [this.targetNumber],
                    message: '\u200B'
                })
            });

            if (response.ok) {
                logger.debug('Message probe sent');
                return true;
            }
            const errorText = await response.text().catch(() => '');
            logger.debug(`Failed to send message probe: ${response.status} - ${errorText}`);
            return false;
        } catch (err) {
            logger.debug('Error sending message probe:', err);
            return false;
        }
    }

    private metricsFor(identifier: string, initialState: string, rtt: number): DeviceMetrics {
        let metrics = this.deviceMetrics.get(identifier);
        if (!metrics) {
            metrics = {
                recentRtts: [],
                state: initialState,
                lastRtt: rtt,
                lastUpdate: Date.now(),
                classifier: new RttClassifier(),
                network: new NetworkChangeDetector(),
                confidence: 0
            };
            this.deviceMetrics.set(identifier, metrics);
        }
        return metrics;
    }

    private markDeviceOffline(identifier: string, timeout: number) {
        const metrics = this.metricsFor(identifier, 'OFFLINE', timeout);
        const result = metrics.classifier.markOffline();
        metrics.state = result.state;
        metrics.confidence = result.confidence;
        metrics.lastRtt = timeout;
        metrics.lastUpdate = Date.now();
        logger.info(`Device ${maskId(identifier)} marked as OFFLINE (no receipt after ${timeout}ms)`);
        this.sendUpdate();
    }

    private addMeasurementForDevice(identifier: string, rtt: number) {
        const metrics = this.metricsFor(identifier, 'Calibrating...', rtt);
        const result = metrics.classifier.add(rtt, Date.now());
        metrics.network.add(rtt, Date.now());
        metrics.state = result.state;
        metrics.confidence = result.confidence;
        metrics.lastRtt = rtt;
        metrics.lastUpdate = Date.now();
        if (result.accepted) {
            metrics.recentRtts.push(rtt);
            if (metrics.recentRtts.length > 3) metrics.recentRtts.shift();
        }
        logger.info(`${maskId(identifier)}: ${metrics.state} confidence=${result.confidence}% RTT=${rtt}ms smoothed=${result.smoothedRtt.toFixed(0)}ms`);
        this.sendUpdate();
    }

    private sendUpdate() {
        const now = Date.now();
        const devices = Array.from(this.deviceMetrics.entries()).map(([id, metrics]) => {
            const snap = metrics.classifier.snapshot(now);
            return {
                jid: id,
                state: metrics.state,
                rtt: metrics.lastRtt,
                confidence: snap.confidence, research: snap.research,
                median: snap.median,
                samples: snap.samples,
                threshold: snap.threshold,
                thresholdLow: snap.thresholdLow,
                thresholdHigh: snap.thresholdHigh,
                smoothedRtt: snap.smoothedRtt,
                rejectedOutliers: snap.rejectedOutliers,
                pendingState: snap.pendingState,
                network: metrics.network.snapshot(),
                deviceClass: assessDeviceClass({
                    samples: snap.samples,
                    medianRtt: snap.median,
                    madRtt: snap.mad,
                    isPrimary: null,
                    receiptTypes: { delivery: snap.samples },
                    separability: snap.research.separability
                }),
                avg: snap.smoothedRtt || (metrics.recentRtts.length
                    ? metrics.recentRtts.reduce((a, b) => a + b, 0) / metrics.recentRtts.length
                    : 0)
            };
        });
        const target = devices[0];
        if (this.onUpdate) {
            this.onUpdate({
                devices,
                deviceCount: 1,
                presence: null,
                median: target?.median || 0,
                threshold: target?.threshold || 0
            });
        }
    }

    public stopTracking() {
        this.generation++;
        this.isTracking = false;

        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        this.reconnectAttempts = 0;

        if (this.pendingProbe) {
            this.settlePendingProbe(this.pendingProbe);
        }

        const socket = this.ws;
        this.ws = null;
        if (socket) {
            socket.removeAllListeners();
            if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
            else if (socket.readyState === WebSocket.OPEN) socket.close();
        }

        logger.info('Tracking stopped');
    }
}

export async function getSignalAccounts(apiUrl: string): Promise<string[]> {
    try {
        const response = await fetch(`${apiUrl}/v1/accounts`, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
        if (response.ok) {
            const data = await response.json();
            return data.map((acc: any) => acc.number || acc);
        }
    } catch (err) {
        console.error('[SIGNAL] Failed to get accounts:', err);
    }
    return [];
}

export function getSignalQrLinkUrl(apiUrl: string, deviceName: string = 'activity-tracker'): string {
    return `${apiUrl}/v1/qrcodelink?device_name=${encodeURIComponent(deviceName)}`;
}

export async function checkSignalNumber(
    apiUrl: string,
    senderNumber: string,
    targetNumber: string
): Promise<{ registered: boolean; error?: string }> {
    try {
        const response = await fetch(
            `${apiUrl}/v1/search/${encodeURIComponent(senderNumber)}?numbers=${encodeURIComponent(targetNumber)}`,
            { signal: AbortSignal.timeout(30000) }
        );

        if (response.ok) {
            const results = await response.json();
            if (Array.isArray(results) && results.length > 0) {
                const result = results[0];
                if (result.registered) {
                    return { registered: true };
                } else {
                    return {
                        registered: false,
                        error: 'Number is not registered on Signal or has privacy settings blocking discovery'
                    };
                }
            }
        }

        return { registered: false, error: 'Failed to check Signal registration status' };
    } catch (err) {
        return { registered: false, error: `Signal API error: ${err}` };
    }
}
