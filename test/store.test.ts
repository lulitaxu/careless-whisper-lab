import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, symlink, truncate, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { MeasurementStore, type MeasurementRecord } from '../src/store.js';

async function tempStore() {
  const dir = await mkdtemp(join(tmpdir(), 'tracker-store-'));
  const file = join(dir, 'nested', 'measurements.jsonl');
  return { dir, file, store: new MeasurementStore(file) };
}

function record(overrides: Partial<MeasurementRecord> = {}): MeasurementRecord {
  return {
    ts: '2026-12-24T00:00:00.000Z',
    platform: 'whatsapp',
    targetMasked: '***78',
    state: 'Online',
    rtt: 700,
    confidence: 80,
    median: 1000,
    ...overrides,
  };
}

test('store appends, lists in order and exports csv', async () => {
  const { store } = await tempStore();
  await store.append(record());
  await store.append(record({ ts: '2026-12-24T00:01:00.000Z', platform: 'signal', targetMasked: '***12', state: 'Standby', rtt: 1500, confidence: undefined, median: undefined }));
  const rows = await store.list();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, 'Online');
  assert.equal(rows[1].platform, 'signal');
  assert.equal(
    await store.csv(),
    'ts,platform,targetMasked,state,rtt,confidence,median\n'
      + '2026-12-24T00:00:00.000Z,whatsapp,***78,Online,700,80,1000\n'
      + '2026-12-24T00:01:00.000Z,signal,***12,Standby,1500,,\n',
  );
});

test('store returns empty results for a missing file', async () => {
  const { store } = await tempStore();
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.csv(), 'ts,platform,targetMasked,state,rtt,confidence,median\n');
});

test('store creates parent directories and writes owner-only files', async () => {
  const { file, store } = await tempStore();
  await store.append(record());
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(file, '..'))).mode & 0o777, 0o700);
});

test('store normalizes timestamps and drops unknown fields', async () => {
  const { file, store } = await tempStore();
  await store.append({ ...record({ ts: '2026-12-24T06:00:00+06:00' }), extra: 'drop-me' } as MeasurementRecord);
  const rows = await store.list();
  assert.equal(rows[0].ts, '2026-12-24T00:00:00.000Z');
  assert.equal('extra' in rows[0], false);
  assert.equal((await readFile(file, 'utf8')).includes('drop-me'), false);
});

test('store drops out-of-range optional metrics instead of persisting them', async () => {
  const { store } = await tempStore();
  await store.append(record({ confidence: 900, median: -5 }));
  const rows = await store.list();
  assert.equal(rows[0].confidence, undefined);
  assert.equal(rows[0].median, undefined);
});

test('store rejects records that could leak a full number or break csv', async () => {
  const { store } = await tempStore();
  await assert.rejects(store.append(record({ targetMasked: '8801712345678' })), /invalid measurement record/);
  await assert.rejects(store.append(record({ targetMasked: '***5678' })), /invalid measurement record/);
  await assert.rejects(store.append(record({ state: 'Online,INJECTED' })), /invalid measurement record/);
  await assert.rejects(store.append(record({ state: '=cmd' })), /invalid measurement record/);
  await assert.rejects(store.append(record({ platform: 'telegram' })), /invalid measurement record/);
  assert.deepEqual(await store.list(), []);
});

test('store rejects invalid timestamps and rtt values', async () => {
  const { store } = await tempStore();
  await assert.rejects(store.append(record({ ts: 'not-a-date' })), /invalid measurement record/);
  await assert.rejects(store.append(record({ rtt: -1 })), /invalid measurement record/);
  await assert.rejects(store.append(record({ rtt: Number.NaN })), /invalid measurement record/);
  await assert.rejects(store.append(record({ rtt: 60001 })), /invalid measurement record/);
  await store.append(record({ rtt: 0 }));
  assert.equal((await store.list()).length, 1);
});

test('store list returns the most recent records up to the limit', async () => {
  const { store } = await tempStore();
  for (let i = 0; i < 5; i++) await store.append(record({ rtt: i }));
  assert.deepEqual((await store.list(2)).map((row) => row.rtt), [3, 4]);
  assert.deepEqual((await store.list(0)).map((row) => row.rtt), [4]);
  assert.equal((await store.list(99999)).length, 5);
  assert.equal((await store.csv(1)).trim().split('\n').length, 2);
});

test('store skips corrupt and invalid lines but keeps valid records', async () => {
  const { file, store } = await tempStore();
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, [
    JSON.stringify(record({ rtt: 1 })),
    'CORRUPT',
    '',
    JSON.stringify({ ts: '2026-12-24T00:00:00.000Z', platform: 'whatsapp', targetMasked: '8801712345678', state: 'Online', rtt: 2 }),
    'x'.repeat(5000),
    JSON.stringify(record({ rtt: 3 })),
    '',
  ].join('\n'));
  assert.deepEqual((await store.list()).map((row) => row.rtt), [1, 3]);
});

test('store serializes concurrent appends without losing records', async () => {
  const { store } = await tempStore();
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.append(record({ rtt: i }))));
  const rows = await store.list(100);
  assert.equal(rows.length, 25);
  assert.deepEqual(rows.map((row) => row.rtt), Array.from({ length: 25 }, (_, i) => i));
});

test('store refuses to follow a symlinked data file', async () => {
  const { dir, file, store } = await tempStore();
  const target = join(dir, 'target.jsonl');
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(target, '');
  await symlink(target, file);
  await assert.rejects(store.append(record()), /invalid data file/);
  await assert.rejects(store.list());
  assert.equal(await readFile(target, 'utf8'), '');
});

test('store rotates the data file once it reaches the size cap', async () => {
  const { file, store } = await tempStore();
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, '');
  await truncate(file, 10 * 1024 * 1024);
  await store.append(record({ rtt: 42 }));
  assert.equal((await stat(`${file}.1`)).size, 10 * 1024 * 1024);
  assert.deepEqual((await store.list()).map((row) => row.rtt), [42]);
});

test('store reads only the tail of an oversized file', async () => {
  const { file, store } = await tempStore();
  await mkdir(join(file, '..'), { recursive: true });
  const lines = Array.from({ length: 30000 }, (_, i) => JSON.stringify(record({ rtt: i })));
  await writeFile(file, `${lines.join('\n')}\n`);
  assert.deepEqual((await store.list(3)).map((row) => row.rtt), [29997, 29998, 29999]);
});

test('store defaults to the DATA_FILE environment variable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracker-env-'));
  const file = join(dir, 'env.jsonl');
  const previous = process.env.DATA_FILE;
  process.env.DATA_FILE = file;
  try {
    const store = new MeasurementStore();
    await store.append(record());
    assert.equal((await store.list()).length, 1);
  } finally {
    if (previous === undefined) delete process.env.DATA_FILE;
    else process.env.DATA_FILE = previous;
  }
});
