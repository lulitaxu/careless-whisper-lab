import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import { mkdtemp, mkdir, writeFile } from 'fs/promises';
import { request as httpRequest } from 'http';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
const SERVER = join(ROOT, 'src', 'server.ts');
const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef';
const SEED = [
  { ts: '2026-12-24T00:00:00.000Z', platform: 'whatsapp', targetMasked: '***78', state: 'Online', rtt: 700, confidence: 80, median: 1000 },
  { ts: '2026-12-24T00:01:00.000Z', platform: 'signal', targetMasked: '***12', state: 'Standby', rtt: 1500 },
];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface RunningServer {
  baseUrl: string;
  child: ChildProcess;
  output: () => string;
  stop: () => Promise<void>;
}

async function startServer(overrides: Record<string, string | undefined> = {}, seed = true): Promise<RunningServer> {
  const cwd = await mkdtemp(join(tmpdir(), 'tracker-server-'));
  if (seed) {
    await mkdir(join(cwd, 'data'), { recursive: true });
    await writeFile(join(cwd, 'data', 'measurements.jsonl'), `${SEED.map((row) => JSON.stringify(row)).join('\n')}\n`);
  }
  const port = await freePort();
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_FILE: 'data/measurements.jsonl',
    TRACKER_AUTH_TOKEN: TOKEN,
    SIGNAL_API_URL: 'http://127.0.0.1:9',
    CLIENT_ORIGIN: 'http://localhost:3000',
    ...overrides,
  };
  delete env.DEBUG;
  delete env.BACKEND_URL;
  delete env.BAILEYS_AUTH_DIR;
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const child = spawn(TSX, [SERVER], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk) => { output += chunk; });
  child.stderr?.on('data', (chunk) => { output += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  };
  const deadline = Date.now() + 20000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}): ${output}`);
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) break;
    } catch {
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`server did not become healthy: ${output}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { baseUrl, child, output: () => output, stop };
}

async function expectStartupFailure(overrides: Record<string, string | undefined>, pattern: RegExp) {
  const cwd = await mkdtemp(join(tmpdir(), 'tracker-boot-'));
  const port = await freePort();
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_FILE: 'data/measurements.jsonl',
    TRACKER_AUTH_TOKEN: TOKEN,
    SIGNAL_API_URL: 'http://127.0.0.1:9',
    CLIENT_ORIGIN: 'http://localhost:3000',
    ...overrides,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const child = spawn(TSX, [SERVER], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk) => { output += chunk; });
  child.stderr?.on('data', (chunk) => { output += chunk; });
  const code = await Promise.race([
    new Promise<number | null>((resolve) => child.once('exit', resolve)),
    new Promise<null>((resolve) => setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 30000)),
  ]);
  assert.notEqual(code, null, `server kept running, output: ${output}`);
  assert.notEqual(code, 0, `server exited cleanly, output: ${output}`);
  assert.match(output, pattern);
}

class SocketClient {
  private queue: string[] = [];

  private constructor(private baseUrl: string, private sid: string) {}

  static async connect(baseUrl: string, token?: string): Promise<SocketClient> {
    const handshake = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`, { signal: AbortSignal.timeout(5000) });
    assert.equal(handshake.status, 200);
    const text = await handshake.text();
    const sid = JSON.parse(text.slice(1)).sid as string;
    const client = new SocketClient(baseUrl, sid);
    const payload = token === undefined ? '40' : `40${JSON.stringify({ token })}`;
    await client.post(payload);
    return client;
  }

  private url() {
    return `${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${this.sid}`;
  }

  private async post(payload: string) {
    const response = await fetch(this.url(), {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: payload,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    await response.text();
  }

  async emit(event: string, data?: unknown) {
    await this.post(`42${JSON.stringify(data === undefined ? [event] : [event, data])}`);
  }

  async waitForPacket(predicate: (packet: string) => boolean, timeoutMs = 8000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.queue.findIndex(predicate);
      if (index >= 0) return this.queue.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`timed out waiting for packet, queued: ${JSON.stringify(this.queue)}`);
      try {
        const response = await fetch(this.url(), { signal: AbortSignal.timeout(3000) });
        const text = await response.text();
        for (const packet of text.split('\x1e')) if (packet) this.queue.push(packet);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  async waitForEvent(name: string): Promise<any> {
    const packet = await this.waitForPacket((candidate) => {
      if (!candidate.startsWith('42')) return false;
      try {
        return JSON.parse(candidate.slice(2))[0] === name;
      } catch {
        return false;
      }
    });
    return JSON.parse(packet.slice(2))[1];
  }
}

let server: RunningServer;

before(async () => {
  server = await startServer();
});

after(async () => {
  await server.stop();
});

test('health is public and returns ok with security headers', async () => {
  const response = await fetch(`${server.baseUrl}/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.whatsapp.connected, false);
  assert.ok(['unknown', 'connecting', 'closed'].includes(body.whatsapp.state));
  assert.equal(body.whatsapp.lastProbeAt, null);
  assert.equal(body.whatsapp.lastAckAt, null);
  assert.equal(body.whatsapp.slowProbeMode, false);
  assert.equal(body.whatsapp.probeIntervalMs, 2000);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-powered-by'), null);
});

test('unknown routes return a json 404', async () => {
  const response = await fetch(`${server.baseUrl}/nope`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'not found' });
});

test('requests with a foreign Host header are rejected', async () => {
  const { port } = new URL(server.baseUrl);
  const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: Number(port), path: '/health', headers: { host: 'evil.example' } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(result.status, 400);
  assert.match(result.body, /invalid host/);
});

test('cors only allows the configured client origin', async () => {
  const allowed = await fetch(`${server.baseUrl}/health`, { headers: { origin: 'http://localhost:3000' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  const foreign = await fetch(`${server.baseUrl}/health`, { headers: { origin: 'https://evil.example' } });
  assert.notEqual(foreign.headers.get('access-control-allow-origin'), 'https://evil.example');
  const preflight = await fetch(`${server.baseUrl}/api/export`, {
    method: 'OPTIONS',
    headers: {
      origin: 'http://localhost:3000',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'x-tracker-token',
    },
  });
  assert.ok([200, 204].includes(preflight.status));
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
});

test('export requires the auth token header', async () => {
  const missing = await fetch(`${server.baseUrl}/api/export`);
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: 'unauthorized' });
  const wrong = await fetch(`${server.baseUrl}/api/export`, { headers: { 'x-tracker-token': 'wrong-token-value' } });
  assert.equal(wrong.status, 401);
  const inQuery = await fetch(`${server.baseUrl}/api/export?token=${TOKEN}`);
  assert.equal(inQuery.status, 401);
});

test('export returns seeded records as json with a download filename', async () => {
  const response = await fetch(`${server.baseUrl}/api/export`, { headers: { 'x-tracker-token': TOKEN } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition') || '', /measurements\.json/);
  assert.deepEqual(await response.json(), SEED);
});

test('export returns csv and honors the limit parameter', async () => {
  const csv = await fetch(`${server.baseUrl}/api/export?format=csv`, { headers: { 'x-tracker-token': TOKEN } });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type') || '', /text\/csv/);
  assert.match(csv.headers.get('content-disposition') || '', /measurements\.csv/);
  const text = await csv.text();
  assert.ok(text.startsWith('ts,platform,targetMasked,state,rtt,confidence,median\n'));
  assert.match(text, /whatsapp,\*\*\*78,Online,700,80,1000/);
  const limited = await fetch(`${server.baseUrl}/api/export?limit=1`, { headers: { 'x-tracker-token': TOKEN } });
  assert.deepEqual(await limited.json(), [SEED[1]]);
});

test('export validates format and limit parameters', async () => {
  for (const query of ['format=xml', 'limit=0', 'limit=abc', 'limit=5001', 'limit=-1', 'limit=1.5']) {
    const response = await fetch(`${server.baseUrl}/api/export?${query}`, { headers: { 'x-tracker-token': TOKEN } });
    assert.equal(response.status, 400, query);
    await response.text();
  }
});

test('socket connection requires the auth token', async () => {
  const wrong = await SocketClient.connect(server.baseUrl, 'wrong-token-value');
  const wrongPacket = await wrong.waitForPacket((packet) => packet.startsWith('44'));
  assert.match(wrongPacket, /unauthorized/);
  const missing = await SocketClient.connect(server.baseUrl);
  const missingPacket = await missing.waitForPacket((packet) => packet.startsWith('44'));
  assert.match(missingPacket, /unauthorized/);
});

test('authenticated socket receives initial status events', async () => {
  const socket = await SocketClient.connect(server.baseUrl, TOKEN);
  const connected = await socket.waitForPacket((packet) => packet.startsWith('40'));
  assert.match(connected, /"sid"/);
  assert.deepEqual(await socket.waitForEvent('signal-api-status'), { available: false });
  assert.equal(await socket.waitForEvent('probe-method'), 'delete');
  assert.deepEqual(await socket.waitForEvent('slow-probe-mode'), { enabled: false, probeIntervalMs: 2000 });
  const health = await socket.waitForEvent('whatsapp-health');
  assert.equal(health.connected, false);
  assert.equal(health.slowProbeMode, false);
  assert.equal(health.probeIntervalMs, 2000);
  await socket.emit('get-tracked-contacts');
  assert.deepEqual(await socket.waitForEvent('tracked-contacts'), []);
});

test('add-contact enforces consent, platform and number validation', async () => {
  const socket = await SocketClient.connect(server.baseUrl, TOKEN);
  await socket.waitForPacket((packet) => packet.startsWith('40'));

  await socket.emit('add-contact', '8801712345678');
  assert.match((await socket.waitForEvent('error')).message, /Invalid contact request/);

  await socket.emit('add-contact', { number: '8801712345678', platform: 'signal' });
  assert.match((await socket.waitForEvent('error')).message, /Consent confirmation required/);

  await socket.emit('add-contact', { number: '8801712345678', platform: 'signal', consent: true, consentBasis: 'friend' });
  assert.match((await socket.waitForEvent('error')).message, /consent basis/);

  await socket.emit('add-contact', { number: '8801712345678', platform: 'telegram', consent: true, consentBasis: 'own' });
  assert.match((await socket.waitForEvent('error')).message, /Platform must be whatsapp or signal/);

  await socket.emit('add-contact', { platform: 'signal', consent: true, consentBasis: 'own' });
  assert.match((await socket.waitForEvent('error')).message, /valid international number/);

  await socket.emit('add-contact', { number: '01712345678', platform: 'signal', consent: true, consentBasis: 'own' });
  assert.match((await socket.waitForEvent('error')).message, /valid international number/);

  const health = await fetch(`${server.baseUrl}/health`);
  assert.equal(health.status, 200);
});

test('add-contact with consent fails cleanly while platforms are disconnected', async () => {
  const socket = await SocketClient.connect(server.baseUrl, TOKEN);
  await socket.waitForPacket((packet) => packet.startsWith('40'));
  await socket.emit('add-contact', { number: '+880 1712-345678', platform: 'signal', consent: true, consentBasis: 'own' });
  assert.match((await socket.waitForEvent('error')).message, /Signal is not connected/);
  await socket.emit('add-contact', { number: '8801712345678', platform: 'whatsapp', consent: true, consentBasis: 'explicit' });
  assert.match((await socket.waitForEvent('error')).message, /WhatsApp is not connected/);
  const exported = await fetch(`${server.baseUrl}/api/export`, { headers: { 'x-tracker-token': TOKEN } });
  const text = await exported.text();
  assert.equal(text.includes('8801712345678'), false);
  assert.deepEqual(JSON.parse(text), SEED);
});

test('set-probe-method validates the method and broadcasts changes', async () => {
  const socket = await SocketClient.connect(server.baseUrl, TOKEN);
  await socket.waitForPacket((packet) => packet.startsWith('40'));
  assert.equal(await socket.waitForEvent('probe-method'), 'delete');
  await socket.emit('set-probe-method', 'carrier-pigeon');
  assert.match((await socket.waitForEvent('error')).message, /Invalid probe method/);
  await socket.emit('set-probe-method', 'reaction');
  assert.equal(await socket.waitForEvent('probe-method'), 'reaction');
  await socket.emit('set-probe-method', 'delete');
  assert.equal(await socket.waitForEvent('probe-method'), 'delete');
});

test('add-contact is rate limited per client', async () => {
  const socket = await SocketClient.connect(server.baseUrl, TOKEN);
  await socket.waitForPacket((packet) => packet.startsWith('40'));
  let limited = false;
  for (let attempt = 0; attempt < 12 && !limited; attempt++) {
    await socket.emit('add-contact', { number: '8801712345678', platform: 'signal', consent: true, consentBasis: 'own' });
    const error = await socket.waitForEvent('error');
    if (/Rate limit/.test(error.message)) limited = true;
    else assert.match(error.message, /Signal is not connected/);
  }
  assert.equal(limited, true);
});

test('server refuses to start without a strong auth token', async () => {
  await expectStartupFailure({ TRACKER_AUTH_TOKEN: undefined }, /TRACKER_AUTH_TOKEN is required/);
  await expectStartupFailure({ TRACKER_AUTH_TOKEN: 'secret' }, /TRACKER_AUTH_TOKEN is required/);
  await expectStartupFailure({ TRACKER_AUTH_TOKEN: 'a'.repeat(64) }, /TRACKER_AUTH_TOKEN is required/);
});

test('server refuses unsafe configuration values at startup', async () => {
  await expectStartupFailure({ DATA_FILE: '../escape.jsonl' }, /DATA_FILE must stay inside/);
  await expectStartupFailure({ PORT: '80' }, /PORT must be/);
  await expectStartupFailure({ PORT: 'abc' }, /PORT must be/);
  await expectStartupFailure({ CLIENT_ORIGIN: 'http://evil.example.com' }, /CLIENT_ORIGIN must use https/);
  await expectStartupFailure({ SIGNAL_API_URL: 'http://evil.example.com' }, /SIGNAL_API_URL must use https/);
  await expectStartupFailure({ HOST: 'bad host!' }, /HOST is invalid/);
});

test('server starts on a wildcard host when a strong token is set', async () => {
  const wildcard = await startServer({ HOST: '0.0.0.0' }, false);
  try {
    const response = await fetch(`${wildcard.baseUrl}/health`);
    assert.equal(response.status, 200);
    const exported = await fetch(`${wildcard.baseUrl}/api/export`, { headers: { 'x-tracker-token': TOKEN } });
    assert.deepEqual(await exported.json(), []);
  } finally {
    await wildcard.stop();
  }
});

test('set-slow-probe-mode validates booleans, broadcasts state and updates health', async () => {
  const socket = await SocketClient.connect(server.baseUrl, TOKEN);
  await socket.waitForPacket((packet) => packet.startsWith('40'));
  assert.deepEqual(await socket.waitForEvent('slow-probe-mode'), { enabled: false, probeIntervalMs: 2000 });
  for (const invalid of ['yes', 1, null, {}, []]) {
    await socket.emit('set-slow-probe-mode', invalid);
    assert.match((await socket.waitForEvent('error')).message, /Invalid slow probe mode/);
  }
  await socket.emit('set-slow-probe-mode', true);
  assert.deepEqual(await socket.waitForEvent('slow-probe-mode'), { enabled: true, probeIntervalMs: 30000 });
  const slowHealth = await (await fetch(`${server.baseUrl}/health`)).json();
  assert.equal(slowHealth.whatsapp.slowProbeMode, true);
  assert.equal(slowHealth.whatsapp.probeIntervalMs, 30000);
  const second = await SocketClient.connect(server.baseUrl, TOKEN);
  await second.waitForPacket((packet) => packet.startsWith('40'));
  assert.deepEqual(await second.waitForEvent('slow-probe-mode'), { enabled: true, probeIntervalMs: 30000 });
  await socket.emit('set-slow-probe-mode', false);
  assert.deepEqual(await socket.waitForEvent('slow-probe-mode'), { enabled: false, probeIntervalMs: 2000 });
  assert.deepEqual(await second.waitForEvent('slow-probe-mode'), { enabled: false, probeIntervalMs: 2000 });
  const health = await (await fetch(`${server.baseUrl}/health`)).json();
  assert.equal(health.whatsapp.slowProbeMode, false);
  assert.equal(health.whatsapp.probeIntervalMs, 2000);
});
