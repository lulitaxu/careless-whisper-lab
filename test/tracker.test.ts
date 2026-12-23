import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { WhatsAppTracker, canonicalDeviceJid, DEFAULT_PROBE_INTERVAL_MS, SLOW_PROBE_INTERVAL_MS } from '../src/tracker.js';
import { SignalTracker } from '../src/signal-tracker.js';

const TARGET = '8801712345678@s.whatsapp.net';
const TARGET_DEVICE = '8801712345678:0@s.whatsapp.net';

function fakeSocket() {
  const ev = new EventEmitter();
  const ws: any = new EventEmitter();
  ws.isOpen = true;
  const sent: Array<{ jid: string; message: any }> = [];
  const subscribed: string[] = [];
  let counter = 0;
  const sock: any = {
    ev,
    ws,
    sent,
    subscribed,
    presenceSubscribe: async (jid: string) => { subscribed.push(jid); },
    sendMessage: async (jid: string, message: any) => {
      sent.push({ jid, message });
      counter += 1;
      return { key: { id: `PROBE${counter}`, remoteJid: jid } };
    },
    profilePictureUrl: async () => 'https://example.test/pic.jpg',
  };
  return sock;
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = () => undefined;
  try {
    return await run();
  } finally {
    console.log = original;
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

test('whatsapp tracker defaults to the delete probe and switches methods', async () => {
  await quietly(async () => {
    const tracker = new WhatsAppTracker(fakeSocket(), TARGET);
    assert.equal(tracker.getProbeMethod(), 'delete');
    tracker.setProbeMethod('reaction');
    assert.equal(tracker.getProbeMethod(), 'reaction');
    tracker.setProbeMethod('delete');
    assert.equal(tracker.getProbeMethod(), 'delete');
  });
});

test('signal tracker defaults to the reaction probe and switches methods', async () => {
  await quietly(async () => {
    const tracker = new SignalTracker('http://127.0.0.1:9/', '+8801712345678', '+12025550147');
    assert.equal(tracker.getProbeMethod(), 'reaction');
    tracker.setProbeMethod('message');
    assert.equal(tracker.getProbeMethod(), 'message');
    tracker.stopTracking();
  });
});

test('getProfilePicture returns the url and null on failure', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    assert.equal(await tracker.getProfilePicture(), 'https://example.test/pic.jpg');
    sock.profilePictureUrl = async () => { throw new Error('no picture'); };
    assert.equal(await tracker.getProfilePicture(), null);
  });
});

test('startTracking subscribes, emits an initial update and sends one probe', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    assert.deepEqual(sock.subscribed, [TARGET]);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].devices, []);
    assert.equal(updates[0].deviceCount, 0);
    assert.equal(updates[0].slowProbeMode, false);
    assert.equal(updates[0].probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS);
    assert.equal(updates[0].ownConnection.state, 'open');
    assert.equal(updates[0].ownConnection.connected, true);
    assert.equal(typeof tracker.getOwnConnectionHealth().lastProbeAt, 'number');
    assert.equal(sock.sent.length, 1);
    assert.equal(sock.sent[0].jid, TARGET);
    assert.equal(sock.sent[0].message.delete.remoteJid, TARGET);
    assert.equal(sock.sent[0].message.delete.fromMe, true);
    await tracker.startTracking();
    await tick();
    assert.equal(sock.sent.length, 1);
    tracker.stopTracking();
  });
});

test('delivery ack for a probe produces a device measurement update', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    const last = updates[updates.length - 1];
    assert.equal(last.devices.length, 1);
    assert.equal(last.deviceCount, 1);
    assert.equal(last.devices[0].jid, TARGET_DEVICE);
    assert.equal(last.devices[0].deviceJid, TARGET_DEVICE);
    assert.equal(last.devices[0].isPrimary, true);
    assert.equal(last.devices[0].receiptCount, 1);
    assert.equal(last.devices[0].lastRtt, last.devices[0].rtt);
    assert.equal(typeof last.devices[0].lastAckAt, 'number');
    assert.equal(last.lastAckDeviceJid, TARGET_DEVICE);
    assert.equal(typeof last.ownConnection.lastAckAt, 'number');
    assert.equal(last.devices[0].samples, 1);
    assert.equal(last.devices[0].state, 'Calibrating...');
    assert.ok(last.devices[0].rtt >= 1);
    tracker.stopTracking();
  });
});

test('server acks and duplicate acks produce no extra measurement, LID ack for probe counts', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 2 } }]);
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: false }, update: { status: 3 } }]);
    assert.equal(updates.length, 1);
    sock.ev.emit('messages.update', [{ key: { remoteJid: '12025550147@lid', id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    assert.equal(updates.length, 2);
    assert.equal(updates[1].devices[0].jid, '12025550147:0@lid');
    assert.equal(updates[1].deviceCount, 1);
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    assert.equal(updates.length, 2);
    tracker.stopTracking();
  });
});

test('stopTracking removes listeners and is safe to repeat', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    tracker.onUpdate = () => undefined;
    await tracker.startTracking();
    await tick();
    assert.equal(sock.ev.listenerCount('messages.update'), 1);
    assert.equal(sock.ev.listenerCount('presence.update'), 1);
    assert.equal(sock.ev.listenerCount('message-receipt.update'), 1);
    assert.equal(sock.ev.listenerCount('connection.update'), 1);
    assert.equal(sock.ws.listenerCount('CB:receipt'), 1);
    tracker.stopTracking();
    tracker.stopTracking();
    assert.equal(sock.ev.listenerCount('messages.update'), 0);
    assert.equal(sock.ev.listenerCount('presence.update'), 0);
    assert.equal(sock.ev.listenerCount('message-receipt.update'), 0);
    assert.equal(sock.ev.listenerCount('connection.update'), 0);
    assert.equal(sock.ws.listenerCount('CB:receipt'), 0);
  });
});

test('presence updates for the target are reflected in later updates', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    sock.ev.emit('presence.update', { presences: { [TARGET]: { lastKnownPresence: 'available' } } });
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    assert.equal(updates[updates.length - 1].presence, 'available');
    tracker.stopTracking();
  });
});

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

test('canonical device jids normalize the primary device and strip leading zeros', async () => {
  assert.equal(canonicalDeviceJid(TARGET), TARGET_DEVICE);
  assert.equal(canonicalDeviceJid('8801712345678:012@s.whatsapp.net'), '8801712345678:12@s.whatsapp.net');
  assert.equal(canonicalDeviceJid('not a jid'), null);
  assert.equal(canonicalDeviceJid(undefined), null);
});

test('raw receipts separate companion and primary devices without derived duplicates', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    sock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '8801712345678:12@s.whatsapp.net', type: 'inactive' } });
    sock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: TARGET } });
    sock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '8801712345678:12@s.whatsapp.net', type: 'inactive' } });
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    sock.ev.emit('message-receipt.update', [{ key: { remoteJid: TARGET, id: 'PROBE1' }, receipt: { userJid: TARGET, receiptTimestamp: 123 } }]);
    sock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '8801712345678:5@s.whatsapp.net', type: 'read' } });
    sock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '12025550147:3@s.whatsapp.net', recipient: TARGET, type: 'inactive' } });
    const last = updates[updates.length - 1];
    assert.equal(updates.length, 3);
    assert.equal(last.deviceCount, 2);
    assert.deepEqual(last.devices.map((device: any) => device.jid), [TARGET_DEVICE, '8801712345678:12@s.whatsapp.net']);
    assert.deepEqual(last.devices.map((device: any) => device.receiptCount), [1, 1]);
    assert.deepEqual(last.devices.map((device: any) => device.samples), [1, 1]);
    assert.deepEqual(last.devices.map((device: any) => device.state), ['Calibrating...', 'Calibrating...']);
    assert.ok(last.devices.every((device: any) => device.lastRtt >= 1 && typeof device.lastAckAt === 'number'));
    assert.equal(last.lastAckDeviceJid, TARGET_DEVICE);
    tracker.stopTracking();
  });
});

test('batched raw receipt items and participant device jids are counted', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    sock.ws.emit('CB:receipt', {
      attrs: { id: 'OTHER', from: TARGET, participant: '8801712345678:5@s.whatsapp.net', type: 'inactive' },
      content: [{ tag: 'list', content: [{ tag: 'item', attrs: { id: 'PROBE1' } }] }],
    });
    const last = updates[updates.length - 1];
    assert.equal(last.deviceCount, 1);
    assert.equal(last.devices[0].jid, '8801712345678:5@s.whatsapp.net');
    assert.equal(last.devices[0].isPrimary, false);
    tracker.stopTracking();
  });
});

test('receipt updates use participant device and ignore read-only receipts', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    const key = { remoteJid: TARGET, id: 'PROBE1', participant: '8801712345678:9@s.whatsapp.net' };
    sock.ev.emit('message-receipt.update', [{ key, receipt: { userJid: TARGET, readTimestamp: 123 } }]);
    assert.equal(updates.length, 1);
    sock.ev.emit('message-receipt.update', [{ key, receipt: { userJid: TARGET, receiptTimestamp: 124 } }]);
    assert.equal(updates.length, 2);
    assert.equal(updates[1].devices[0].jid, '8801712345678:9@s.whatsapp.net');
    tracker.stopTracking();
  });
});

test('early raw receipt is buffered per device and derived ack does not add a phantom primary', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    sock.sendMessage = async (jid: string, message: any) => {
      sock.sent.push({ jid, message });
      sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
      sock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '8801712345678:7@s.whatsapp.net', type: 'inactive' } });
      return { key: { id: 'PROBE1', remoteJid: jid } };
    };
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    const last = updates[updates.length - 1];
    assert.equal(last.deviceCount, 1);
    assert.equal(last.devices[0].jid, '8801712345678:7@s.whatsapp.net');
    assert.equal(last.devices[0].receiptCount, 1);
    tracker.stopTracking();
  });
});

test('slow probe mode validates booleans and exposes cadence state', async () => {
  await quietly(async () => {
    const tracker = new WhatsAppTracker(fakeSocket(), TARGET);
    assert.equal(tracker.getSlowProbeMode(), false);
    assert.equal(tracker.getProbeIntervalMs(), DEFAULT_PROBE_INTERVAL_MS);
    assert.deepEqual(tracker.setSlowProbeMode(true), { enabled: true, probeIntervalMs: SLOW_PROBE_INTERVAL_MS });
    assert.equal(tracker.getSlowProbeMode(), true);
    assert.throws(() => tracker.setSlowProbeMode('yes' as any), /boolean/);
    assert.deepEqual(tracker.setSlowProbeMode(false), { enabled: false, probeIntervalMs: DEFAULT_PROBE_INTERVAL_MS });
  });
});

test('probe cadence is 2s by default and 30s in slow probe mode', async () => {
  await quietly(async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    try {
      await tracker.startTracking();
      await flush();
      assert.equal(sock.sent.length, 1);
      mock.timers.tick(2200);
      await flush();
      assert.equal(sock.sent.length, 2);
      tracker.setSlowProbeMode(true);
      assert.equal(updates[updates.length - 1].slowProbeMode, true);
      assert.equal(updates[updates.length - 1].probeIntervalMs, SLOW_PROBE_INTERVAL_MS);
      mock.timers.tick(10000);
      await flush();
      assert.equal(sock.sent.length, 2);
      mock.timers.tick(21000);
      await flush();
      assert.equal(sock.sent.length, 3);
      tracker.setSlowProbeMode(false);
      mock.timers.tick(2200);
      await flush();
      assert.equal(sock.sent.length, 4);
    } finally {
      tracker.stopTracking();
      mock.timers.reset();
    }
  });
});

test('healthy probe timeout marks known devices offline', async () => {
  await quietly(async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    try {
      await tracker.startTracking();
      await flush();
      mock.timers.tick(11000);
      await flush();
      const last = updates[updates.length - 1];
      assert.equal(last.deviceCount, 1);
      assert.equal(last.devices[0].jid, TARGET_DEVICE);
      assert.equal(last.devices[0].state, 'OFFLINE');
      assert.equal(last.devices[0].receiptCount, 0);
      assert.equal(last.ownConnection.state, 'open');
    } finally {
      tracker.stopTracking();
      mock.timers.reset();
    }
  });
});

test('own connection outage suppresses offline marking and probes until reopen', async () => {
  await quietly(async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    try {
      await tracker.startTracking();
      await flush();
      assert.equal(sock.sent.length, 1);
      sock.ws.isOpen = false;
      sock.ev.emit('connection.update', { connection: 'close' });
      let last = updates[updates.length - 1];
      assert.equal(last.ownConnection.state, 'closed');
      assert.equal(last.ownConnection.connected, false);
      assert.equal(typeof last.ownConnection.lastCloseAt, 'number');
      mock.timers.tick(25000);
      await flush();
      assert.equal(sock.sent.length, 1);
      last = updates[updates.length - 1];
      assert.deepEqual(last.devices, []);
      assert.equal(last.deviceCount, 0);
      sock.ws.isOpen = true;
      sock.ev.emit('connection.update', { connection: 'open' });
      await flush();
      assert.equal(sock.sent.length, 2);
      last = updates[updates.length - 1];
      assert.equal(last.ownConnection.state, 'open');
      assert.equal(typeof last.ownConnection.lastOpenAt, 'number');
      sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE2', fromMe: true }, update: { status: 3 } }]);
      last = updates[updates.length - 1];
      assert.equal(last.devices[0].state, 'Calibrating...');
      assert.equal(typeof last.ownConnection.lastAckAt, 'number');
      assert.equal(typeof last.ownConnection.lastProbeAt, 'number');
    } finally {
      tracker.stopTracking();
      mock.timers.reset();
    }
  });
});

test('outage during a probe suppresses its timeout even after reopen', async () => {
  await quietly(async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    try {
      await tracker.startTracking();
      await flush();
      sock.ws.isOpen = false;
      sock.ev.emit('connection.update', { connection: 'close' });
      sock.ws.isOpen = true;
      sock.ev.emit('connection.update', { connection: 'open' });
      mock.timers.tick(11000);
      await flush();
      const last = updates[updates.length - 1];
      assert.deepEqual(last.devices, []);
      assert.equal(last.ownConnection.state, 'open');
    } finally {
      tracker.stopTracking();
      mock.timers.reset();
    }
  });
});

test('setSocket rebinds listeners and preserves in-flight probe acks', async () => {
  await quietly(async () => {
    const oldSock = fakeSocket();
    const tracker = new WhatsAppTracker(oldSock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    const newSock = fakeSocket();
    tracker.setSocket(newSock);
    await tick();
    assert.equal(oldSock.ev.listenerCount('messages.update'), 0);
    assert.equal(oldSock.ws.listenerCount('CB:receipt'), 0);
    assert.equal(newSock.ev.listenerCount('messages.update'), 1);
    assert.deepEqual(newSock.subscribed, [TARGET]);
    const before = updates.length;
    oldSock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '8801712345678:12@s.whatsapp.net', type: 'inactive' } });
    assert.equal(updates.length, before);
    newSock.ws.emit('CB:receipt', { attrs: { id: 'PROBE1', from: '8801712345678:12@s.whatsapp.net', type: 'inactive' } });
    const last = updates[updates.length - 1];
    assert.equal(last.deviceCount, 1);
    assert.equal(last.devices[0].jid, '8801712345678:12@s.whatsapp.net');
    tracker.stopTracking();
    assert.equal(newSock.ev.listenerCount('messages.update'), 0);
  });
});
