import { constants } from 'fs';
import { lstat, mkdir, open, rename } from 'fs/promises';
import { dirname } from 'path';

export interface MeasurementRecord {
  ts: string;
  platform: string;
  targetMasked: string;
  state: string;
  rtt: number;
  confidence?: number;
  median?: number;
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const NO_FOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

function boundedNumber(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function sanitizeRecord(input: unknown): MeasurementRecord | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  if (typeof record.ts !== 'string' || record.ts.length > 40) return null;
  const ts = new Date(record.ts);
  if (Number.isNaN(ts.getTime())) return null;
  if (record.platform !== 'whatsapp' && record.platform !== 'signal') return null;
  if (typeof record.targetMasked !== 'string' || !/^\*\*\*(\d{2})?$/.test(record.targetMasked)) return null;
  if (typeof record.state !== 'string' || !/^[A-Za-z][A-Za-z0-9 .:_-]{0,63}$/.test(record.state)) return null;
  const rtt = boundedNumber(record.rtt, 0, 60000);
  if (rtt === undefined) return null;
  const sanitized: MeasurementRecord = {
    ts: ts.toISOString(),
    platform: record.platform,
    targetMasked: record.targetMasked,
    state: record.state,
    rtt,
  };
  const confidence = boundedNumber(record.confidence, 0, 100);
  if (confidence !== undefined) sanitized.confidence = confidence;
  const median = boundedNumber(record.median, 0, 60000);
  if (median !== undefined) sanitized.median = median;
  return sanitized;
}

function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export class MeasurementStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private file = process.env.DATA_FILE || 'data/measurements.jsonl') {}

  append(record: MeasurementRecord): Promise<void> {
    const sanitized = sanitizeRecord(record);
    if (!sanitized) return Promise.reject(new Error('invalid measurement record'));
    const task = this.queue.then(() => this.appendNow(sanitized));
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async appendNow(record: MeasurementRecord): Promise<void> {
    const directory = dirname(this.file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('invalid data directory');
    try {
      const fileStat = await lstat(this.file);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new Error('invalid data file');
      if (fileStat.size >= MAX_FILE_BYTES) await rename(this.file, `${this.file}.1`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const handle = await open(this.file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NO_FOLLOW, 0o600);
    try {
      await handle.chmod(0o600);
      await handle.appendFile(`${JSON.stringify(record)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
  }

  async list(limit = 1000): Promise<MeasurementRecord[]> {
    const boundedLimit = Math.min(5000, Math.max(1, Math.floor(limit) || 1));
    let handle;
    try {
      handle = await open(this.file, constants.O_RDONLY | NO_FOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('invalid data file');
      const readBytes = Math.min(stat.size, MAX_READ_BYTES);
      const start = stat.size - readBytes;
      const buffer = Buffer.alloc(readBytes);
      if (readBytes > 0) await handle.read(buffer, 0, readBytes, start);
      const lines = buffer.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      const records: MeasurementRecord[] = [];
      for (const line of lines) {
        if (!line.trim() || line.length > 4096) continue;
        try {
          const record = sanitizeRecord(JSON.parse(line));
          if (record) records.push(record);
        } catch {
          continue;
        }
      }
      return records.slice(-boundedLimit);
    } finally {
      await handle.close();
    }
  }

  async csv(limit = 5000): Promise<string> {
    const rows = await this.list(limit);
    const head = 'ts,platform,targetMasked,state,rtt,confidence,median';
    const lines = rows.map((row) => [row.ts, row.platform, row.targetMasked, row.state, row.rtt, row.confidence ?? '', row.median ?? ''].map(csvCell).join(','));
    return [head, ...lines].join('\n') + '\n';
  }
}
