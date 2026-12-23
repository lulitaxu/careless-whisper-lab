import '@whiskeysockets/baileys';
import { WASocket, proto } from '@whiskeysockets/baileys';
import { pino } from 'pino';
import { RttClassifier } from './stats.js';
import { maskId } from './privacy.js';

const logger = pino({
    level: process.argv.includes('--debug') ? 'debug' : 'silent'
});

export type ProbeMethod = 'delete' | 'reaction';

const PROBE_INTERVAL_MS = 2500;
const MIN_PROBE_GAP_MS = 500;
const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const MAX_PROBE_TIMEOUT_MS = 25000;
const BUFFERED_ACK_TTL_MS = 30000;
const MAX_BUFFERED_ACKS = 64;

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
            console.log(...args);
        }
    }

    info(...args: any[]) {
        console.log(...args);
    }

    formatDeviceState(jid: string, rtt: number, smoothedRtt: number, median: number, threshold: number, state: string) {
        const stateColor = state === 'Online' ? '🟢' : state === 'Standby' ? '🟡' : state === 'OFFLINE' ? '🔴' : '⚪';
        const timestamp = new Date().toLocaleTimeString('de-DE');
        const boxWidth = 62;
        const header = `${stateColor} Device Status Update - ${timestamp}`;
        const jidLine = `JID:        ${jid}`;
        const statusLine = `Status:     ${state}`;
        const rttLine = `RTT:        ${rtt}ms`;
        const smoothedLine = `Smoothed:   ${smoothedRtt.toFixed(0)}ms`;
        const medianLine = `Median:     ${median.toFixed(0)}ms`;
        const thresholdLine = `Threshold:  ${threshold.toFixed(0)}ms`;

        console.log(`\n╔════════════════════════════════════════════════════════════════╗`);
        console.log(`║ ${header.padEnd(boxWidth)} ║`);
        console.log(`╠════════════════════════════════════════════════════════════════╣`);
        console.log(`║ ${jidLine.padEnd(boxWidth)} ║`);
        console.log(`║ ${statusLine.padEnd(boxWidth)} ║`);
        console.log(`║ ${rttLine.padEnd(boxWidth)} ║`);
        console.log(`║ ${smoothedLine.padEnd(boxWidth)} ║`);
        console.log(`║ ${medianLine.padEnd(boxWidth)} ║`);
        console.log(`║ ${thresholdLine.padEnd(boxWidth)} ║`);
        console.log(`╚════════════════════════════════════════════════════════════════╝\n`);
    }
}

const trackerLogger = new TrackerLogger();

interface DeviceMetrics {
    recentRtts: number[];
    state: string;
    lastRtt: number;
    lastUpdate: number;
    classifier: RttClassifier;
    confidence: number;
}

interface ProbeRecord {
    startMono: number;
    acked: boolean;
    resolve: () => void;
    timeout: NodeJS.Timeout | null;
}

interface BufferedAck {
    atMono: number;
}

function baseNumber(jid: string): string {
    return jid.split('@')[0].split(':')[0];
}

function canonicalJid(jid: string): string {
    const server = jid.split('@')[1];
    return server ? `${baseNumber(jid)}@${server}` : baseNumber(jid);
}

export class WhatsAppTracker {
    private sock: WASocket;
    private targetJid: string;
    private targetBase: string;
    private isTracking: boolean = false;
    private generation: number = 0;
    private deviceMetrics: Map<string, DeviceMetrics> = new Map();
    private probes: Map<string, ProbeRecord> = new Map();
    private bufferedAcks: Map<string, BufferedAck> = new Map();
    private lastPresence: string | null = null;
    private probeMethod: ProbeMethod = 'delete';
    private deleteTimeouts = 0;
    public onUpdate?: (data: any) => void;
    private listeners: Array<() => void> = [];

    constructor(sock: WASocket, targetJid: string, debugMode: boolean = false) {
        this.sock = sock;
        this.targetJid = canonicalJid(targetJid);
        this.targetBase = baseNumber(targetJid);
        trackerLogger.setDebugMode(debugMode);
    }

    public setProbeMethod(method: ProbeMethod) {
        this.probeMethod = method;
        trackerLogger.info(`\n🔄 Probe method changed to: ${method === 'delete' ? 'Delete' : 'Reaction'}\n`);
    }

    public getProbeMethod(): ProbeMethod {
        return this.probeMethod;
    }

    private listen(emitter: any, event: string, handler: (...args: any[]) => void) {
        emitter.on(event, handler);
        this.listeners.push(() => {
            if (typeof emitter.off === 'function') emitter.off(event, handler);
            else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, handler);
            else if (typeof emitter.removeEventListener === 'function') emitter.removeEventListener(event, handler);
        });
    }

    private isCurrent(generation: number): boolean {
        return this.isTracking && generation === this.generation;
    }

    public async startTracking() {
        if (this.isTracking) return;
        this.isTracking = true;
        const generation = ++this.generation;
        trackerLogger.info(`\n✅ Tracking started for ${maskId(this.targetJid)}`);
        trackerLogger.info(`Probe method: ${this.probeMethod === 'delete' ? 'Delete' : 'Reaction'}\n`);

        const onMessages = (updates: any) => {
            if (!this.isCurrent(generation)) return;
            for (const update of updates) {
                if (update.key.remoteJid && update.key.fromMe && (baseNumber(update.key.remoteJid) === this.targetBase || (update.key.id && this.probes.has(update.key.id)))) {
                    this.analyzeUpdate(update);
                }
            }
        };
        this.listen(this.sock.ev, 'messages.update', onMessages);

        const onReceipt = (node: any) => {
            if (this.isCurrent(generation)) this.handleRawReceipt(node);
        };
        this.listen(this.sock.ws, 'CB:receipt', onReceipt);
        const onReceiptUpdate = (updates: any) => {
            if (!this.isCurrent(generation)) return;
            for (const update of updates || []) {
                const msgId = update.key?.id;
                const fromJid = update.key?.remoteJid || update.key?.participant || this.targetJid;
                if (msgId && this.probes.has(msgId)) this.processAck(msgId, fromJid, 'receipt_update');
            }
        };
        this.listen(this.sock.ev, 'message-receipt.update', onReceiptUpdate);

        const onPresence = (update: any) => {
            if (!this.isCurrent(generation) || !update.presences) return;
            for (const [jid, presenceData] of Object.entries<any>(update.presences)) {
                if (baseNumber(jid) === this.targetBase && presenceData?.lastKnownPresence) {
                    this.lastPresence = presenceData.lastKnownPresence;
                    trackerLogger.debug(`[PRESENCE] Stored presence from ${maskId(jid)}: ${this.lastPresence}`);
                    break;
                }
            }
        };
        this.listen(this.sock.ev, 'presence.update', onPresence);

        try {
            await this.sock.presenceSubscribe(this.targetJid);
            trackerLogger.debug(`[PRESENCE] Successfully subscribed to presence for ${maskId(this.targetJid)}`);
        } catch (err) {
            trackerLogger.debug('[PRESENCE] Error subscribing to presence:', err);
        }

        if (!this.isCurrent(generation)) return;

        if (this.onUpdate) {
            this.onUpdate({
                devices: [],
                deviceCount: 1,
                presence: this.lastPresence,
                median: 0,
                threshold: 0
            });
        }

        void this.probeLoop(generation);
    }

    private async probeLoop(generation: number) {
        while (this.isCurrent(generation)) {
            const cycleStart = performance.now();
            try {
                await this.sendProbe(generation);
            } catch (err) {
                logger.error(err, 'Error sending probe');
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

    private async sendProbe(generation: number) {
        if (this.probeMethod === 'delete') {
            await this.sendDeleteProbe(generation);
        } else {
            await this.sendReactionProbe(generation);
        }
    }

    private async sendDeleteProbe(generation: number) {
        const prefixes = ['3EB0', 'BAE5', 'F1D2', 'A9C4', '7E8B', 'C3F9', '2D6A'];
        const randomPrefix = prefixes[Math.floor(Math.random() * prefixes.length)];
        const randomSuffix = Math.random().toString(36).substring(2, 10).toUpperCase();
        const randomMsgId = randomPrefix + randomSuffix;
        const message = {
            delete: {
                remoteJid: this.targetJid,
                fromMe: true,
                id: randomMsgId,
            }
        };
        trackerLogger.debug(`[PROBE-DELETE] Sending delete probe for message ${randomMsgId}`);
        await this.dispatchProbe(message, generation);
    }

    private async sendReactionProbe(generation: number) {
        const prefixes = ['3EB0', 'BAE5', 'F1D2', 'A9C4', '7E8B', 'C3F9', '2D6A'];
        const randomPrefix = prefixes[Math.floor(Math.random() * prefixes.length)];
        const randomSuffix = Math.random().toString(36).substring(2, 10).toUpperCase();
        const randomMsgId = randomPrefix + randomSuffix;
        const reactions = ['👍', '❤️', '😂', '😮', '😢', '🙏', '👻', '🔥', '✨', ''];
        const randomReaction = reactions[Math.floor(Math.random() * reactions.length)];
        const message = {
            react: {
                text: randomReaction,
                key: {
                    remoteJid: this.targetJid,
                    fromMe: false,
                    id: randomMsgId
                }
            }
        };
        trackerLogger.debug(`[PROBE-REACTION] Sending probe with reaction "${randomReaction}" to message ${randomMsgId}`);
        await this.dispatchProbe(message, generation);
    }

    private probeTimeoutMs(): number {
        const metrics = this.deviceMetrics.get(this.targetJid);
        if (!metrics) return DEFAULT_PROBE_TIMEOUT_MS;
        const snap = metrics.classifier.snapshot();
        if (snap.samples < 12 || snap.median <= 0) return DEFAULT_PROBE_TIMEOUT_MS;
        return Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(DEFAULT_PROBE_TIMEOUT_MS, Math.round(snap.median * 6)));
    }

    private async dispatchProbe(message: any, generation: number) {
        const startMono = performance.now();
        let result: any;
        try {
            result = await this.sock.sendMessage(this.targetJid, message);
        } catch (err) {
            logger.error(err, 'Failed to send probe message');
            return;
        }
        const msgId = result?.key?.id;
        if (!msgId) {
            trackerLogger.debug('[PROBE ERROR] Failed to get message ID from send result');
            return;
        }
        if (!this.isCurrent(generation)) return;
        void this.registerProbe(msgId, startMono, generation);
    }

    private registerProbe(msgId: string, startMono: number, generation: number): Promise<void> {
        return new Promise<void>((resolve) => {
            const record: ProbeRecord = { startMono, acked: false, resolve, timeout: null };
            this.probes.set(msgId, record);
            record.timeout = setTimeout(() => {
                this.probes.delete(msgId);
                if (!record.acked && this.isCurrent(generation)) {
                    const elapsed = Math.round(performance.now() - startMono);
                    if ((this.sock.ws as any)?.isOpen === false) {
                        trackerLogger.debug(`[PROBE TIMEOUT] Socket closed, not marking ${maskId(this.targetJid)} offline`);
                    } else {
                        trackerLogger.debug(`[PROBE TIMEOUT] No CLIENT ACK for ${msgId} after ${elapsed}ms`);
                        if (this.probeMethod === 'delete' && ++this.deleteTimeouts >= 3) {
                            this.probeMethod = 'reaction';
                            trackerLogger.info('Delete probes got no client ack, switching to reaction probes');
                        }
                        this.markDeviceOffline(this.targetJid, elapsed);
                    }
                }
                resolve();
            }, this.probeTimeoutMs());
            const buffered = this.bufferedAcks.get(msgId);
            if (buffered) {
                this.bufferedAcks.delete(msgId);
                if (buffered.atMono >= startMono) this.completeProbe(msgId, record, buffered.atMono);
            }
        });
    }

    private completeProbe(msgId: string, record: ProbeRecord, ackMono: number) {
        if (record.acked) return;
        record.acked = true;
        if (record.timeout) clearTimeout(record.timeout);
        this.probes.delete(msgId);
        const rtt = Math.max(1, Math.round(ackMono - record.startMono));
        trackerLogger.debug(`[TRACKING] ACK received for ${msgId} from ${maskId(this.targetJid)}, RTT: ${rtt}ms`);
        this.addMeasurementForDevice(this.targetJid, rtt);
        record.resolve();
    }

    private handleRawReceipt(node: any) {
        try {
            const { attrs } = node;
            if (attrs.type === 'inactive' && attrs.id && attrs.from && (baseNumber(attrs.from) === this.targetBase || this.probes.has(attrs.id))) {
                this.processAck(attrs.id, attrs.from, 'inactive');
            }
        } catch (err) {
            trackerLogger.debug(`[RAW RECEIPT] Error handling receipt: ${err}`);
        }
    }

    private processAck(msgId: string, fromJid: string, type: string) {
        if (!msgId || !fromJid) return;
        if (baseNumber(fromJid) !== this.targetBase && !this.probes.has(msgId)) return;
        const record = this.probes.get(msgId);
        if (!record) {
            const nowMono = performance.now();
            for (const [id, ack] of this.bufferedAcks) {
                if (nowMono - ack.atMono > BUFFERED_ACK_TTL_MS) this.bufferedAcks.delete(id);
            }
            if (this.bufferedAcks.size >= MAX_BUFFERED_ACKS) {
                const oldest = this.bufferedAcks.keys().next().value;
                if (oldest !== undefined) this.bufferedAcks.delete(oldest);
            }
            if (!this.bufferedAcks.has(msgId)) this.bufferedAcks.set(msgId, { atMono: nowMono });
            trackerLogger.debug(`[ACK PROCESS] Buffered early ${type} ack for ${msgId}`);
            return;
        }
        this.completeProbe(msgId, record, performance.now());
    }

    private analyzeUpdate(update: { key: proto.IMessageKey, update: Partial<proto.IWebMessageInfo> }) {
        const status = update.update.status;
        const msgId = update.key.id;
        const fromJid = update.key.remoteJid;
        if (!msgId || !fromJid) return;
        trackerLogger.debug(`[TRACKING] Message Update - ID: ${msgId}, JID: ${maskId(fromJid)}, Status: ${status} (${this.getStatusName(status)})`);
        if (status === 3) {
            this.processAck(msgId, fromJid, 'client_ack');
        }
    }

    private getStatusName(status: number | null | undefined): string {
        switch (status) {
            case 0: return 'ERROR';
            case 1: return 'PENDING';
            case 2: return 'SERVER_ACK';
            case 3: return 'DELIVERY_ACK';
            case 4: return 'READ';
            case 5: return 'PLAYED';
            default: return 'UNKNOWN';
        }
    }

    private metricsFor(jid: string, initialState: string, rtt: number): DeviceMetrics {
        const key = canonicalJid(jid);
        let metrics = this.deviceMetrics.get(key);
        if (!metrics) {
            metrics = {
                recentRtts: [],
                state: initialState,
                lastRtt: rtt,
                lastUpdate: Date.now(),
                classifier: new RttClassifier(),
                confidence: 0
            };
            this.deviceMetrics.set(key, metrics);
        }
        return metrics;
    }

    private markDeviceOffline(jid: string, timeout: number) {
        const metrics = this.metricsFor(jid, 'OFFLINE', timeout);
        const result = metrics.classifier.markOffline();
        metrics.state = result.state;
        metrics.confidence = result.confidence;
        metrics.lastRtt = timeout;
        metrics.lastUpdate = Date.now();
        trackerLogger.info(`\n🔴 Device ${maskId(jid)} marked as OFFLINE (no CLIENT ACK after ${timeout}ms)\n`);
        this.sendUpdate();
    }

    private addMeasurementForDevice(jid: string, rtt: number) {
        const metrics = this.metricsFor(jid, 'Calibrating...', rtt);
        const result = metrics.classifier.add(rtt, Date.now());
        metrics.state = result.state;
        metrics.confidence = result.confidence;
        metrics.lastRtt = rtt;
        metrics.lastUpdate = Date.now();
        if (result.accepted) {
            metrics.recentRtts.push(rtt);
            if (metrics.recentRtts.length > 3) metrics.recentRtts.shift();
        }
        trackerLogger.formatDeviceState(maskId(jid), rtt, result.smoothedRtt, result.median, result.threshold, metrics.state);
        this.sendUpdate();
    }

    private sendUpdate() {
        const now = Date.now();
        const devices = Array.from(this.deviceMetrics.entries()).map(([jid, metrics]) => {
            const snap = metrics.classifier.snapshot(now);
            return {
                jid,
                state: metrics.state,
                rtt: metrics.lastRtt,
                confidence: snap.confidence,
                median: snap.median,
                samples: snap.samples,
                threshold: snap.threshold,
                thresholdLow: snap.thresholdLow,
                thresholdHigh: snap.thresholdHigh,
                smoothedRtt: snap.smoothedRtt,
                rejectedOutliers: snap.rejectedOutliers,
                pendingState: snap.pendingState,
                avg: snap.smoothedRtt || (metrics.recentRtts.length
                    ? metrics.recentRtts.reduce((a: number, b: number) => a + b, 0) / metrics.recentRtts.length
                    : 0)
            };
        });
        const target = devices.find((device) => device.jid === this.targetJid) ?? devices[0];
        if (this.onUpdate) {
            this.onUpdate({
                devices,
                deviceCount: devices.length || 1,
                presence: this.lastPresence,
                median: target?.median || 0,
                threshold: target?.threshold || 0
            });
        }
    }

    public async getProfilePicture() {
        try {
            return await this.sock.profilePictureUrl(this.targetJid, 'image');
        } catch (err) {
            return null;
        }
    }

    public stopTracking() {
        this.generation++;
        this.isTracking = false;
        for (const off of this.listeners) {
            try { off(); } catch { }
        }
        this.listeners = [];
        for (const record of this.probes.values()) {
            if (record.timeout) clearTimeout(record.timeout);
            record.resolve();
        }
        this.probes.clear();
        this.bufferedAcks.clear();
        logger.info('Stopping tracking');
    }
}
