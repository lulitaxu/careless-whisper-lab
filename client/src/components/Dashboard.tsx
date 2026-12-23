import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Plus, Trash2, Zap, MessageCircle, Settings, X } from 'lucide-react';
import { socket, Platform, ConnectionState } from '../App';
import { ContactCard } from './ContactCard';
import { Login } from './Login';
import { AlertSettings, loadAlertSettings, saveAlertSettings, requestNotificationPermission, notifyStateChange } from '../alerts';
import {
    finiteNumber,
    loadSlowProbePref,
    normalizeDevices,
    parseEstimate,
    parseSlowProbe,
    saveSlowProbePref,
    summaryEstimate
} from '../estimate';

type ProbeMethod = 'delete' | 'reaction';
type ConsentBasis = 'own' | 'explicit';

interface DashboardProps {
    connectionState: ConnectionState;
    isConnected: boolean;
}

interface TrackerData {
    rtt: number;
    avg: number;
    median: number;
    threshold: number;
    state: string;
    timestamp: number;
}

interface ContactInfo {
    jid: string;
    displayNumber: string;
    contactName: string;
    data: TrackerData[];
    devices: unknown[];
    deviceCount: number;
    presence: string | null;
    profilePic: string | null;
    platform: Platform;
    contactEstimate?: unknown;
    separability?: unknown;
    slowProbe: boolean;
    slowProbeConfirmed: boolean;
    probeIntervalMs?: number;
    ownConnection?: unknown;
    lastUpdateAt: number | null;
}

const MAX_DATA_POINTS = 20000;
const ADD_TIMEOUT_MS = 15000;
const SLOW_PROBE_INTERVAL_MS = 30000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emitSlowProbe(enabled: boolean): void {
    socket.emit('set-slow-probe-mode', enabled);
}

function blankContact(jid: string, displayNumber: string, platform: Platform): ContactInfo {
    return {
        jid,
        displayNumber,
        contactName: displayNumber,
        data: [],
        devices: [],
        deviceCount: 0,
        presence: null,
        profilePic: null,
        platform,
        slowProbe: false,
        slowProbeConfirmed: false,
        lastUpdateAt: null
    };
}

export function Dashboard({ connectionState, isConnected }: DashboardProps) {
    const [inputNumber, setInputNumber] = useState('');
    const [selectedPlatform, setSelectedPlatform] = useState<Platform>(
        connectionState.whatsapp ? 'whatsapp' : 'signal'
    );
    const [contacts, setContacts] = useState<Map<string, ContactInfo>>(new Map());
    const [error, setError] = useState<string | null>(null);
    const [privacyMode, setPrivacyMode] = useState(false);
    const [probeMethod, setProbeMethod] = useState<ProbeMethod>('delete');
    const [showConnections, setShowConnections] = useState(false);
    const [consent, setConsent] = useState(false);
    const [consentBasis, setConsentBasis] = useState<ConsentBasis>('own');
    const [isAdding, setIsAdding] = useState(false);
    const [alertSettings, setAlertSettings] = useState<AlertSettings>(loadAlertSettings);
    const [slowProbe, setSlowProbe] = useState(() => loadSlowProbePref('global-samsung-slow-probe'));
    const [slowProbeConfirmed, setSlowProbeConfirmed] = useState(false);
    const [slowProbeIntervalMs, setSlowProbeIntervalMs] = useState<number | undefined>(
        () => (loadSlowProbePref('global-samsung-slow-probe') ? SLOW_PROBE_INTERVAL_MS : undefined)
    );
    const previousStates = useRef<Map<string, string>>(new Map());
    const lastAlertAt = useRef<Map<string, number>>(new Map());
    const alertSettingsRef = useRef(alertSettings);
    alertSettingsRef.current = alertSettings;
    const addTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const cleanNumber = inputNumber.replace(/\D/g, '');
    const numberLooksValid = cleanNumber.length >= 7 && cleanNumber.length <= 15;
    const selectedPlatformLinked = selectedPlatform === 'whatsapp' ? connectionState.whatsapp : connectionState.signal;
    const canAdd = isConnected && selectedPlatformLinked && numberLooksValid && consent && !isAdding;

    const addBlockers: string[] = [];
    if (!isConnected) addBlockers.push('the server is not connected');
    if (!selectedPlatformLinked) addBlockers.push(`${selectedPlatform === 'whatsapp' ? 'WhatsApp' : 'Signal'} is not linked`);
    if (!inputNumber.trim()) addBlockers.push('enter a phone number');
    else if (!numberLooksValid) addBlockers.push('the number must be 7 to 15 digits including country code');
    if (!consent) addBlockers.push('confirm consent for this exact number');
    if (isAdding) addBlockers.push('the previous add request is still pending');

    useEffect(() => {
        if (selectedPlatform === 'whatsapp' && !connectionState.whatsapp && connectionState.signal) {
            setSelectedPlatform('signal');
        }
        if (selectedPlatform === 'signal' && !connectionState.signal && connectionState.whatsapp) {
            setSelectedPlatform('whatsapp');
        }
    }, [connectionState.whatsapp, connectionState.signal, selectedPlatform]);

    useEffect(() => {
        function finishAdd() {
            setIsAdding(false);
            if (addTimer.current) {
                clearTimeout(addTimer.current);
                addTimer.current = null;
            }
        }

        function applySlowProbeFields(contact: ContactInfo, source: unknown): void {
            const parsed = parseSlowProbe(source);
            if (parsed.slowProbe !== undefined) {
                contact.slowProbe = parsed.slowProbe;
                contact.slowProbeConfirmed = true;
            }
            if (parsed.intervalMs !== undefined) {
                contact.probeIntervalMs = parsed.intervalMs;
                contact.slowProbeConfirmed = true;
            }
        }

        function onTrackerUpdate(update: unknown) {
            if (!isRecord(update) || typeof update.jid !== 'string') return;
            const jid = update.jid;
            const data = update;

            setContacts(prev => {
                const contact = prev.get(jid);
                if (!contact) return prev;
                const next = new Map(prev);
                const updatedContact: ContactInfo = { ...contact, lastUpdateAt: Date.now() };

                if (data.presence === null || typeof data.presence === 'string') {
                    updatedContact.presence = data.presence;
                }
                const deviceCount = finiteNumber(data.deviceCount ?? data.devicesCount ?? data.device_count);
                if (deviceCount !== undefined) {
                    updatedContact.deviceCount = Math.max(0, Math.round(deviceCount));
                }
                if (Array.isArray(data.devices)) {
                    updatedContact.devices = data.devices.filter(isRecord);
                    if (deviceCount === undefined && updatedContact.devices.length > 0) {
                        updatedContact.deviceCount = updatedContact.devices.length;
                    }
                }
                if (data.estimate !== undefined || data.estimatedState !== undefined || data.activityState !== undefined ||
                    data.threeState !== undefined || data.classification !== undefined || data.probabilities !== undefined ||
                    data.stateProbabilities !== undefined) {
                    updatedContact.contactEstimate = data;
                }
                if (data.separability !== undefined || data.signalSeparability !== undefined ||
                    data.separation !== undefined || data.separabilityVerdict !== undefined) {
                    updatedContact.separability = data.separability ?? data.signalSeparability ?? data.separation ?? data.separabilityVerdict;
                }
                applySlowProbeFields(updatedContact, data);
                if (data.ownConnection !== undefined) {
                    updatedContact.ownConnection = data.ownConnection;
                }

                const devices = normalizeDevices(updatedContact.devices);
                const estimate = summaryEstimate(parseEstimate(updatedContact.contactEstimate), devices);
                if (estimate.kind !== 'unknown' && estimate.kind !== 'calibrating') {
                    const previousState = previousStates.current.get(jid);
                    const nowMs = Date.now();
                    if (previousState && previousState !== estimate.label && nowMs - (lastAlertAt.current.get(jid) || 0) > 30000) {
                        lastAlertAt.current.set(jid, nowMs);
                        notifyStateChange(contact.contactName, previousState, estimate.label, alertSettingsRef.current);
                    }
                    previousStates.current.set(jid, estimate.label);
                }

                const chartDevice = devices.find(device => device.rtt !== undefined && device.rtt > 0);
                const rootRtt = finiteNumber(data.rtt);
                const rtt = chartDevice?.rtt ?? (rootRtt !== undefined && rootRtt > 0 ? rootRtt : undefined);
                if (rtt !== undefined) {
                    const median = finiteNumber(data.median) ?? chartDevice?.median ?? 0;
                    const newDataPoint: TrackerData = {
                        rtt,
                        avg: chartDevice?.avg ?? finiteNumber(data.avg) ?? rtt,
                        median,
                        threshold: finiteNumber(data.threshold) ?? 0,
                        state: estimate.label,
                        timestamp: finiteNumber(data.timestamp) ?? Date.now()
                    };
                    updatedContact.data = [...updatedContact.data, newDataPoint].slice(-MAX_DATA_POINTS);
                }

                next.set(jid, updatedContact);
                return next;
            });
        }

        function onProfilePic(data: { jid: string; url: string | null }) {
            if (!data || typeof data.jid !== 'string') return;
            setContacts(prev => {
                const contact = prev.get(data.jid);
                if (!contact) return prev;
                const next = new Map(prev);
                next.set(data.jid, { ...contact, profilePic: typeof data.url === 'string' ? data.url : null });
                return next;
            });
        }

        function onContactName(data: { jid: string; name: string }) {
            if (!data || typeof data.jid !== 'string' || typeof data.name !== 'string') return;
            setContacts(prev => {
                const contact = prev.get(data.jid);
                if (!contact) return prev;
                const next = new Map(prev);
                next.set(data.jid, { ...contact, contactName: data.name });
                return next;
            });
        }

        function onContactAdded(data: { jid: string; number: string; platform?: Platform }) {
            finishAdd();
            if (!data || typeof data.jid !== 'string') return;
            setError(null);
            const platform = data.platform === 'signal' ? 'signal' : 'whatsapp';
            const displayNumber = typeof data.number === 'string' ? data.number : data.jid;
            const contact = blankContact(data.jid, displayNumber, platform);
            applySlowProbeFields(contact, data);
            setContacts(prev => {
                const next = new Map(prev);
                next.set(data.jid, contact);
                return next;
            });
            setInputNumber('');
            setConsent(false);
        }

        function onContactRemoved(jid: string) {
            if (typeof jid !== 'string') return;
            previousStates.current.delete(jid);
            setContacts(prev => {
                if (!prev.has(jid)) return prev;
                const next = new Map(prev);
                next.delete(jid);
                return next;
            });
        }

        function onError(data: { jid?: string; message: string }) {
            finishAdd();
            setError(data?.message || 'The server reported an error without details. Nothing was added.');
        }

        function onProbeMethod(method: ProbeMethod) {
            if (method === 'delete' || method === 'reaction') setProbeMethod(method);
        }

        function onSlowProbeAck(data: unknown) {
            if (!isRecord(data) || typeof data.jid !== 'string') return;
            const jid = data.jid;
            setContacts(prev => {
                const contact = prev.get(jid);
                if (!contact) return prev;
                const updatedContact = { ...contact };
                applySlowProbeFields(updatedContact, data);
                if (data.ownConnection !== undefined) {
                    updatedContact.ownConnection = data.ownConnection;
                }
                const next = new Map(prev);
                next.set(jid, updatedContact);
                return next;
            });
        }

        function onTrackedContacts(tracked: unknown) {
            if (!Array.isArray(tracked)) return;
            setContacts(prev => {
                const next = new Map(prev);
                tracked.forEach(entry => {
                    if (!isRecord(entry) || typeof entry.id !== 'string') return;
                    const platform: Platform = entry.platform === 'signal' ? 'signal' : 'whatsapp';
                    const existing = next.get(entry.id);
                    if (existing) {
                        const updatedContact = { ...existing };
                        applySlowProbeFields(updatedContact, entry);
                        next.set(entry.id, updatedContact);
                        return;
                    }
                    const displayNumber = platform === 'signal' ? entry.id.replace('signal:', '') : entry.id.split('@')[0];
                    const contact = blankContact(entry.id, displayNumber, platform);
                    applySlowProbeFields(contact, entry);
                    const deviceCount = finiteNumber(entry.deviceCount);
                    if (deviceCount !== undefined) contact.deviceCount = Math.max(0, Math.round(deviceCount));
                    if (Array.isArray(entry.devices)) contact.devices = entry.devices.filter(isRecord);
                    next.set(entry.id, contact);
                });
                return next;
            });
        }

        socket.on('tracker-update', onTrackerUpdate);
        socket.on('profile-pic', onProfilePic);
        socket.on('contact-name', onContactName);
        socket.on('contact-added', onContactAdded);
        socket.on('contact-removed', onContactRemoved);
        socket.on('error', onError);
        socket.on('probe-method', onProbeMethod);
        socket.on('slow-probe-mode', onSlowProbeAck);
        socket.on('probe-interval', onSlowProbeAck);
        socket.on('slow-probe', onSlowProbeAck);
        socket.on('tracked-contacts', onTrackedContacts);

        socket.emit('get-tracked-contacts');

        return () => {
            socket.off('tracker-update', onTrackerUpdate);
            socket.off('profile-pic', onProfilePic);
            socket.off('contact-name', onContactName);
            socket.off('contact-added', onContactAdded);
            socket.off('contact-removed', onContactRemoved);
            socket.off('error', onError);
            socket.off('probe-method', onProbeMethod);
            socket.off('slow-probe-mode', onSlowProbeAck);
            socket.off('probe-interval', onSlowProbeAck);
            socket.off('slow-probe', onSlowProbeAck);
            socket.off('tracked-contacts', onTrackedContacts);
            if (addTimer.current) {
                clearTimeout(addTimer.current);
                addTimer.current = null;
            }
        };
    }, []);

    const handleAdd = (event: React.FormEvent) => {
        event.preventDefault();
        if (!canAdd) {
            setError(`Cannot start the test yet: ${addBlockers.join('; ')}.`);
            return;
        }
        setError(null);
        setIsAdding(true);
        addTimer.current = setTimeout(() => {
            setIsAdding(false);
            setError('No reply from the server after 15 seconds. The test may not have started. Check the server and the linked account, then try again.');
        }, ADD_TIMEOUT_MS);
        socket.emit('add-contact', { number: cleanNumber, platform: selectedPlatform, consent, consentBasis });
    };

    const handleRemove = (jid: string) => {
        socket.emit('remove-contact', jid);
    };

    const handleProbeMethodChange = (method: ProbeMethod) => {
        setProbeMethod(method);
        socket.emit('set-probe-method', method);
    };

    const handleSlowProbeChange = (enabled: boolean) => {
        saveSlowProbePref('global-samsung-slow-probe', enabled);
        setSlowProbe(enabled);
        setSlowProbeConfirmed(false);
        setSlowProbeIntervalMs(enabled ? SLOW_PROBE_INTERVAL_MS : undefined);
        emitSlowProbe(enabled);
    };

    const toggleButtonClass = (active: boolean, activeClass: string) =>
        `flex items-center gap-1.5 px-3 py-2 text-sm font-medium transition-colors ${active ? activeClass : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`;

    const inputClass = 'w-full rounded-lg border border-zinc-700 bg-zinc-950 px-4 py-2.5 text-zinc-100 placeholder:text-zinc-500';

    return (
        <div className="space-y-6">
            <section aria-labelledby="add-contact-heading" className="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-6 shadow-xl shadow-black/30">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex flex-wrap items-center gap-4">
                        <h2 id="add-contact-heading" className="text-xl font-semibold text-zinc-50">Add a consented test contact</h2>
                        <button
                            type="button"
                            onClick={() => setShowConnections(!showConnections)}
                            aria-expanded={showConnections}
                            className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                                showConnections ? 'bg-zinc-100 text-zinc-900' : 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                            }`}
                        >
                            <Settings aria-hidden="true" size={14} />
                            {showConnections ? 'Hide connections' : 'Manage connections'}
                        </button>
                    </div>
                    <button
                        type="button"
                        onClick={() => setPrivacyMode(!privacyMode)}
                        aria-pressed={privacyMode}
                        className={`flex items-center gap-2 rounded-lg px-4 py-2 font-medium transition-colors ${
                            privacyMode ? 'bg-emerald-700 text-white hover:bg-emerald-600' : 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700'
                        }`}
                    >
                        {privacyMode ? <EyeOff aria-hidden="true" size={20} /> : <Eye aria-hidden="true" size={20} />}
                        <span>Privacy mode {privacyMode ? 'on' : 'off'}</span>
                    </button>
                </div>

                <p className="mb-4 text-sm text-zinc-400">
                    Privacy mode only hides names, numbers, and profile pictures on this screen, for
                    example while screen sharing. It does not change what the test sends.
                </p>

                <div className="mb-4 flex flex-wrap items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-sm text-zinc-200">
                    <span className="font-medium text-zinc-100">State change alerts</span>
                    <label className="flex items-center gap-2">
                        <input type="checkbox" className="h-4 w-4 accent-emerald-500" checked={alertSettings.enabled} onChange={async (event) => { const next = { ...alertSettings, enabled: event.target.checked }; setAlertSettings(next); saveAlertSettings(next); if (next.enabled) await requestNotificationPermission(); }} />
                        Browser notification
                    </label>
                    <label className="flex items-center gap-2">
                        <input type="checkbox" className="h-4 w-4 accent-emerald-500" checked={alertSettings.sound} disabled={!alertSettings.enabled} onChange={(event) => { const next = { ...alertSettings, sound: event.target.checked }; setAlertSettings(next); saveAlertSettings(next); }} />
                        Sound
                    </label>
                    <span className="text-xs text-zinc-500">Alerts stay on this device, max one per contact per 30 seconds.</span>
                </div>
                <form onSubmit={handleAdd} noValidate>
                    <div className="flex flex-wrap items-end gap-4">
                        <fieldset>
                            <legend className="mb-1 text-sm font-medium text-zinc-300">Platform</legend>
                            <div className="flex overflow-hidden rounded-lg border border-zinc-700">
                                <button
                                    type="button"
                                    onClick={() => setSelectedPlatform('whatsapp')}
                                    disabled={!connectionState.whatsapp}
                                    aria-pressed={selectedPlatform === 'whatsapp'}
                                    className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium transition-colors ${
                                        selectedPlatform === 'whatsapp'
                                            ? 'bg-emerald-700 text-white'
                                            : connectionState.whatsapp
                                                ? 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                                                : 'cursor-not-allowed bg-zinc-900 text-zinc-500'
                                    }`}
                                >
                                    <MessageCircle aria-hidden="true" size={16} />
                                    WhatsApp{connectionState.whatsapp ? '' : ' (not linked)'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setSelectedPlatform('signal')}
                                    disabled={!connectionState.signal}
                                    aria-pressed={selectedPlatform === 'signal'}
                                    className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium transition-colors ${
                                        selectedPlatform === 'signal'
                                            ? 'bg-sky-700 text-white'
                                            : connectionState.signal
                                                ? 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                                                : 'cursor-not-allowed bg-zinc-900 text-zinc-500'
                                    }`}
                                >
                                    <MessageCircle aria-hidden="true" size={16} />
                                    Signal{connectionState.signal ? '' : ' (not linked)'}
                                </button>
                            </div>
                        </fieldset>

                        <div className="min-w-64 flex-1">
                            <label htmlFor="test-number" className="mb-1 block text-sm font-medium text-zinc-300">
                                Phone number with country code
                            </label>
                            <input
                                id="test-number"
                                type="tel"
                                inputMode="tel"
                                autoComplete="off"
                                placeholder="For example 491701234567"
                                aria-describedby="add-help"
                                aria-invalid={inputNumber.trim().length > 0 && !numberLooksValid}
                                className={inputClass}
                                value={inputNumber}
                                onChange={(event) => {
                                    setInputNumber(event.target.value);
                                    setConsent(false);
                                }}
                            />
                        </div>

                        <button
                            type="submit"
                            disabled={!canAdd}
                            aria-describedby="add-help"
                            className="flex items-center gap-2 rounded-lg bg-emerald-700 px-6 py-2.5 font-medium text-white transition-colors hover:bg-emerald-600 disabled:cursor-not-allowed disabled:bg-zinc-700 disabled:text-zinc-400"
                        >
                            <Plus aria-hidden="true" size={20} />
                            {isAdding ? 'Starting test...' : 'Start test'}
                        </button>
                    </div>

                    <fieldset className="mt-5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4">
                        <legend className="px-1 text-sm font-semibold text-zinc-100">Consent for this exact number</legend>
                        <div className="space-y-2">
                            <label className="flex items-start gap-2 text-sm text-zinc-200">
                                <input
                                    type="radio"
                                    name="consent-basis"
                                    value="own"
                                    checked={consentBasis === 'own'}
                                    onChange={() => {
                                        setConsentBasis('own');
                                        setConsent(false);
                                    }}
                                    className="mt-0.5 accent-emerald-500"
                                />
                                <span><strong>My own number.</strong> I control this number and the linked account sending the probes.</span>
                            </label>
                            <label className="flex items-start gap-2 text-sm text-zinc-200">
                                <input
                                    type="radio"
                                    name="consent-basis"
                                    value="explicit"
                                    checked={consentBasis === 'explicit'}
                                    onChange={() => {
                                        setConsentBasis('explicit');
                                        setConsent(false);
                                    }}
                                    className="mt-0.5 accent-emerald-500"
                                />
                                <span><strong>Explicit agreement.</strong> This person agreed to this activity-timing test, knowing probes will be sent from my linked account.</span>
                            </label>
                        </div>
                        <label className="mt-3 flex items-start gap-2 text-sm font-medium text-zinc-50">
                            <input
                                type="checkbox"
                                checked={consent}
                                onChange={(event) => setConsent(event.target.checked)}
                                className="mt-0.5 h-4 w-4 accent-emerald-500"
                            />
                            <span>
                                {consentBasis === 'own'
                                    ? 'I confirm the number above is my own. I understand probes will be sent to it and timing estimates will be recorded.'
                                    : 'I confirm the person at the number above explicitly agreed to this test. I understand probes will be sent to them and timing estimates will be recorded.'}
                            </span>
                        </label>
                        <p className="mt-2 text-xs text-zinc-500">
                            Confirmation is asked again for every number. Changing the number or the basis clears the tick.
                        </p>
                    </fieldset>

                    <p id="add-help" role="status" className="mt-3 text-sm text-zinc-300">
                        {canAdd
                            ? 'Ready. Starting sends probes from your linked account until you press Stop on the contact card.'
                            : `To start: ${addBlockers.join('; ')}.`}
                    </p>
                </form>

                <div className="mt-6 border-t border-zinc-800 pt-4">
                    <fieldset>
                        <legend className="text-sm font-medium text-zinc-300">Probe method</legend>
                        <div className="mt-2 flex overflow-hidden rounded-lg border border-zinc-700 sm:inline-flex">
                            <button
                                type="button"
                                onClick={() => handleProbeMethodChange('delete')}
                                aria-pressed={probeMethod === 'delete'}
                                className={toggleButtonClass(probeMethod === 'delete', 'bg-violet-700 text-white')}
                            >
                                <Trash2 aria-hidden="true" size={14} />
                                Delete probe
                            </button>
                            <button
                                type="button"
                                onClick={() => handleProbeMethodChange('reaction')}
                                aria-pressed={probeMethod === 'reaction'}
                                className={toggleButtonClass(probeMethod === 'reaction', 'bg-amber-600 text-white')}
                            >
                                <Zap aria-hidden="true" size={14} />
                                Reaction probe
                            </button>
                        </div>
                        <p role="status" className="mt-2 max-w-3xl text-sm leading-6 text-zinc-400">
                            {probeMethod === 'delete'
                                ? 'Delete probe: the server sends a message from your linked account and deletes it, then measures the delivery timing. The other person may still see signs of a deleted message.'
                                : 'Reaction probe: the server sends a reaction from your linked account and measures the delivery timing. The reaction may be visible, and the platform may rate-limit repeated reactions.'}
                            {' '}Switching applies to running tests. Use either method only on a consented number.
                        </p>
                    </fieldset>

                    <div className="mt-5 flex flex-wrap items-start justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4">
                        <div className="max-w-2xl">
                            <h3 className="text-sm font-medium text-zinc-100">Samsung slow probe (30s)</h3>
                            <p role="status" className="mt-1 text-sm leading-6 text-zinc-400">
                                {slowProbe
                                    ? slowProbeConfirmed
                                        ? `On, as confirmed by the server. WhatsApp probes run every ${Math.round((slowProbeIntervalMs ?? SLOW_PROBE_INTERVAL_MS) / 1000)} seconds for all running WhatsApp tests. Estimates update more slowly, and calibration takes longer.`
                                        : 'On in this tab. Waiting for the server to confirm the 30 second interval.'
                                    : 'Off. WhatsApp probes run at the standard interval. Turn this on for a Samsung phone that batches receipts, dozes aggressively, or drains fast during a test. It applies to all running WhatsApp tests.'}
                            </p>
                        </div>
                        <button
                            type="button"
                            role="switch"
                            aria-checked={slowProbe}
                            aria-label="Samsung slow probe, probe every 30 seconds"
                            onClick={() => handleSlowProbeChange(!slowProbe)}
                            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${slowProbe ? 'bg-emerald-600' : 'bg-zinc-700 hover:bg-zinc-600'}`}
                        >
                            <span
                                aria-hidden="true"
                                className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${slowProbe ? 'left-6' : 'left-1'}`}
                            />
                        </button>
                    </div>
                </div>

                {error && (
                    <div role="alert" className="mt-4 flex items-start justify-between gap-4 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-200">
                        <p>{error}</p>
                        <button
                            type="button"
                            onClick={() => setError(null)}
                            aria-label="Dismiss error"
                            className="rounded p-1 text-rose-200 hover:bg-rose-500/20"
                        >
                            <X aria-hidden="true" size={16} />
                        </button>
                    </div>
                )}
            </section>

            {showConnections && <Login connectionState={connectionState} isConnected={isConnected} />}

            {contacts.size === 0 ? (
                <div className="rounded-2xl border-2 border-dashed border-zinc-800 bg-zinc-900/50 p-12 text-center">
                    <p className="text-lg text-zinc-200">No test is running</p>
                    <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-zinc-400">
                        Add your own number, or a number with explicit agreement, above to start a test.
                        Results will show the Foreground, Screen on, or Standby estimate with confidence,
                        the devices seen, and a ground-truth check you can label yourself.
                    </p>
                </div>
            ) : (
                <div className="space-y-6">
                    {Array.from(contacts.values()).map(contact => (
                        <ContactCard
                            key={contact.jid}
                            jid={contact.jid}
                            displayNumber={contact.contactName}
                            data={contact.data}
                            devices={contact.devices}
                            deviceCount={contact.deviceCount}
                            presence={contact.presence}
                            profilePic={contact.profilePic}
                            onRemove={() => handleRemove(contact.jid)}
                            privacyMode={privacyMode}
                            platform={contact.platform}
                            contactEstimate={contact.contactEstimate}
                            separability={contact.separability}
                            slowProbe={contact.platform === 'whatsapp' ? slowProbe : contact.slowProbe}
                            slowProbeConfirmed={slowProbeConfirmed || contact.slowProbeConfirmed}
                            probeIntervalMs={contact.probeIntervalMs ?? slowProbeIntervalMs}
                            ownConnection={contact.ownConnection}
                            lastUpdateAt={contact.lastUpdateAt}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}
