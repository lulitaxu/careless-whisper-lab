import '@whiskeysockets/baileys';
import { WASocket, proto } from '@whiskeysockets/baileys';
import { pino } from 'pino';
import { RttClassifier } from './stats.js';
import { NetworkChangeDetector } from './network.js';
import { assessDeviceClass } from './device-class.js';
import { maskId } from './privacy.js';

const logger = pino({
    level: process.argv.includes('--debug') ? 'debug' : 'silent'
});

export type ProbeMethod = 'delete' | 'reaction';
export type OwnConnectionState = 'open' | 'closed' | 'connecting' | 'unknown';

export interface OwnConnectionHealth {
    state: OwnConnectionState;
    connected: boolean;
    lastOpenAt: number | null;
    lastCloseAt: number | null;
    lastProbeAt: number | null;
    lastAckAt: number | null;
    lastProbeErrorAt: number | null;
}

export interface SlowProbeModeState {
    enabled: boolean;
    probeIntervalMs: number;
}

export const DEFAULT_PROBE_INTERVAL_MS = 2000;
export const SLOW_PROBE_INTERVAL_MS = 30000;

const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const MAX_PROBE_TIMEOUT_MS = 25000;
const BUFFERED_ACK_TTL_MS = 30000;
const MAX_BUFFERED_ACKS = 64;
const MAX_DEVICES = 16;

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
    lastAckAt: number | null;
    receiptCount: number;
    receiptTypes: Record<string, number>;
    classifier: RttClassifier;
    network: NetworkChangeDetector;
    confidence: number;
}

interface ProbeRecord {
    startMono: number;
    ackedDevices: Set<string>;
    ownOutage: boolean;
    resolved: boolean;
    resolve: () => void;
    timeout: NodeJS.Timeout | null;
}

interface BufferedAck {
    deviceJid: string;
    specifiedDevice: boolean;
    atMono: number;
    receiptType: string;
}

function baseNumber(jid: string): string {
    return jid.split('@')[0].split(':')[0];
}

function canonicalJid(jid: string): string {
    const server = jid.split('@')[1];
    return server ? `${baseNumber(jid)}@${server}` : baseNumber(jid);
}

export function canonicalDeviceJid(jid: unknown): string | null {
    if (typeof jid !== 'string' || jid.length > 128) return null;
    const match = /^([A-Za-z0-9._-]+)(?::(\d{1,3}))?@([A-Za-z0-9.-]+)$/.exec(jid.trim());
    if (!match) return null;
    const device = match[2] === undefined ? 0 : Number.parseInt(match[2], 10);
    return `${match[1]}:${device}@${match[3].toLowerCase()}`;
}

function hasDeviceSuffix(jid: unknown): boolean {
    return typeof jid === 'string' && /^[^@:]+:\d{1,3}@/.test(jid.trim());
}

function deviceNumber(jid: string): number {
    const match = /:(\d+)@/.exec(jid);
    return match ? Number.parseInt(match[1], 10) : 0;
}

export class WhatsAppTracker {
    private sock: WASocket;
    private targetJid: string;
    private targetBase: string;
    private isTracking: boolean = false;
    private generation: number = 0;
    private deviceMetrics: Map<string, DeviceMetrics> = new Map();
    private probes: Map<string, ProbeRecord> = new Map();
    private bufferedAcks: Map<string, BufferedAck[]> = new Map();
    private lastPresence: string | null = null;
    private probeMethod: ProbeMethod = 'delete';
    private slowProbeMode: boolean = false;
    private ownState: OwnConnectionState = 'unknown';
    private lastOpenAt: number | null = null;
    private lastCloseAt: number | null = null;
    private lastProbeAt: number | null = null;
    private lastAckAt: number | null = null;
    private lastAckDeviceJid: string | null = null;
    private lastProbeErrorAt: number | null = null;
    private wakeWaiters: Set<() => void> = new Set();
    public onUpdate?: (data: any) => void;
    private listeners: Array<() => void> = [];

    constructor(sock: WASocket, targetJid: string, debugMode: boolean = false) {
        this.sock = sock;
        this.targetJid = canonicalJid(targetJid);
        this.targetBase = baseNumber(targetJid);
        trackerLogger.setDebugMode(debugMode);
        this.refreshOwnStateFromSocket();
    }

    public setProbeMethod(method: ProbeMethod) {
        this.probeMethod = method;
        trackerLogger.info(`\n🔄 Probe method changed to: ${method === 'delete' ? 'Delete' : 'Reaction'}\n`);
    }

    public getProbeMethod(): ProbeMethod {
        return this.probeMethod;
    }

    public setSlowProbeMode(enabled: boolean): SlowProbeModeState {
        if (typeof enabled !== 'boolean') throw new TypeError('slow probe mode must be a boolean');
        if (enabled !== this.slowProbeMode) {
            this.slowProbeMode = enabled;
            trackerLogger.info(`\n🐢 Slow probe mode ${enabled ? 'enabled' : 'disabled'} (${this.getProbeIntervalMs()}ms cadence)\n`);
            this.wakeProbeWait();
            if (this.isTracking) this.sendUpdate();
        }
        return this.getSlowProbeModeState();
    }

    public getSlowProbeMode(): boolean {
        return this.slowProbeMode;
    }

    public getProbeIntervalMs(): number {
        return this.slowProbeMode ? SLOW_PROBE_INTERVAL_MS : DEFAULT_PROBE_INTERVAL_MS;
    }

    public getSlowProbeModeState(): SlowProbeModeState {
        return { enabled: this.slowProbeMode, probeIntervalMs: this.getProbeIntervalMs() };
    }

    public getOwnConnectionHealth(): OwnConnectionHealth {
        this.refreshOwnStateFromSocket();
        return {
            state: this.ownState,
            connected: this.ownState === 'open',
            lastOpenAt: this.lastOpenAt,
            lastCloseAt: this.lastCloseAt,
            lastProbeAt: this.lastProbeAt,
            lastAckAt: this.lastAckAt,
            lastProbeErrorAt: this.lastProbeErrorAt
        };
    }

    public setSocket(sock: WASocket) {
        if (!sock || sock === this.sock) return;
        this.clearListeners();
        this.sock = sock;
        this.refreshOwnStateFromSocket();
        if (!this.isTracking) return;
        const generation = this.generation;
        this.bindListeners(generation);
        void this.subscribePresence(generation);
        this.wakeProbeWait();
        this.sendUpdate();
    }

    private primaryDeviceJid(): string {
        return canonicalDeviceJid(this.targetJid) || `${this.targetBase}:0@s.whatsapp.net`;
    }

    private refreshOwnStateFromSocket() {
        const ws: any = (this.sock as any)?.ws;
        if (!ws) return;
        if (ws.isOpen === true) this.noteOwnState('open', false);
        else if (ws.isConnecting === true) this.noteOwnState('connecting', false);
        else if (ws.isClosed === true || ws.isClosing === true) this.noteOwnState('closed', false);
    }

    private noteOwnState(state: OwnConnectionState, emitUpdate: boolean) {
        const changed = state !== this.ownState;
        this.ownState = state;
        if (state === 'open' && changed) this.lastOpenAt = Date.now();
        if (state === 'closed' && changed) this.lastCloseAt = Date.now();
        if (state === 'closed' || state === 'connecting') {
            for (const record of this.probes.values()) record.ownOutage = true;
        }
        if (changed) {
            this.wakeProbeWait();
            if (emitUpdate && this.isTracking) this.sendUpdate();
        }
    }

    private ownConnectionReady(): boolean {
        this.refreshOwnStateFromSocket();
        return this.ownState === 'open' || this.ownState === 'unknown';
    }

    private wakeProbeWait() {
        for (const wake of [...this.wakeWaiters]) wake();
    }

    private listen(emitter: any, event: string, handler: (...args: any[]) => void) {
        emitter.on(event, handler);
        this.listeners.push(() => {
            if (typeof emitter.off === 'function') emitter.off(event, handler);
            else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, handler);
            else if (typeof emitter.removeEventListener === 'function') emitter.removeEventListener(event, handler);
        });
    }

    private clearListeners() {
        for (const off of this.listeners) {
            try { off(); } catch { }
        }
        this.listeners = [];
    }

    private clearProbes() {
        for (const record of this.probes.values()) {
            if (record.timeout) clearTimeout(record.timeout);
            if (!record.resolved) {
                record.resolved = true;
                record.resolve();
            }
        }
        this.probes.clear();
    }

    private isCurrent(generation: number): boolean {
        return this.isTracking && generation === this.generation;
    }

    private bindListeners(generation: number) {
        const onMessages = (updates: any) => {
            if (!this.isCurrent(generation) || !Array.isArray(updates)) return;
            for (const update of updates) {
                if (update?.key?.remoteJid && update.key.fromMe && (baseNumber(update.key.remoteJid) === this.targetBase || (update.key.id && this.probes.has(update.key.id)))) {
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
            if (!this.isCurrent(generation) || !Array.isArray(updates)) return;
            for (const update of updates) {
                const msgId = update?.key?.id;
                if (!msgId) continue;
                const receipt = update.receipt || {};
                if (!receipt.receiptTimestamp && (receipt.readTimestamp || receipt.playedTimestamp)) continue;
                const participant = update.key?.participant;
                const sourceJid = hasDeviceSuffix(participant) ? participant : (receipt.userJid || update.key?.remoteJid || participant || this.targetJid);
                if (this.probes.has(msgId) || baseNumber(String(sourceJid)) === this.targetBase) {
                    this.processAck(msgId, sourceJid, 'receipt_update', hasDeviceSuffix(participant));
                }
            }
        };
        this.listen(this.sock.ev, 'message-receipt.update', onReceiptUpdate);

        const onPresence = (update: any) => {
            if (!this.isCurrent(generation) || !update?.presences) return;
            for (const [jid, presenceData] of Object.entries<any>(update.presences)) {
                if (baseNumber(jid) === this.targetBase && presenceData?.lastKnownPresence) {
                    this.lastPresence = presenceData.lastKnownPresence;
                    trackerLogger.debug(`[PRESENCE] Stored presence from ${maskId(jid)}: ${this.lastPresence}`);
                    break;
                }
            }
        };
        this.listen(this.sock.ev, 'presence.update', onPresence);

        const onConnection = (update: any) => {
            if (!this.isCurrent(generation)) return;
            const connection = update?.connection;
            if (connection === 'open') this.noteOwnState('open', true);
            else if (connection === 'close') this.noteOwnState('closed', true);
            else if (connection === 'connecting') this.noteOwnState('connecting', true);
        };
        this.listen(this.sock.ev, 'connection.update', onConnection);
    }

    private async subscribePresence(generation: number) {
        try {
            await this.sock.presenceSubscribe(this.targetJid);
            if (this.isCurrent(generation)) {
                trackerLogger.debug(`[PRESENCE] Successfully subscribed to presence for ${maskId(this.targetJid)}`);
            }
        } catch (err) {
            trackerLogger.debug('[PRESENCE] Error subscribing to presence:', err);
        }
    }

    public async startTracking() {
        if (this.isTracking) return;
        this.isTracking = true;
        const generation = ++this.generation;
        trackerLogger.info(`\n✅ Tracking started for ${maskId(this.targetJid)}`);
        trackerLogger.info(`Probe method: ${this.probeMethod === 'delete' ? 'Delete' : 'Reaction'}\n`);
        this.refreshOwnStateFromSocket();
        this.bindListeners(generation);
        await this.subscribePresence(generation);
        if (!this.isCurrent(generation)) return;
        this.sendUpdate();
        void this.probeLoop(generation);
    }

    private async probeLoop(generation: number) {
        while (this.isCurrent(generation)) {
            const cycleStartWall = Date.now();
            const jitterMs = Math.floor(Math.random() * 100);
            try {
                if (this.ownConnectionReady()) {
                    await this.sendProbe(generation);
                } else {
                    trackerLogger.debug(`[PROBE] Own WhatsApp connection is ${this.ownState}, skipping probe for ${maskId(this.targetJid)}`);
                }
            } catch (err) {
                logger.error(err, 'Error sending probe');
            }
            if (!this.isCurrent(generation)) return;
            await this.waitForNextProbe(generation, cycleStartWall, jitterMs);
        }
    }

    private async waitForNextProbe(generation: number, cycleStartWall: number, jitterMs: number) {
        const startedNotReady = !this.ownConnectionReady();
        while (this.isCurrent(generation)) {
            if (startedNotReady && this.ownState === 'open') return;
            const deadline = cycleStartWall + this.getProbeIntervalMs() + jitterMs;
            const remaining = deadline - Date.now();
            if (remaining <= 0) return;
            await new Promise<void>((resolve) => {
                let settled = false;
                const wake = () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    this.wakeWaiters.delete(wake);
                    resolve();
                };
                const timer = setTimeout(wake, remaining);
                timer.unref?.();
                this.wakeWaiters.add(wake);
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
        const metrics = this.deviceMetrics.get(this.primaryDeviceJid()) || this.deviceMetrics.values().next().value;
        let timeout = DEFAULT_PROBE_TIMEOUT_MS;
        if (metrics) {
            const snap = metrics.classifier.snapshot();
            if (snap.samples >= 12 && snap.median > 0) {
                timeout = Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(DEFAULT_PROBE_TIMEOUT_MS, Math.round(snap.median * 6)));
            }
        }
        return this.slowProbeMode ? Math.max(timeout, SLOW_PROBE_INTERVAL_MS) : timeout;
    }

    private async dispatchProbe(message: any, generation: number) {
        const startMono = performance.now();
        this.lastProbeAt = Date.now();
        let result: any;
        try {
            result = await this.sock.sendMessage(this.targetJid, message);
        } catch (err) {
            this.lastProbeErrorAt = Date.now();
            logger.error(err, 'Failed to send probe message');
            return;
        }
        const msgId = result?.key?.id;
        if (!msgId) {
            this.lastProbeErrorAt = Date.now();
            trackerLogger.debug('[PROBE ERROR] Failed to get message ID from send result');
            return;
        }
        if (!this.isCurrent(generation)) return;
        void this.registerProbe(msgId, startMono, generation);
    }

    private registerProbe(msgId: string, startMono: number, generation: number): Promise<void> {
        return new Promise<void>((resolve) => {
            const record: ProbeRecord = {
                startMono,
                ackedDevices: new Set(),
                ownOutage: !this.ownConnectionReady(),
                resolved: false,
                resolve,
                timeout: null
            };
            this.probes.set(msgId, record);
            record.timeout = setTimeout(() => {
                this.probes.delete(msgId);
                if (record.ackedDevices.size === 0 && this.isCurrent(generation)) {
                    const elapsed = Math.round(performance.now() - startMono);
                    if (record.ownOutage || !this.ownConnectionReady()) {
                        trackerLogger.debug(`[PROBE TIMEOUT] Own connection ${this.ownState}, not marking ${maskId(this.targetJid)} offline`);
                        this.sendUpdate();
                    } else {
                        trackerLogger.debug(`[PROBE TIMEOUT] No CLIENT ACK for ${msgId} after ${elapsed}ms`);
                        this.markDevicesOffline(elapsed);
                    }
                }
                if (!record.resolved) {
                    record.resolved = true;
                    resolve();
                }
            }, this.probeTimeoutMs());
            record.timeout.unref?.();
            const buffered = this.bufferedAcks.get(msgId);
            if (buffered) {
                this.bufferedAcks.delete(msgId);
                for (const ack of [...buffered].sort((a, b) => Number(b.specifiedDevice) - Number(a.specifiedDevice))) {
                    if (ack.atMono >= startMono) this.recordAck(msgId, record, ack.deviceJid, ack.specifiedDevice, ack.atMono, ack.receiptType);
                }
            }
        });
    }

    private recordAck(msgId: string, record: ProbeRecord, deviceJid: string, specifiedDevice: boolean, ackMono: number, receiptType = 'delivery'): boolean {
        if (record.ackedDevices.has(deviceJid)) return false;
        if (!specifiedDevice && record.ackedDevices.size > 0) return false;
        record.ackedDevices.add(deviceJid);
        this.lastAckAt = Date.now();
        this.lastAckDeviceJid = deviceJid;
        const rtt = Math.max(1, Math.round(ackMono - record.startMono));
        trackerLogger.debug(`[TRACKING] ACK received for ${msgId} from ${maskId(deviceJid)}, RTT: ${rtt}ms`);
        if (this.deviceMetrics.has(deviceJid) || this.deviceMetrics.size < MAX_DEVICES) {
            this.addMeasurementForDevice(deviceJid, rtt, receiptType);
        } else {
            this.sendUpdate();
        }
        if (!record.resolved) {
            record.resolved = true;
            record.resolve();
        }
        return true;
    }

    private handleRawReceipt(node: any) {
        try {
            const attrs = node?.attrs;
            if (!attrs || (attrs.type && attrs.type !== 'inactive')) return;
            const sourceJid = attrs.participant || attrs.from;
            if (!sourceJid) return;
            if (attrs.recipient && baseNumber(String(sourceJid)) !== this.targetBase) return;
            const ids: string[] = [];
            if (typeof attrs.id === 'string' && attrs.id) ids.push(attrs.id);
            const content = Array.isArray(node.content) ? node.content : [];
            for (const child of content) {
                const items = Array.isArray(child?.content) ? child.content : [];
                for (const item of items) {
                    if (item?.tag === 'item' && typeof item.attrs?.id === 'string' && item.attrs.id) ids.push(item.attrs.id);
                }
            }
            for (const msgId of ids) {
                if (baseNumber(String(sourceJid)) === this.targetBase || this.probes.has(msgId)) {
                    this.processAck(msgId, sourceJid, attrs.type || 'delivery', true);
                }
            }
        } catch (err) {
            trackerLogger.debug(`[RAW RECEIPT] Error handling receipt: ${err}`);
        }
    }

    private processAck(msgId: string, fromJid: unknown, type: string, specifiedDevice: boolean) {
        const deviceJid = canonicalDeviceJid(fromJid);
        if (!msgId || !deviceJid) return;
        if (baseNumber(deviceJid) !== this.targetBase && !this.probes.has(msgId)) return;
        const record = this.probes.get(msgId);
        if (!record) {
            const nowMono = performance.now();
            let bufferedCount = 0;
            for (const [id, acks] of this.bufferedAcks) {
                const kept = acks.filter((ack) => nowMono - ack.atMono <= BUFFERED_ACK_TTL_MS);
                if (kept.length) {
                    this.bufferedAcks.set(id, kept);
                    bufferedCount += kept.length;
                } else {
                    this.bufferedAcks.delete(id);
                }
            }
            const existing = this.bufferedAcks.get(msgId) || [];
            if (existing.some((ack) => ack.deviceJid === deviceJid && ack.specifiedDevice === specifiedDevice)) return;
            if (!specifiedDevice && existing.some((ack) => ack.specifiedDevice)) return;
            if (bufferedCount >= MAX_BUFFERED_ACKS) {
                const oldestId = this.bufferedAcks.keys().next().value;
                if (oldestId !== undefined && oldestId !== msgId) this.bufferedAcks.delete(oldestId);
                else return;
            }
            existing.push({ deviceJid, specifiedDevice, atMono: nowMono, receiptType: type });
            this.bufferedAcks.set(msgId, existing);
            trackerLogger.debug(`[ACK PROCESS] Buffered early ${type} ack for ${msgId} from ${maskId(deviceJid)}`);
            return;
        }
        this.recordAck(msgId, record, deviceJid, specifiedDevice, performance.now(), type);
    }

    private analyzeUpdate(update: { key: proto.IMessageKey, update: Partial<proto.IWebMessageInfo> }) {
        const status = update.update.status;
        const msgId = update.key.id;
        const participant = (update.key as any).participant;
        const fromJid = hasDeviceSuffix(participant) ? participant : update.key.remoteJid;
        if (!msgId || !fromJid) return;
        trackerLogger.debug(`[TRACKING] Message Update - ID: ${msgId}, JID: ${maskId(fromJid)}, Status: ${status} (${this.getStatusName(status)})`);
        if (status === 3) {
            this.processAck(msgId, fromJid, 'client_ack', hasDeviceSuffix(participant));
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
        let metrics = this.deviceMetrics.get(jid);
        if (!metrics) {
            metrics = {
                recentRtts: [],
                state: initialState,
                lastRtt: rtt,
                lastUpdate: Date.now(),
                lastAckAt: null,
                receiptCount: 0,
                receiptTypes: {},
                classifier: new RttClassifier(),
                network: new NetworkChangeDetector(),
                confidence: 0
            };
            this.deviceMetrics.set(jid, metrics);
        }
        return metrics;
    }

    private markDevicesOffline(timeout: number) {
        const deviceJids = this.deviceMetrics.size ? [...this.deviceMetrics.keys()] : [this.primaryDeviceJid()];
        for (const jid of deviceJids) {
            const metrics = this.metricsFor(jid, 'OFFLINE', timeout);
            const result = metrics.classifier.markOffline();
            metrics.state = result.state;
            metrics.confidence = result.confidence;
            metrics.lastRtt = timeout;
            metrics.lastUpdate = Date.now();
            trackerLogger.info(`\n🔴 Device ${maskId(jid)} marked as OFFLINE (no CLIENT ACK after ${timeout}ms)\n`);
        }
        this.sendUpdate();
    }

    private addMeasurementForDevice(jid: string, rtt: number, receiptType = 'delivery') {
        const now = Date.now();
        const metrics = this.metricsFor(jid, 'Calibrating...', rtt);
        const result = metrics.classifier.add(rtt, now);
        metrics.network.add(rtt, now);
        metrics.state = result.state;
        metrics.confidence = result.confidence;
        metrics.lastRtt = rtt;
        metrics.lastUpdate = now;
        metrics.lastAckAt = now;
        metrics.receiptCount += 1;
        metrics.receiptTypes[receiptType] = (metrics.receiptTypes[receiptType] || 0) + 1;
        if (result.accepted) {
            metrics.recentRtts.push(rtt);
            if (metrics.recentRtts.length > 3) metrics.recentRtts.shift();
        }
        trackerLogger.formatDeviceState(maskId(jid), rtt, result.smoothedRtt, result.median, result.threshold, metrics.state);
        this.sendUpdate();
    }

    private sendUpdate() {
        const now = Date.now();
        const devices = Array.from(this.deviceMetrics.entries())
            .sort(([a], [b]) => deviceNumber(a) - deviceNumber(b) || a.localeCompare(b))
            .map(([jid, metrics]) => {
                const snap = metrics.classifier.snapshot(now);
                return {
                    jid,
                    deviceJid: jid,
                    isPrimary: deviceNumber(jid) === 0,
                    state: metrics.state,
                    rtt: metrics.lastRtt,
                    lastRtt: metrics.lastRtt,
                    receiptCount: metrics.receiptCount,
                    lastAckAt: metrics.lastAckAt,
                    lastUpdate: metrics.lastUpdate,
                    confidence: snap.confidence,
                    research: snap.research,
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
                        isPrimary: deviceNumber(jid) === 0,
                        receiptCount: metrics.receiptCount,
                        receiptTypes: metrics.receiptTypes,
                        separability: snap.research.separability
                    }),
                    avg: snap.smoothedRtt || (metrics.recentRtts.length
                        ? metrics.recentRtts.reduce((a: number, b: number) => a + b, 0) / metrics.recentRtts.length
                        : 0)
                };
            });
        const target = devices.find((device) => device.jid === this.primaryDeviceJid()) ?? devices[0];
        if (this.onUpdate) {
            this.onUpdate({
                devices,
                deviceCount: devices.length,
                presence: this.lastPresence,
                median: target?.median || 0,
                threshold: target?.threshold || 0,
                lastAckDeviceJid: this.lastAckDeviceJid,
                slowProbeMode: this.slowProbeMode,
                probeIntervalMs: this.getProbeIntervalMs(),
                ownConnection: this.getOwnConnectionHealth()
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
        this.clearListeners();
        this.clearProbes();
        this.bufferedAcks.clear();
        this.wakeProbeWait();
        logger.info('Stopping tracking');
    }
}
