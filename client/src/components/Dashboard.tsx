import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Plus, Trash2, Zap, MessageCircle, Settings, X } from 'lucide-react';
import { socket, Platform, ConnectionState } from '../App';
import { ContactCard } from './ContactCard';
import { Login } from './Login';
import { AlertSettings, loadAlertSettings, saveAlertSettings, requestNotificationPermission, notifyStateChange } from '../alerts';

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

interface DeviceInfo {
    jid: string;
    state: string;
    rtt: number;
    avg: number;
    confidence?: number;
    samples?: number;
    median?: number;
}

interface ContactInfo {
    jid: string;
    displayNumber: string;
    contactName: string;
    data: TrackerData[];
    devices: DeviceInfo[];
    deviceCount: number;
    presence: string | null;
    profilePic: string | null;
    platform: Platform;
}

const MAX_DATA_POINTS = 20000;
const ADD_TIMEOUT_MS = 15000;

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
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

        function onTrackerUpdate(update: any) {
            const { jid, ...data } = update || {};
            if (!jid) return;

            setContacts(prev => {
                const contact = prev.get(jid);
                if (!contact) return prev;
                const next = new Map(prev);
                const updatedContact = { ...contact };

                if (data.presence !== undefined) {
                    updatedContact.presence = data.presence;
                }
                if (isFiniteNumber(data.deviceCount)) {
                    updatedContact.deviceCount = data.deviceCount;
                }
                if (Array.isArray(data.devices)) {
                    updatedContact.devices = data.devices;
                }

                const summaryState = Array.isArray(data.devices) && data.devices.length
                    ? (data.devices.find((d: DeviceInfo) => d.state.includes('Online'))?.state || data.devices[0].state)
                    : null;
                if (summaryState && !summaryState.includes('Calibrating')) {
                    const previousState = previousStates.current.get(jid);
                    const nowMs = Date.now();
                    if (previousState && previousState !== summaryState && nowMs - (lastAlertAt.current.get(jid) || 0) > 30000) {
                        lastAlertAt.current.set(jid, nowMs);
                        notifyStateChange(contact.contactName, previousState, summaryState, alertSettingsRef.current);
                    }
                    previousStates.current.set(jid, summaryState);
                }
                const firstDevice = Array.isArray(data.devices) ? data.devices[0] : undefined;
                if (firstDevice && isFiniteNumber(data.median) && isFiniteNumber(firstDevice.rtt) && isFiniteNumber(firstDevice.avg)) {
                    const newDataPoint: TrackerData = {
                        rtt: firstDevice.rtt,
                        avg: firstDevice.avg,
                        median: data.median,
                        threshold: isFiniteNumber(data.threshold) ? data.threshold : 0,
                        state: data.devices.find((d: DeviceInfo) => d.state.includes('Online'))?.state || firstDevice.state,
                        timestamp: Date.now()
                    };
                    updatedContact.data = [...updatedContact.data, newDataPoint].slice(-MAX_DATA_POINTS);
                }

                next.set(jid, updatedContact);
                return next;
            });
        }

        function onProfilePic(data: { jid: string; url: string | null }) {
            setContacts(prev => {
                const contact = prev.get(data.jid);
                if (!contact) return prev;
                const next = new Map(prev);
                next.set(data.jid, { ...contact, profilePic: data.url });
                return next;
            });
        }

        function onContactName(data: { jid: string; name: string }) {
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
            setError(null);
            setContacts(prev => {
                const next = new Map(prev);
                next.set(data.jid, {
                    jid: data.jid,
                    displayNumber: data.number,
                    contactName: data.number,
                    data: [],
                    devices: [],
                    deviceCount: 0,
                    presence: null,
                    profilePic: null,
                    platform: data.platform || 'whatsapp'
                });
                return next;
            });
            setInputNumber('');
            setConsent(false);
        }

        function onContactRemoved(jid: string) {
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
            setProbeMethod(method);
        }

        function onTrackedContacts(tracked: { id: string; platform: Platform }[]) {
            setContacts(prev => {
                const next = new Map(prev);
                tracked.forEach(({ id, platform }) => {
                    if (!next.has(id)) {
                        const displayNumber = platform === 'signal' ? id.replace('signal:', '') : id.split('@')[0];
                        next.set(id, {
                            jid: id,
                            displayNumber,
                            contactName: displayNumber,
                            data: [],
                            devices: [],
                            deviceCount: 0,
                            presence: null,
                            profilePic: null,
                            platform
                        });
                    }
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

    const toggleButtonClass = (active: boolean, activeClass: string) =>
        `px-3 py-1.5 text-sm font-medium transition-colors flex items-center gap-1 ${active ? activeClass : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`;

    return (
        <div className="space-y-6">
            <section aria-labelledby="add-contact-heading" className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex flex-wrap items-center gap-4">
                        <h2 id="add-contact-heading" className="text-xl font-semibold text-gray-900">Add a consented test contact</h2>
                        <button
                            type="button"
                            onClick={() => setShowConnections(!showConnections)}
                            aria-expanded={showConnections}
                            className={`flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                                showConnections ? 'bg-gray-700 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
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
                            privacyMode ? 'bg-green-700 text-white hover:bg-green-800' : 'bg-gray-200 text-gray-800 hover:bg-gray-300'
                        }`}
                    >
                        {privacyMode ? <EyeOff aria-hidden="true" size={20} /> : <Eye aria-hidden="true" size={20} />}
                        <span>Privacy mode {privacyMode ? 'on' : 'off'}</span>
                    </button>
                </div>

                <p className="mb-4 text-sm text-gray-700">
                    Privacy mode only hides names, numbers, and profile pictures on this screen, for
                    example while screen sharing. It does not change what the test sends.
                </p>

                <div className="mb-4 flex flex-wrap items-center gap-4 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm text-gray-800">
                    <span className="font-medium">State change alerts</span>
                    <label className="flex items-center gap-2">
                        <input type="checkbox" checked={alertSettings.enabled} onChange={async (event) => { const next = { ...alertSettings, enabled: event.target.checked }; setAlertSettings(next); saveAlertSettings(next); if (next.enabled) await requestNotificationPermission(); }} />
                        Browser notification
                    </label>
                    <label className="flex items-center gap-2">
                        <input type="checkbox" checked={alertSettings.sound} disabled={!alertSettings.enabled} onChange={(event) => { const next = { ...alertSettings, sound: event.target.checked }; setAlertSettings(next); saveAlertSettings(next); }} />
                        Sound
                    </label>
                    <span className="text-xs text-gray-600">Alerts stay on this device, max one per contact per 30 seconds.</span>
                </div>
                <form onSubmit={handleAdd} noValidate>
                    <div className="flex flex-wrap items-end gap-4">
                        <fieldset>
                            <legend className="mb-1 text-sm font-medium text-gray-700">Platform</legend>
                            <div className="flex overflow-hidden rounded-lg border border-gray-300">
                                <button
                                    type="button"
                                    onClick={() => setSelectedPlatform('whatsapp')}
                                    disabled={!connectionState.whatsapp}
                                    aria-pressed={selectedPlatform === 'whatsapp'}
                                    className={`flex items-center gap-2 px-4 py-2 text-sm font-medium transition-colors ${
                                        selectedPlatform === 'whatsapp'
                                            ? 'bg-green-700 text-white'
                                            : connectionState.whatsapp
                                                ? 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                                                : 'cursor-not-allowed bg-gray-100 text-gray-500'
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
                                    className={`flex items-center gap-2 px-4 py-2 text-sm font-medium transition-colors ${
                                        selectedPlatform === 'signal'
                                            ? 'bg-blue-700 text-white'
                                            : connectionState.signal
                                                ? 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                                                : 'cursor-not-allowed bg-gray-100 text-gray-500'
                                    }`}
                                >
                                    <MessageCircle aria-hidden="true" size={16} />
                                    Signal{connectionState.signal ? '' : ' (not linked)'}
                                </button>
                            </div>
                        </fieldset>

                        <div className="min-w-64 flex-1">
                            <label htmlFor="test-number" className="mb-1 block text-sm font-medium text-gray-700">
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
                                className="w-full rounded-lg border border-gray-300 px-4 py-2"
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
                            className="flex items-center gap-2 rounded-lg bg-blue-700 px-6 py-2 font-medium text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-gray-400"
                        >
                            <Plus aria-hidden="true" size={20} />
                            {isAdding ? 'Starting test...' : 'Start test'}
                        </button>
                    </div>

                    <fieldset className="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-4">
                        <legend className="px-1 text-sm font-semibold text-gray-900">Consent for this exact number</legend>
                        <div className="space-y-2">
                            <label className="flex items-start gap-2 text-sm text-gray-800">
                                <input
                                    type="radio"
                                    name="consent-basis"
                                    value="own"
                                    checked={consentBasis === 'own'}
                                    onChange={() => {
                                        setConsentBasis('own');
                                        setConsent(false);
                                    }}
                                    className="mt-0.5"
                                />
                                <span><strong>My own number.</strong> I control this number and the linked account sending the probes.</span>
                            </label>
                            <label className="flex items-start gap-2 text-sm text-gray-800">
                                <input
                                    type="radio"
                                    name="consent-basis"
                                    value="explicit"
                                    checked={consentBasis === 'explicit'}
                                    onChange={() => {
                                        setConsentBasis('explicit');
                                        setConsent(false);
                                    }}
                                    className="mt-0.5"
                                />
                                <span><strong>Explicit agreement.</strong> This person agreed to this activity-timing test, knowing probes will be sent from my linked account.</span>
                            </label>
                        </div>
                        <label className="mt-3 flex items-start gap-2 text-sm font-medium text-gray-900">
                            <input
                                type="checkbox"
                                checked={consent}
                                onChange={(event) => setConsent(event.target.checked)}
                                className="mt-0.5"
                            />
                            <span>
                                {consentBasis === 'own'
                                    ? 'I confirm the number above is my own. I understand probes will be sent to it and timing estimates will be recorded.'
                                    : 'I confirm the person at the number above explicitly agreed to this test. I understand probes will be sent to them and timing estimates will be recorded.'}
                            </span>
                        </label>
                        <p className="mt-2 text-xs text-gray-600">
                            Confirmation is asked again for every number. Changing the number or the basis clears the tick.
                        </p>
                    </fieldset>

                    <p id="add-help" role="status" className="mt-3 text-sm text-gray-700">
                        {canAdd
                            ? 'Ready. Starting sends probes from your linked account until you press Stop on the contact card.'
                            : `To start: ${addBlockers.join('; ')}.`}
                    </p>
                </form>

                <div className="mt-6 border-t border-gray-200 pt-4">
                    <fieldset>
                        <legend className="text-sm font-medium text-gray-700">Probe method</legend>
                        <div className="mt-2 flex overflow-hidden rounded-lg border border-gray-300 sm:inline-flex">
                            <button
                                type="button"
                                onClick={() => handleProbeMethodChange('delete')}
                                aria-pressed={probeMethod === 'delete'}
                                className={toggleButtonClass(probeMethod === 'delete', 'bg-purple-700 text-white')}
                            >
                                <Trash2 aria-hidden="true" size={14} />
                                Delete probe
                            </button>
                            <button
                                type="button"
                                onClick={() => handleProbeMethodChange('reaction')}
                                aria-pressed={probeMethod === 'reaction'}
                                className={toggleButtonClass(probeMethod === 'reaction', 'bg-yellow-600 text-white')}
                            >
                                <Zap aria-hidden="true" size={14} />
                                Reaction probe
                            </button>
                        </div>
                        <p role="status" className="mt-2 max-w-3xl text-sm text-gray-700">
                            {probeMethod === 'delete'
                                ? 'Delete probe: the server sends a message from your linked account and deletes it, then measures the delivery timing. The other person may still see signs of a deleted message.'
                                : 'Reaction probe: the server sends a reaction from your linked account and measures the delivery timing. The reaction may be visible, and the platform may rate-limit repeated reactions.'}
                            {' '}Switching applies to running tests. Use either method only on a consented number.
                        </p>
                    </fieldset>
                </div>

                {error && (
                    <div role="alert" className="mt-4 flex items-start justify-between gap-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900">
                        <p>{error}</p>
                        <button
                            type="button"
                            onClick={() => setError(null)}
                            aria-label="Dismiss error"
                            className="rounded p-1 text-red-900 hover:bg-red-100"
                        >
                            <X aria-hidden="true" size={16} />
                        </button>
                    </div>
                )}
            </section>

            {showConnections && <Login connectionState={connectionState} isConnected={isConnected} />}

            {contacts.size === 0 ? (
                <div className="rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 p-12 text-center">
                    <p className="text-lg text-gray-700">No test is running</p>
                    <p className="mt-2 text-sm text-gray-600">
                        Add your own number, or a number with explicit agreement, above to start a test.
                        Results will show the estimated state, confidence, and how many timing samples
                        the estimate is based on.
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
                        />
                    ))}
                </div>
            )}
        </div>
    );
}
