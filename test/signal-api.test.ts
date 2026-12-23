import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { getSignalAccounts, getSignalQrLinkUrl, checkSignalNumber } from '../src/signal-tracker.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function withStub(handler: Handler, run: (baseUrl: string, paths: string[]) => Promise<void>) {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url || '');
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}`, paths);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('getSignalQrLinkUrl encodes the device name', () => {
  assert.equal(getSignalQrLinkUrl('http://localhost:8080'), 'http://localhost:8080/v1/qrcodelink?device_name=activity-tracker');
  assert.equal(getSignalQrLinkUrl('http://localhost:8080', 'my device&x'), 'http://localhost:8080/v1/qrcodelink?device_name=my%20device%26x');
});

test('getSignalAccounts maps account objects and plain strings', async () => {
  await withStub((_req, res) => json(res, 200, [{ number: '+8801712345678' }, '+12025550147']), async (baseUrl, paths) => {
    assert.deepEqual(await getSignalAccounts(baseUrl), ['+8801712345678', '+12025550147']);
    assert.deepEqual(paths, ['/v1/accounts']);
  });
});

test('getSignalAccounts returns empty on http errors', async () => {
  await withStub((_req, res) => json(res, 500, { error: 'down' }), async (baseUrl) => {
    assert.deepEqual(await getSignalAccounts(baseUrl), []);
  });
});

test('getSignalAccounts returns empty when the api is unreachable', async () => {
  const original = console.error;
  console.error = () => undefined;
  try {
    assert.deepEqual(await getSignalAccounts('http://127.0.0.1:9'), []);
  } finally {
    console.error = original;
  }
});

test('checkSignalNumber reports registered numbers and encodes the query', async () => {
  await withStub((_req, res) => json(res, 200, [{ registered: true }]), async (baseUrl, paths) => {
    assert.deepEqual(await checkSignalNumber(baseUrl, '+8801712345678', '+12025550147'), { registered: true });
    assert.deepEqual(paths, ['/v1/search/%2B8801712345678?numbers=%2B12025550147']);
  });
});

test('checkSignalNumber reports unregistered numbers', async () => {
  await withStub((_req, res) => json(res, 200, [{ registered: false }]), async (baseUrl) => {
    const result = await checkSignalNumber(baseUrl, '+8801712345678', '+12025550147');
    assert.equal(result.registered, false);
    assert.match(result.error || '', /not registered/);
  });
});

test('checkSignalNumber fails closed on empty, malformed and error responses', async () => {
  await withStub((_req, res) => json(res, 200, []), async (baseUrl) => {
    const result = await checkSignalNumber(baseUrl, '+1', '+2');
    assert.equal(result.registered, false);
    assert.match(result.error || '', /Failed to check/);
  });
  await withStub((_req, res) => json(res, 503, { error: 'down' }), async (baseUrl) => {
    assert.equal((await checkSignalNumber(baseUrl, '+1', '+2')).registered, false);
  });
  const result = await checkSignalNumber('http://127.0.0.1:9', '+1', '+2');
  assert.equal(result.registered, false);
  assert.match(result.error || '', /Signal API error/);
});
