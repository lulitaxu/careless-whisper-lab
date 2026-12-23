import { createHash, timingSafeEqual } from 'crypto';

const PLACEHOLDER_TOKENS = new Set([
  'change-me-long-random-token',
  'changeme',
  'change-me',
  'secret',
  'password',
  'token',
  'your-token-here',
]);

export function isStrongAuthToken(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  if (token.length < 32 || token.length > 512) return false;
  if (/\s/.test(token)) return false;
  if (PLACEHOLDER_TOKENS.has(token.toLowerCase())) return false;
  return new Set(token).size >= 10;
}

export function tokenMatches(provided: unknown, expected: string | undefined): boolean {
  if (!expected || typeof provided !== 'string') return false;
  if (provided.length === 0 || provided.length > 512 || expected.length > 512) return false;
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export class RateLimiter {
  private hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(limit = 20, windowMs = 60000, maxKeys = 10000) {
    this.limit = Math.min(100000, Math.max(1, Math.floor(limit) || 1));
    this.windowMs = Math.min(86400000, Math.max(1, Math.floor(windowMs) || 1));
    this.maxKeys = Math.min(100000, Math.max(1, Math.floor(maxKeys) || 1));
  }

  private keyFor(key: unknown): string {
    const normalized = typeof key === 'string' ? key.trim().slice(0, 128) : '';
    return normalized || 'unknown';
  }

  private recent(key: string, now: number): number[] {
    const kept = (this.hits.get(key) || []).filter((time) => now - time < this.windowMs && time <= now);
    if (kept.length === 0) this.hits.delete(key);
    else this.hits.set(key, kept);
    return kept;
  }

  private pruneExpired(now: number): void {
    for (const key of Array.from(this.hits.keys())) this.recent(key, now);
  }

  isLimited(key: string, now = Date.now()): boolean {
    return this.recent(this.keyFor(key), now).length >= this.limit;
  }

  record(key: string, now = Date.now()): boolean {
    const normalizedKey = this.keyFor(key);
    const recent = this.recent(normalizedKey, now);
    if (recent.length >= this.limit) return false;
    if (recent.length === 0 && this.hits.size >= this.maxKeys) {
      this.pruneExpired(now);
      if (this.hits.size >= this.maxKeys) return false;
    }
    recent.push(now);
    this.hits.set(normalizedKey, recent);
    return true;
  }

  allow(key: string, now = Date.now()): boolean {
    return this.record(key, now);
  }

  reset(key: string): void {
    this.hits.delete(this.keyFor(key));
  }
}
