import test from 'node:test';
import assert from 'node:assert/strict';
import { isStrongAuthToken, tokenMatches, RateLimiter } from '../src/auth.js';

const STRONG = '0123456789abcdef0123456789abcdef0123456789abcdef';

test('isStrongAuthToken accepts long varied tokens', () => {
  assert.equal(isStrongAuthToken(STRONG), true);
  assert.equal(isStrongAuthToken('aB3$xY9!qW7#eR5&tY2*uI8(oP4)sD6f'), true);
});

test('isStrongAuthToken rejects short, placeholder and low-entropy tokens', () => {
  assert.equal(isStrongAuthToken('secret'), false);
  assert.equal(isStrongAuthToken('change-me-long-random-token'), false);
  assert.equal(isStrongAuthToken('0123456789abcdef0123456789abcde'), false);
  assert.equal(isStrongAuthToken('a'.repeat(64)), false);
  assert.equal(isStrongAuthToken('abababababababababababababababab'), false);
});

test('isStrongAuthToken rejects whitespace, oversized and non-string tokens', () => {
  assert.equal(isStrongAuthToken(`${STRONG.slice(0, 20)} ${STRONG.slice(20)}`), false);
  assert.equal(isStrongAuthToken('0123456789'.repeat(60)), false);
  assert.equal(isStrongAuthToken(undefined), false);
  assert.equal(isStrongAuthToken(null), false);
  assert.equal(isStrongAuthToken(12345678901234567890123456789012), false);
});

test('tokenMatches accepts only the exact token', () => {
  assert.equal(tokenMatches(STRONG, STRONG), true);
  assert.equal(tokenMatches('tökén-üñïcode-value', 'tökén-üñïcode-value'), true);
  assert.equal(tokenMatches(STRONG.toUpperCase(), STRONG), false);
  assert.equal(tokenMatches(`${STRONG} `, STRONG), false);
  assert.equal(tokenMatches(STRONG.slice(0, -1), STRONG), false);
  assert.equal(tokenMatches(`${STRONG}x`, STRONG), false);
});

test('tokenMatches fails closed when no token is configured', () => {
  assert.equal(tokenMatches(STRONG, undefined), false);
  assert.equal(tokenMatches(undefined, undefined), false);
  assert.equal(tokenMatches('', ''), false);
  assert.equal(tokenMatches(STRONG, ''), false);
});

test('tokenMatches rejects non-string and oversized provided values', () => {
  assert.equal(tokenMatches(undefined, STRONG), false);
  assert.equal(tokenMatches(null, STRONG), false);
  assert.equal(tokenMatches(42, STRONG), false);
  assert.equal(tokenMatches([STRONG], STRONG), false);
  assert.equal(tokenMatches('', STRONG), false);
  assert.equal(tokenMatches('x'.repeat(513), STRONG), false);
});

test('rate limiter allows up to the limit then blocks', () => {
  const limiter = new RateLimiter(2, 1000);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('a', 1), true);
  assert.equal(limiter.allow('a', 2), false);
  assert.equal(limiter.isLimited('a', 2), true);
});

test('rate limiter isolates keys', () => {
  const limiter = new RateLimiter(1, 1000);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('a', 1), false);
  assert.equal(limiter.allow('b', 1), true);
});

test('rate limiter window expires at the boundary', () => {
  const limiter = new RateLimiter(1, 1000);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('a', 999), false);
  assert.equal(limiter.allow('a', 1000), true);
});

test('blocked attempts do not extend the rate limit window', () => {
  const limiter = new RateLimiter(1, 1000);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('a', 500), false);
  assert.equal(limiter.allow('a', 900), false);
  assert.equal(limiter.allow('a', 1000), true);
});

test('rate limiter slides instead of resetting in fixed buckets', () => {
  const limiter = new RateLimiter(2, 1000);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('a', 600), true);
  assert.equal(limiter.allow('a', 700), false);
  assert.equal(limiter.allow('a', 1001), true);
  assert.equal(limiter.allow('a', 1002), false);
  assert.equal(limiter.allow('a', 1601), true);
});

test('isLimited does not consume quota and record mirrors allow', () => {
  const limiter = new RateLimiter(1, 1000);
  assert.equal(limiter.isLimited('a', 0), false);
  assert.equal(limiter.isLimited('a', 0), false);
  assert.equal(limiter.record('a', 0), true);
  assert.equal(limiter.isLimited('a', 1), true);
  assert.equal(limiter.record('a', 1), false);
});

test('rate limiter reset clears one key only', () => {
  const limiter = new RateLimiter(1, 1000);
  limiter.allow('a', 0);
  limiter.allow('b', 0);
  limiter.reset('a');
  assert.equal(limiter.allow('a', 1), true);
  assert.equal(limiter.allow('b', 1), false);
});

test('rate limiter normalizes keys into shared buckets', () => {
  const limiter = new RateLimiter(1, 1000);
  assert.equal(limiter.allow(' client ', 0), true);
  assert.equal(limiter.allow('client', 1), false);
  assert.equal(limiter.allow('', 0), true);
  assert.equal(limiter.allow('   ', 1), false);
  const long = 'k'.repeat(200);
  assert.equal(limiter.allow(long, 0), true);
  assert.equal(limiter.allow(`${'k'.repeat(128)}different-tail`, 1), false);
});

test('rate limiter bounds the number of tracked keys', () => {
  const limiter = new RateLimiter(5, 1000, 2);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('b', 0), true);
  assert.equal(limiter.allow('c', 0), false);
  assert.equal(limiter.allow('a', 1), true);
  assert.equal(limiter.allow('c', 1001), true);
});

test('rate limiter clamps unsafe constructor parameters', () => {
  const limiter = new RateLimiter(0, 0);
  assert.equal(limiter.allow('a', 0), true);
  assert.equal(limiter.allow('a', 0), false);
  assert.equal(limiter.allow('a', 1), true);
  const fallback = new RateLimiter(Number.NaN, Number.NaN);
  assert.equal(fallback.allow('a', 0), true);
});

test('rate limiter default allows twenty requests per minute', () => {
  const limiter = new RateLimiter();
  for (let i = 0; i < 20; i++) assert.equal(limiter.allow('a', i), true);
  assert.equal(limiter.allow('a', 20), false);
  assert.equal(limiter.allow('a', 60000), true);
});
