export function maskId(value: unknown): string {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  if (digits.length <= 2) return '***';
  return `***${digits.slice(-2)}`;
}

export function cleanNumber(value: unknown): string {
  if (typeof value !== 'string' || value.length > 24) return '';
  const trimmed = value.trim();
  if (!/^\+?[0-9][0-9\s().-]*$/.test(trimmed)) return '';
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return '';
  return digits;
}

export type ConsentBasis = 'own' | 'explicit';

export interface ConsentInput {
  consent?: unknown;
  consentBasis?: unknown;
}

export function validateConsent(input: unknown): { ok: true; basis: ConsentBasis } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Consent confirmation required: only track your own number or a person who explicitly agreed.' };
  }
  const record = input as ConsentInput;
  if (record.consent !== true) return { ok: false, error: 'Consent confirmation required: only track your own number or a person who explicitly agreed.' };
  if (record.consentBasis !== 'own' && record.consentBasis !== 'explicit') return { ok: false, error: 'Choose consent basis: own number or explicit agreement.' };
  return { ok: true, basis: record.consentBasis };
}
