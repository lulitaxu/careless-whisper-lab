import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { WhatsAppTracker } from '../src/tracker.js';
import { SignalTracker } from '../src/signal-tracker.js';

const TARGET = '8801712345678@s.whatsapp.net';

function fakeSocket() {
  const ev = new EventEmitter();
  const ws = new EventEmitter();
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
    assert.equal(updates[0].deviceCount, 1);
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
    assert.equal(last.devices[0].jid, TARGET);
    assert.equal(last.devices[0].samples, 1);
    assert.equal(last.devices[0].state, 'Calibrating...');
    assert.ok(last.devices[0].rtt >= 1);
    tracker.stopTracking();
  });
});

test('server acks, foreign chats and duplicate acks produce no measurement', async () => {
  await quietly(async () => {
    const sock = fakeSocket();
    const tracker = new WhatsAppTracker(sock, TARGET);
    const updates: any[] = [];
    tracker.onUpdate = (data) => updates.push(data);
    await tracker.startTracking();
    await tick();
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 2 } }]);
    sock.ev.emit('messages.update', [{ key: { remoteJid: '12025550147@s.whatsapp.net', id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: false }, update: { status: 3 } }]);
    assert.equal(updates.length, 1);
    sock.ev.emit('messages.update', [{ key: { remoteJid: TARGET, id: 'PROBE1', fromMe: true }, update: { status: 3 } }]);
    assert.equal(updates.length, 2);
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
    assert.equal(sock.ws.listenerCount('CB:receipt'), 1);
    tracker.stopTracking();
    tracker.stopTracking();
    assert.equal(sock.ev.listenerCount('messages.update'), 0);
    assert.equal(sock.ev.listenerCount('presence.update'), 0);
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
