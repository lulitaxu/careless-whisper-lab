import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import { pino } from 'pino';
import { Boom } from '@hapi/boom';
import { chmod, lstat, mkdir } from 'fs/promises';
import { isAbsolute, relative, resolve } from 'path';
import { WhatsAppTracker, ProbeMethod, DEFAULT_PROBE_INTERVAL_MS, SLOW_PROBE_INTERVAL_MS } from './tracker.js';
import { SignalTracker, getSignalAccounts, checkSignalNumber } from './signal-tracker.js';
import { cleanNumber, maskId, validateConsent } from './privacy.js';
import { isStrongAuthToken, tokenMatches, RateLimiter } from './auth.js';
import { MeasurementStore } from './store.js';

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isLoopbackHost(host)) return true;
  if (/^[a-z0-9-]+$/.test(host)) return true;
  if (/^10(?:\.\d{1,3}){3}$/.test(host) || /^192\.168(?:\.\d{1,3}){2}$/.test(host)) return true;
  const match = /^172\.(\d{1,3})(?:\.\d{1,3}){2}$/.exec(host);
  if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/.test(host);
}

function parseHttpUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} must use http or https`);
  if (url.username || url.password) throw new Error(`${label} must not contain credentials`);
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname) && label !== 'SIGNAL_API_URL') {
    throw new Error(`${label} must use https unless it is loopback`);
  }
  return url;
}

function parseClientOrigin(value: string): string {
  const url = parseHttpUrl(value, 'CLIENT_ORIGIN');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('CLIENT_ORIGIN must be an exact origin without a path');
  return url.origin;
}

function parseSignalApiUrl(value: string): string {
  const url = parseHttpUrl(value, 'SIGNAL_API_URL');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('SIGNAL_API_URL must not contain a path, query, or fragment');
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) throw new Error('SIGNAL_API_URL must use https unless it is loopback, private, or a container service name');
  return url.origin;
}

function parsePort(value: string | undefined): number {
  const raw = value || '3001';
  if (!/^\d{2,5}$/.test(raw)) throw new Error('PORT must be an integer between 1024 and 65535');
  const port = Number(raw);
  if (port < 1024 || port > 65535) throw new Error('PORT must be an integer between 1024 and 65535');
  return port;
}

function resolveInside(base: string, value: string, label: string): string {
  const candidate = resolve(process.cwd(), value);
  const rel = relative(base, candidate);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${label} must stay inside ${base}`);
  return candidate;
}

function clientIp(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().slice(0, 128) : '';
  return raw.replace(/^::ffff:/i, '') || 'unknown';
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

const CLIENT_ORIGIN = parseClientOrigin(process.env.CLIENT_ORIGIN || 'http://localhost:3000');
const SIGNAL_API_URL = parseSignalApiUrl(process.env.SIGNAL_API_URL || 'http://localhost:8080');
const AUTH_TOKEN = process.env.TRACKER_AUTH_TOKEN;
if (!isStrongAuthToken(AUTH_TOKEN)) {
  throw new Error('TRACKER_AUTH_TOKEN is required and must be a random token of at least 32 characters, for example from: openssl rand -hex 32');
}
const HOST = process.env.HOST || '127.0.0.1';
if (HOST.length > 253 || !/^[A-Za-z0-9._:-]+$/.test(HOST)) throw new Error('HOST is invalid');
const PORT = parsePort(process.env.PORT);
const DATA_FILE = resolveInside(resolve(process.cwd(), 'data'), process.env.DATA_FILE || 'data/measurements.jsonl', 'DATA_FILE');
const BAILEYS_AUTH_DIR = resolveInside(process.cwd(), process.env.BAILEYS_AUTH_DIR || 'auth_info_baileys', 'BAILEYS_AUTH_DIR');
const BACKEND_HOST = process.env.BACKEND_URL ? parseHttpUrl(process.env.BACKEND_URL, 'BACKEND_URL').hostname.toLowerCase() : '';
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', new URL(CLIENT_ORIGIN).hostname.toLowerCase(), BACKEND_HOST]);
if (HOST !== '0.0.0.0' && HOST !== '::') ALLOWED_HOSTS.add(HOST.toLowerCase());

function hostAllowed(hostHeader: string | undefined): boolean {
  if (!hostHeader || hostHeader.length > 300) return false;
  const hostname = hostHeader.startsWith('[')
    ? hostHeader.slice(1, hostHeader.indexOf(']')).toLowerCase()
    : hostHeader.split(':')[0].toLowerCase().replace(/\.$/, '');
  return ALLOWED_HOSTS.has(hostname) || isLoopbackHost(hostname);
}

const store = new MeasurementStore(DATA_FILE);
const authFailureLimiter = new RateLimiter(10, 300000);
const exportLimiter = new RateLimiter(30, 60000);
const healthLimiter = new RateLimiter(300, 60000);
const connectionLimiter = new RateLimiter(60, 60000);
const addContactLimiter = new RateLimiter(10, 60000);
const globalAddContactLimiter = new RateLimiter(30, 60000);
const eventLimiter = new RateLimiter(120, 60000);
const MAX_TRACKERS = 20;
const MAX_SOCKETS = 20;

let isWhatsAppConnected = false;
let globalSlowProbeMode = false;
const whatsAppHealth = {
  state: 'unknown' as 'open' | 'closed' | 'connecting' | 'unknown',
  lastOpenAt: null as number | null,
  lastCloseAt: null as number | null,
  lastProbeAt: null as number | null,
  lastAckAt: null as number | null,
  lastProbeErrorAt: null as number | null,
};

function slowProbeModeState() {
  return {
    enabled: globalSlowProbeMode,
    probeIntervalMs: globalSlowProbeMode ? SLOW_PROBE_INTERVAL_MS : DEFAULT_PROBE_INTERVAL_MS,
  };
}

function whatsAppHealthSnapshot() {
  for (const entry of trackers.values()) {
    if (entry.platform === 'whatsapp') {
      noteWhatsAppTrackerHealth({ ownConnection: (entry.tracker as WhatsAppTracker).getOwnConnectionHealth() });
    }
  }
  return {
    state: whatsAppHealth.state,
    connected: isWhatsAppConnected && whatsAppHealth.state === 'open',
    lastOpenAt: whatsAppHealth.lastOpenAt,
    lastCloseAt: whatsAppHealth.lastCloseAt,
    lastProbeAt: whatsAppHealth.lastProbeAt,
    lastAckAt: whatsAppHealth.lastAckAt,
    lastProbeErrorAt: whatsAppHealth.lastProbeErrorAt,
    slowProbeMode: globalSlowProbeMode,
    probeIntervalMs: slowProbeModeState().probeIntervalMs,
  };
}

function noteWhatsAppTrackerHealth(updateData: any): void {
  const own = updateData?.ownConnection;
  if (!own || typeof own !== 'object') return;
  for (const key of ['lastProbeAt', 'lastAckAt', 'lastProbeErrorAt'] as const) {
    const value = own[key];
    if (typeof value === 'number' && Number.isFinite(value) && (whatsAppHealth[key] === null || value > whatsAppHealth[key])) {
      whatsAppHealth[key] = value;
    }
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (!hostAllowed(req.header('host'))) return res.status(400).json({ error: 'invalid host' });
  return next();
});
app.use(cors({ origin: CLIENT_ORIGIN, methods: ['GET'], allowedHeaders: ['x-tracker-token'], credentials: false, maxAge: 600 }));
app.get('/health', (req, res) => {
  if (!healthLimiter.allow(clientIp(req.ip))) return res.status(429).json({ error: 'rate limit' });
  return res.json({ ok: true, whatsapp: whatsAppHealthSnapshot() });
});
app.get('/api/export', async (req, res) => {
  const ip = clientIp(req.ip);
  if (authFailureLimiter.isLimited(ip)) return res.status(429).json({ error: 'rate limit' });
  if (!tokenMatches(req.header('x-tracker-token'), AUTH_TOKEN)) {
    authFailureLimiter.record(ip);
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!exportLimiter.allow(ip)) return res.status(429).json({ error: 'rate limit' });
  const format = req.query.format === undefined ? 'json' : req.query.format;
  if (format !== 'json' && format !== 'csv') return res.status(400).json({ error: 'format must be json or csv' });
  const rawLimit = req.query.limit;
  if (rawLimit !== undefined && (typeof rawLimit !== 'string' || !/^\d{1,4}$/.test(rawLimit))) {
    return res.status(400).json({ error: 'limit must be an integer between 1 and 5000' });
  }
  const limit = rawLimit === undefined ? (format === 'csv' ? 5000 : 1000) : Number(rawLimit);
  if (limit < 1 || limit > 5000) return res.status(400).json({ error: 'limit must be an integer between 1 and 5000' });
  try {
    if (format === 'csv') {
      res.type('text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="measurements.csv"');
      return res.send(await store.csv(limit));
    }
    res.setHeader('Content-Disposition', 'attachment; filename="measurements.json"');
    return res.json(await store.list(limit));
  } catch (error) {
    console.error(`[EXPORT] Failed: ${errorName(error)}`);
    return res.status(500).json({ error: 'export failed' });
  }
});
app.use((_req, res) => res.status(404).json({ error: 'not found' }));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(`[HTTP] Failed: ${errorName(error)}`);
  if (!res.headersSent) res.status(500).json({ error: 'internal error' });
});

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: CLIENT_ORIGIN, methods: ['GET', 'POST'], credentials: false },
  maxHttpBufferSize: 16384,
  allowRequest: (req, callback) => {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== CLIENT_ORIGIN) return callback('origin not allowed', false);
    if (!hostAllowed(req.headers.host)) return callback('host not allowed', false);
    return callback(null, true);
  },
});

let sock: any;
let isSignalConnected = false;
let signalAccountNumber: string | null = null;
let globalProbeMethod: ProbeMethod = 'delete';
let currentWhatsAppQr: string | null = null;

type Platform = 'whatsapp' | 'signal';

interface TrackerEntry {
  tracker: WhatsAppTracker | SignalTracker;
  platform: Platform;
}

const trackers: Map<string, TrackerEntry> = new Map();
const pendingContacts: Set<string> = new Set();

let whatsAppConnecting = false;
let whatsAppReconnectAttempts = 0;
let whatsAppReconnectTimer: NodeJS.Timeout | null = null;

function scheduleWhatsAppReconnect(): void {
  if (whatsAppReconnectTimer) return;
  const delay = Math.min(60000, 5000 * 2 ** Math.min(whatsAppReconnectAttempts, 4));
  whatsAppReconnectAttempts += 1;
  whatsAppReconnectTimer = setTimeout(() => {
    whatsAppReconnectTimer = null;
    void connectToWhatsApp();
  }, delay);
}

async function connectToWhatsApp(): Promise<void> {
  if (whatsAppConnecting) return;
  whatsAppConnecting = true;
  try {
    await mkdir(BAILEYS_AUTH_DIR, { recursive: true, mode: 0o700 });
    const authDirectoryStat = await lstat(BAILEYS_AUTH_DIR);
    if (!authDirectoryStat.isDirectory() || authDirectoryStat.isSymbolicLink()) throw new Error('invalid WhatsApp auth directory');
    await chmod(BAILEYS_AUTH_DIR, 0o700).catch(() => undefined);
    const { state, saveCreds } = await useMultiFileAuthState(BAILEYS_AUTH_DIR);
    whatsAppHealth.state = 'connecting';
    io.emit('whatsapp-health', whatsAppHealthSnapshot());
    const socket = makeWASocket({
      auth: state,
      logger: pino({ level: process.env.DEBUG ? 'debug' : 'silent' }),
      markOnlineOnConnect: true,
      printQRInTerminal: false,
    });
    sock = socket;
    socket.ev.on('connection.update', async (update: any) => {
      const { connection, lastDisconnect, qr } = update || {};
      if (typeof qr === 'string' && qr.length <= 4096) {
        currentWhatsAppQr = qr;
        io.emit('qr', qr);
      }
      if (connection === 'close') {
        if (sock === socket) {
          isWhatsAppConnected = false;
          whatsAppHealth.state = 'closed';
          whatsAppHealth.lastCloseAt = Date.now();
        }
        currentWhatsAppQr = null;
        const shouldReconnect = (lastDisconnect?.error as Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
        console.log(`WhatsApp connection closed, reconnecting: ${shouldReconnect}`);
        io.emit('whatsapp-health', whatsAppHealthSnapshot());
        if (shouldReconnect) scheduleWhatsAppReconnect();
      } else if (connection === 'connecting') {
        if (sock === socket && !isWhatsAppConnected) {
          whatsAppHealth.state = 'connecting';
          io.emit('whatsapp-health', whatsAppHealthSnapshot());
        }
      } else if (connection === 'open') {
        isWhatsAppConnected = true;
        whatsAppHealth.state = 'open';
        whatsAppHealth.lastOpenAt = Date.now();
        currentWhatsAppQr = null;
        whatsAppReconnectAttempts = 0;
        console.log('WhatsApp connection opened');
        for (const entry of trackers.values()) {
          if (entry.platform === 'whatsapp') (entry.tracker as WhatsAppTracker).setSocket(socket);
        }
        io.emit('connection-open');
        io.emit('whatsapp-health', whatsAppHealthSnapshot());
      }
    });
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest }: any) => {
      console.log(`[SESSION] History sync - Chats: ${Array.isArray(chats) ? chats.length : 0}, Contacts: ${Array.isArray(contacts) ? contacts.length : 0}, Messages: ${Array.isArray(messages) ? messages.length : 0}, Latest: ${isLatest === true}`);
    });
    socket.ev.on('messages.update', (updates: any) => {
      if (!Array.isArray(updates)) return;
      for (const update of updates.slice(0, 100)) {
        console.log(`[MSG UPDATE] Target: ${maskId(update?.key?.remoteJid)}, Status: ${typeof update?.update?.status === 'number' ? update.update.status : 'unknown'}, FromMe: ${update?.key?.fromMe === true}, Keys: ${Object.keys(update?.update || {}).join(',')}`);
      }
    });
  } catch (error) {
    console.error(`[WHATSAPP] Connection setup failed: ${errorName(error)}`);
    isWhatsAppConnected = false;
    whatsAppHealth.state = 'closed';
    whatsAppHealth.lastCloseAt = Date.now();
    io.emit('whatsapp-health', whatsAppHealthSnapshot());
    scheduleWhatsAppReconnect();
  } finally {
    whatsAppConnecting = false;
  }
}

void connectToWhatsApp();

let signalLinkingInProgress = false;
let signalApiAvailable = false;
let currentSignalQrImage: string | null = null;
let signalCheckInProgress = false;
let signalPollTimer: NodeJS.Timeout | null = null;
let signalPollTimeout: NodeJS.Timeout | null = null;

function clearSignalPolling(): void {
  if (signalPollTimer) clearInterval(signalPollTimer);
  if (signalPollTimeout) clearTimeout(signalPollTimeout);
  signalPollTimer = null;
  signalPollTimeout = null;
}

async function checkSignalApiAvailable(): Promise<boolean> {
  try {
    const response = await fetch(`${SIGNAL_API_URL}/v1/about`, {
      signal: AbortSignal.timeout(2000),
      redirect: 'manual',
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function checkSignalConnection(): Promise<void> {
  if (signalCheckInProgress) return;
  signalCheckInProgress = true;
  try {
    const available = await checkSignalApiAvailable();
    if (available !== signalApiAvailable) {
      signalApiAvailable = available;
      console.log(`[SIGNAL] API available: ${available}`);
      io.emit('signal-api-status', { available });
    }
    if (!available) {
      if (isSignalConnected || signalLinkingInProgress) {
        isSignalConnected = false;
        signalAccountNumber = null;
        signalLinkingInProgress = false;
        currentSignalQrImage = null;
        clearSignalPolling();
        io.emit('signal-disconnected');
      }
      return;
    }
    const accounts = await getSignalAccounts(SIGNAL_API_URL);
    if (accounts.length > 0) {
      if (!isSignalConnected) {
        isSignalConnected = true;
        signalAccountNumber = accounts[0];
        signalLinkingInProgress = false;
        currentSignalQrImage = null;
        clearSignalPolling();
        console.log(`[SIGNAL] Connected with account: ${maskId(signalAccountNumber || '')}`);
        io.emit('signal-connection-open', { number: maskId(signalAccountNumber || '') });
      }
    } else {
      if (isSignalConnected) {
        isSignalConnected = false;
        signalAccountNumber = null;
        currentSignalQrImage = null;
        console.log('[SIGNAL] Disconnected');
        io.emit('signal-disconnected');
      }
      if (!signalLinkingInProgress) void startSignalLinking();
    }
  } catch (error) {
    console.error(`[SIGNAL] Connection check failed: ${errorName(error)}`);
    if (isSignalConnected) {
      isSignalConnected = false;
      signalAccountNumber = null;
      currentSignalQrImage = null;
      io.emit('signal-disconnected');
    }
  } finally {
    signalCheckInProgress = false;
  }
}

async function startSignalLinking(): Promise<void> {
  if (signalLinkingInProgress || isSignalConnected) return;
  signalLinkingInProgress = true;
  try {
    const response = await fetch(`${SIGNAL_API_URL}/v1/qrcodelink?device_name=activity-tracker`, {
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
    if (!response.ok) {
      console.log(`[SIGNAL] Failed to start linking: ${response.status}`);
      signalLinkingInProgress = false;
      return;
    }
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(contentType)) {
      console.log('[SIGNAL] Linking response was not a supported image');
      signalLinkingInProgress = false;
      return;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > 262144) {
      console.log('[SIGNAL] Linking image size was invalid');
      signalLinkingInProgress = false;
      return;
    }
    currentSignalQrImage = `data:${contentType};base64,${bytes.toString('base64')}`;
    io.emit('signal-qr-image', currentSignalQrImage);
    pollSignalLinkingStatus();
  } catch (error) {
    console.error(`[SIGNAL] Linking failed: ${errorName(error)}`);
    signalLinkingInProgress = false;
    currentSignalQrImage = null;
  }
}

function pollSignalLinkingStatus(): void {
  clearSignalPolling();
  signalPollTimer = setInterval(async () => {
    try {
      const accounts = await getSignalAccounts(SIGNAL_API_URL);
      if (accounts.length > 0) {
        clearSignalPolling();
        signalLinkingInProgress = false;
        currentSignalQrImage = null;
        isSignalConnected = true;
        signalAccountNumber = accounts[0];
        console.log(`[SIGNAL] Linking completed. Account: ${maskId(signalAccountNumber || '')}`);
        io.emit('signal-connection-open', { number: maskId(signalAccountNumber || '') });
      }
    } catch {
      return;
    }
  }, 2000);
  signalPollTimeout = setTimeout(() => {
    clearSignalPolling();
    signalLinkingInProgress = false;
    currentSignalQrImage = null;
  }, 300000);
}

void checkSignalConnection();
setInterval(() => void checkSignalConnection(), 5000);

io.use((socket, next) => {
  const ip = clientIp(socket.handshake.address);
  if (!connectionLimiter.allow(ip)) return next(new Error('rate limit'));
  if (io.engine.clientsCount >= MAX_SOCKETS) return next(new Error('too many connections'));
  if (authFailureLimiter.isLimited(ip)) return next(new Error('rate limit'));
  if (!tokenMatches(socket.handshake.auth?.token, AUTH_TOKEN)) {
    authFailureLimiter.record(ip);
    return next(new Error('unauthorized'));
  }
  return next();
});

io.on('connection', (socket) => {
  const ip = clientIp(socket.handshake.address);
  if (currentWhatsAppQr) socket.emit('qr', currentWhatsAppQr);
  if (isWhatsAppConnected) socket.emit('connection-open');
  if (isSignalConnected && signalAccountNumber) {
    socket.emit('signal-connection-open', { number: maskId(signalAccountNumber || '') });
  }
  socket.emit('signal-api-status', { available: signalApiAvailable });
  if (signalLinkingInProgress && currentSignalQrImage) socket.emit('signal-qr-image', currentSignalQrImage);
  socket.emit('probe-method', globalProbeMethod);
  socket.emit('slow-probe-mode', slowProbeModeState());
  socket.emit('whatsapp-health', whatsAppHealthSnapshot());

  socket.on('get-tracked-contacts', () => {
    if (!eventLimiter.allow(socket.id)) return;
    const trackedContacts = Array.from(trackers.entries()).map(([id, entry]) => ({ id, platform: entry.platform }));
    socket.emit('tracked-contacts', trackedContacts);
  });

  socket.on('add-contact', async (data: unknown) => {
    if (!eventLimiter.allow(socket.id)) {
      socket.emit('error', { message: 'Rate limit: wait a minute.' });
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      socket.emit('error', { message: 'Invalid contact request.' });
      return;
    }
    const request = data as Record<string, unknown>;
    const consent = validateConsent(request);
    if (!consent.ok) {
      socket.emit('error', { message: consent.error });
      return;
    }
    const platform = request.platform;
    if (platform !== 'whatsapp' && platform !== 'signal') {
      socket.emit('error', { message: 'Platform must be whatsapp or signal.' });
      return;
    }
    const number = cleanNumber(request.number);
    if (!number) {
      socket.emit('error', { message: 'Enter a valid international number with country code, 7 to 15 digits.' });
      return;
    }
    if (!addContactLimiter.allow(ip) || !globalAddContactLimiter.allow('global')) {
      socket.emit('error', { message: 'Rate limit: wait a minute.' });
      return;
    }
    const pendingKey = `${platform}:${number}`;
    if (pendingContacts.has(pendingKey)) {
      socket.emit('error', { message: 'That contact is already being added.' });
      return;
    }
    if (trackers.size + pendingContacts.size >= MAX_TRACKERS) {
      socket.emit('error', { message: `Tracker limit reached (${MAX_TRACKERS}). Remove a contact first.` });
      return;
    }
    pendingContacts.add(pendingKey);
    try {
      console.log(`Request to track on ${platform}: ${maskId(number)} basis=${consent.basis}`);
      if (platform === 'signal') {
        if (!isSignalConnected || !signalAccountNumber) {
          socket.emit('error', { message: 'Signal is not connected. Please link Signal first.' });
          return;
        }
        const signalId = `signal:${number}`;
        if (trackers.has(signalId)) {
          socket.emit('error', { jid: signalId, message: 'Already tracking this contact on Signal' });
          return;
        }
        const targetNumber = `+${number}`;
        const checkResult = await checkSignalNumber(SIGNAL_API_URL, signalAccountNumber, targetNumber);
        if (!checkResult.registered) {
          socket.emit('error', { jid: signalId, message: 'Number is not registered or not discoverable on Signal' });
          return;
        }
        await store.append({ ts: new Date().toISOString(), platform, targetMasked: maskId(number), state: `CONSENT:${consent.basis}`, rtt: 0 });
        const tracker = new SignalTracker(SIGNAL_API_URL, signalAccountNumber, targetNumber);
        trackers.set(signalId, { tracker, platform: 'signal' });
        tracker.onUpdate = (updateData: any) => {
          const device = Array.isArray(updateData?.devices) ? updateData.devices[0] : undefined;
          if (device && typeof device === 'object') {
            store.append({ ts: new Date().toISOString(), platform: 'signal', targetMasked: maskId(number), state: device.state, rtt: device.rtt, confidence: device.confidence, median: device.median }).catch(() => undefined);
          }
          io.emit('tracker-update', { ...updateData, jid: signalId, platform: 'signal' });
        };
        tracker.startTracking();
        socket.emit('contact-added', { jid: signalId, number, platform: 'signal' });
        io.emit('contact-name', { jid: signalId, name: number });
      } else {
        if (!isWhatsAppConnected || !sock) {
          socket.emit('error', { message: 'WhatsApp is not connected. Please link WhatsApp first.' });
          return;
        }
        const targetJid = `${number}@s.whatsapp.net`;
        if (trackers.has(targetJid)) {
          socket.emit('error', { jid: targetJid, message: 'Already tracking this contact' });
          return;
        }
        const results = await sock.onWhatsApp(targetJid);
        const result = Array.isArray(results) ? results[0] : undefined;
        if (!result?.exists || typeof result.jid !== 'string' || result.jid.length > 128) {
          socket.emit('error', { jid: targetJid, message: 'Number not on WhatsApp' });
          return;
        }
        if (trackers.has(result.jid)) {
          socket.emit('error', { jid: result.jid, message: 'Already tracking this contact' });
          return;
        }
        await store.append({ ts: new Date().toISOString(), platform, targetMasked: maskId(number), state: `CONSENT:${consent.basis}`, rtt: 0 });
        const tracker = new WhatsAppTracker(sock, result.jid);
        tracker.setProbeMethod(globalProbeMethod);
        tracker.setSlowProbeMode(globalSlowProbeMode);
        trackers.set(result.jid, { tracker, platform: 'whatsapp' });
        tracker.onUpdate = (updateData: any) => {
          noteWhatsAppTrackerHealth(updateData);
          const devices = Array.isArray(updateData?.devices) ? updateData.devices : [];
          const device = devices.find((candidate: any) => candidate?.jid === updateData?.lastAckDeviceJid) || devices[0];
          if (device && typeof device === 'object') {
            store.append({ ts: new Date().toISOString(), platform: 'whatsapp', targetMasked: maskId(number), state: device.state, rtt: device.rtt, confidence: device.confidence, median: device.median }).catch(() => undefined);
          }
          io.emit('tracker-update', {
            ...updateData,
            jid: result.jid,
            platform: 'whatsapp',
            slowProbeMode: globalSlowProbeMode,
            probeIntervalMs: slowProbeModeState().probeIntervalMs,
            ownConnection: whatsAppHealthSnapshot(),
          });
        };
        tracker.startTracking();
        let profilePicture: string | null = null;
        try {
          const candidate = await tracker.getProfilePicture();
          if (typeof candidate === 'string' && candidate.length <= 2048) {
            const url = new URL(candidate);
            if (url.protocol === 'https:') profilePicture = url.toString();
          }
        } catch {
          profilePicture = null;
        }
        const contactName = typeof result.notify === 'string' && result.notify.trim()
          ? result.notify.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100)
          : number;
        socket.emit('contact-added', { jid: result.jid, number, platform: 'whatsapp' });
        io.emit('profile-pic', { jid: result.jid, url: profilePicture });
        io.emit('contact-name', { jid: result.jid, name: contactName });
      }
    } catch (error) {
      console.error(`[ADD CONTACT] Failed on ${platform} for ${maskId(number)}: ${errorName(error)}`);
      socket.emit('error', { message: 'Failed to start tracking. Check the connection and consent record storage.' });
    } finally {
      pendingContacts.delete(pendingKey);
    }
  });

  socket.on('remove-contact', (jid: unknown) => {
    if (!eventLimiter.allow(socket.id)) return;
    if (typeof jid !== 'string' || jid.length > 128) return;
    if (!/^(signal:\d{7,15}|[A-Za-z0-9._-]{1,64}@(s\.whatsapp\.net|lid))$/.test(jid)) return;
    const entry = trackers.get(jid);
    if (!entry) return;
    console.log(`Request to stop tracking: ${maskId(jid)}`);
    entry.tracker.stopTracking();
    trackers.delete(jid);
    io.emit('contact-removed', jid);
  });

  socket.on('set-probe-method', (method: unknown) => {
    if (!eventLimiter.allow(socket.id)) return;
    if (method !== 'delete' && method !== 'reaction') {
      socket.emit('error', { message: 'Invalid probe method' });
      return;
    }
    globalProbeMethod = method;
    for (const entry of trackers.values()) {
      if (entry.platform === 'whatsapp') (entry.tracker as WhatsAppTracker).setProbeMethod(method);
    }
    io.emit('probe-method', method);
    console.log(`Probe method changed to: ${method}`);
  });

  socket.on('set-slow-probe-mode', (enabled: unknown) => {
    if (!eventLimiter.allow(socket.id)) return;
    if (typeof enabled !== 'boolean') {
      socket.emit('error', { message: 'Invalid slow probe mode' });
      return;
    }
    globalSlowProbeMode = enabled;
    for (const entry of trackers.values()) {
      if (entry.platform === 'whatsapp') (entry.tracker as WhatsAppTracker).setSlowProbeMode(enabled);
    }
    io.emit('slow-probe-mode', slowProbeModeState());
    io.emit('whatsapp-health', whatsAppHealthSnapshot());
    console.log(`Slow probe mode changed to: ${enabled} (${slowProbeModeState().probeIntervalMs}ms)`);
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
});
