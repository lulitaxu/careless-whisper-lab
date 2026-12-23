import test from 'node:test';
import assert from 'node:assert/strict';
import { maskId, cleanNumber, validateConsent } from '../src/privacy.js';

test('maskId keeps only the last two digits', () => {
  assert.equal(maskId('8801712345678@s.whatsapp.net'), '***78');
  assert.equal(maskId('+880 1712-345678'), '***78');
  assert.equal(maskId('signal:8801712345678'), '***78');
  assert.equal(maskId('123'), '***23');
});

test('maskId fully masks short, empty and non-string values', () => {
  assert.equal(maskId(''), '***');
  assert.equal(maskId('1'), '***');
  assert.equal(maskId('12'), '***');
  assert.equal(maskId('no digits here'), '***');
  assert.equal(maskId(null), '***');
  assert.equal(maskId(undefined), '***');
  assert.equal(maskId(8801712345678), '***');
  assert.equal(maskId({}), '***');
});

test('cleanNumber accepts international numbers with common separators', () => {
  assert.equal(cleanNumber('8801712345678'), '8801712345678');
  assert.equal(cleanNumber('+880 1712-345678'), '8801712345678');
  assert.equal(cleanNumber('+1 (202) 555-0147'), '12025550147');
  assert.equal(cleanNumber('  +44.20.7946.0958  '), '442079460958');
  assert.equal(cleanNumber('1234567'), '1234567');
});

test('cleanNumber rejects local, short, long and malformed numbers', () => {
  assert.equal(cleanNumber('01712345678'), '');
  assert.equal(cleanNumber('123456'), '');
  assert.equal(cleanNumber('1234567890123456'), '');
  assert.equal(cleanNumber('8801712345678@s.whatsapp.net'), '');
  assert.equal(cleanNumber('call-me-now'), '');
  assert.equal(cleanNumber('+'), '');
  assert.equal(cleanNumber(''), '');
  assert.equal(cleanNumber('+880 1712 3456 7890 1234'), '');
});

test('cleanNumber rejects non-string input', () => {
  assert.equal(cleanNumber(8801712345678), '');
  assert.equal(cleanNumber(null), '');
  assert.equal(cleanNumber(undefined), '');
  assert.equal(cleanNumber(['8801712345678']), '');
  assert.equal(cleanNumber({ number: '8801712345678' }), '');
});

test('validateConsent accepts own and explicit bases', () => {
  assert.deepEqual(validateConsent({ consent: true, consentBasis: 'own' }), { ok: true, basis: 'own' });
  assert.deepEqual(validateConsent({ consent: true, consentBasis: 'explicit' }), { ok: true, basis: 'explicit' });
  assert.deepEqual(
    validateConsent({ consent: true, consentBasis: 'own', number: '8801712345678', platform: 'signal' }),
    { ok: true, basis: 'own' },
  );
});

test('validateConsent requires the boolean true, not truthy substitutes', () => {
  for (const input of [{}, { consent: false, consentBasis: 'own' }, { consent: 'true', consentBasis: 'own' }, { consent: 1, consentBasis: 'own' }]) {
    const result = validateConsent(input);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /Consent confirmation required/);
  }
});

test('validateConsent requires a known basis', () => {
  for (const input of [{ consent: true }, { consent: true, consentBasis: 'friend' }, { consent: true, consentBasis: 'OWN' }, { consent: true, consentBasis: true }]) {
    const result = validateConsent(input);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /consent basis/);
  }
});

test('validateConsent rejects non-object input', () => {
  for (const input of [null, undefined, 'own', 42, true, [{ consent: true, consentBasis: 'own' }]]) {
    assert.equal(validateConsent(input).ok, false);
  }
});
