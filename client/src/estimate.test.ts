import {
    clearLabels,
    deriveSeparability,
    loadLabels,
    loadSlowProbePref,
    normalizeDevices,
    parseEstimate,
    parseSeparability,
    saveLabel,
    saveSlowProbePref,
    summarizeLabels
} from './estimate';

beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
});

test('parses three-state fields in flat, nested, and probability forms', () => {
    expect(parseEstimate({ estimatedState: 'Foreground', estimateConfidence: 0.82, samples: 40 }))
        .toMatchObject({ kind: 'foreground', label: 'Foreground', confidence: 82, source: 'three-state' });
    expect(parseEstimate({ estimate: { state: 'ScreenOn', confidence: 61 } }))
        .toMatchObject({ kind: 'screen-on', label: 'Screen on', confidence: 61, source: 'three-state' });
    expect(parseEstimate({ probabilities: { foreground: 0.1, screenOn: 0.2, standby: 0.6, offline: 0.1 } }))
        .toMatchObject({ kind: 'standby', confidence: 60, source: 'three-state' });
    expect(parseEstimate({
        state: 'Online',
        confidence: 70,
        samples: 48,
        research: {
            state: 'ScreenOn',
            confidence: 58,
            separability: { verdict: 'usable', reason: 'Modes are apart.', modeRatio: 2.1, overlap: 0.1 }
        }
    })).toMatchObject({ kind: 'screen-on', confidence: 58, samples: 48, source: 'three-state' });
    expect(normalizeDevices([{
        jid: '491701234567:0@s.whatsapp.net',
        isPrimary: true,
        state: 'Online',
        research: { state: 'Foreground', confidence: 81, separability: { verdict: 'weak', reason: 'Weak split.' } }
    }])[0]).toMatchObject({ label: 'Primary device', separability: { verdict: 'Weak' } });
});

test('falls back to the legacy state and survives missing or junk fields', () => {
    expect(parseEstimate({ state: 'Online', confidence: 55 }))
        .toMatchObject({ kind: 'online', label: 'Online', confidence: 55, source: 'legacy' });
    expect(parseEstimate({ state: 'OFFLINE' })).toMatchObject({ kind: 'offline', label: 'Offline' });
    expect(parseEstimate(undefined).kind).toBe('unknown');
    expect(parseEstimate(null).kind).toBe('unknown');
    expect(parseEstimate({ state: 42, confidence: 'soon' }).kind).toBe('unknown');
    expect(normalizeDevices([null, 'junk', { state: 'Standby', confidence: 70 }, {}])).toHaveLength(2);
    expect(normalizeDevices(undefined)).toEqual([]);
});

test('confusion summary counts matches, uncertain, and decided accuracy', () => {
    const contactId = '491701234567@s.whatsapp.net';
    saveLabel(contactId, 'in-hand', parseEstimate({ estimatedState: 'Foreground', confidence: 80 }));
    saveLabel(contactId, 'in-hand', parseEstimate({ estimatedState: 'ScreenOn', confidence: 60 }));
    saveLabel(contactId, 'locked', parseEstimate({ estimatedState: 'Foreground', confidence: 70 }));
    saveLabel(contactId, 'airplane', parseEstimate({ state: 'OFFLINE', confidence: 90 }));
    saveLabel(contactId, 'locked', parseEstimate({ state: 'Calibrating...', confidence: 20 }));

    const labels = loadLabels(contactId);
    expect(labels).toHaveLength(5);
    const summary = summarizeLabels(labels);
    expect(summary.correct).toBe(3);
    expect(summary.accuracy).toBe(60);
    expect(summary.decided).toBe(4);
    expect(summary.decidedAccuracy).toBe(75);
    expect(summary.matrix['in-hand'].foreground).toBe(1);
    expect(summary.matrix.locked.uncertain).toBe(1);

    const stored = window.sessionStorage.getItem('groundTruthLabels.v1') || '';
    expect(stored).not.toContain('491701234567');

    clearLabels(contactId);
    expect(loadLabels(contactId)).toEqual([]);
});

test('slow-probe preference persists without storing the number', () => {
    const contactId = '491701234567@s.whatsapp.net';
    expect(loadSlowProbePref(contactId)).toBe(false);
    saveSlowProbePref(contactId, true);
    expect(loadSlowProbePref(contactId)).toBe(true);
    const stored = window.localStorage.getItem('slowProbePrefs.v1') || '';
    expect(stored).not.toContain('491701234567');
    saveSlowProbePref(contactId, false);
    expect(loadSlowProbePref(contactId)).toBe(false);
});

test('separability prefers the server verdict and otherwise uses local bands', () => {
    expect(parseSeparability({ verdict: 'Strong', ratio: 2.4 })?.verdict).toBe('Strong');
    expect(parseSeparability({ verdict: 'usable', reason: 'Modes apart.', modeRatio: 2.1, overlap: 0.1 })?.verdict).toBe('Strong');
    expect(parseSeparability({ verdict: 'no-usable-difference', reason: 'One mode.' })?.verdict).toBe('Not separable');
    expect(parseSeparability({ ratio: 1.05 })?.verdict).toBe('Not separable');
    expect(parseSeparability(undefined)).toBeUndefined();

    const points = [
        ...Array.from({ length: 6 }, (_, index) => ({ rtt: 100 + index * 5, state: 'Foreground', timestamp: index })),
        ...Array.from({ length: 6 }, (_, index) => ({ rtt: 320 + index * 8, state: 'Standby', timestamp: 10 + index }))
    ];
    expect(deriveSeparability({ points, labels: [] }).verdict).toBe('Strong');
    expect(deriveSeparability({ points: [], labels: [] }).verdict).toBe('Not enough data');
});
