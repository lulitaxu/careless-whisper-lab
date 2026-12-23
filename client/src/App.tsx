import React, { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { io, Socket } from 'socket.io-client';
import { Login } from './components/Login';
import { Dashboard } from './components/Dashboard';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:3001';
const TOKEN_KEY = 'trackerToken';

function readStoredToken(): string {
    try {
        const url = new URL(window.location.href);
        const urlToken = url.searchParams.get('token');
        if (urlToken) {
            sessionStorage.setItem(TOKEN_KEY, urlToken);
            url.searchParams.delete('token');
            window.history.replaceState({}, '', url.toString());
            return urlToken;
        }
        const sessionToken = sessionStorage.getItem(TOKEN_KEY);
        if (sessionToken) {
            localStorage.removeItem(TOKEN_KEY);
            return sessionToken;
        }
        const legacyToken = localStorage.getItem(TOKEN_KEY) || '';
        if (legacyToken) {
            sessionStorage.setItem(TOKEN_KEY, legacyToken);
            localStorage.removeItem(TOKEN_KEY);
        }
        return legacyToken;
    } catch {
        return '';
    }
}

export const socket: Socket = io(API_URL, {
    autoConnect: false,
    auth: (callback: (data: { token: string }) => void) => {
        let token = '';
        try {
            token = sessionStorage.getItem(TOKEN_KEY) || '';
        } catch {
            token = '';
        }
        callback({ token });
    }
});

export type Platform = 'whatsapp' | 'signal';

export interface WhatsAppHealth {
    state?: string;
    connected?: boolean;
    lastOpenAt?: number | null;
    lastCloseAt?: number | null;
    lastProbeAt?: number | null;
    lastAckAt?: number | null;
    lastProbeErrorAt?: number | null;
    slowProbeMode?: boolean;
    probeIntervalMs?: number;
}

export interface ConnectionState {
    whatsapp: boolean;
    signal: boolean;
    signalNumber: string | null;
    signalApiAvailable: boolean;
    signalQrImage: string | null;
    whatsappQr: string | null;
    whatsappHealth?: WhatsAppHealth | null;
}

const emptyConnectionState: ConnectionState = {
    whatsapp: false,
    signal: false,
    signalNumber: null,
    signalApiAvailable: false,
    signalQrImage: null,
    whatsappQr: null
};

function StatusItem({ label, ok, okText, badText }: { label: string; ok: boolean; okText: string; badText: string }) {
    return (
        <span className="flex items-center gap-2 text-sm text-zinc-300">
            <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full ${ok ? 'bg-emerald-400' : 'bg-rose-500'}`} />
            <span>{label}: {ok ? okText : badText}</span>
        </span>
    );
}

interface HealthCheck {
    status: 'unknown' | 'ok' | 'failed';
    latencyMs?: number;
    checkedAt?: number;
}

function useOwnConnectionHealth(isConnected: boolean): { browserOnline: boolean; health: HealthCheck } {
    const [browserOnline, setBrowserOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
    const [health, setHealth] = useState<HealthCheck>({ status: 'unknown' });

    useEffect(() => {
        const goOnline = () => setBrowserOnline(true);
        const goOffline = () => setBrowserOnline(false);
        window.addEventListener('online', goOnline);
        window.addEventListener('offline', goOffline);
        return () => {
            window.removeEventListener('online', goOnline);
            window.removeEventListener('offline', goOffline);
        };
    }, []);

    useEffect(() => {
        if (!isConnected || typeof fetch !== 'function') return undefined;
        let cancelled = false;
        const check = async () => {
            const startedAt = Date.now();
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = controller ? window.setTimeout(() => controller.abort(), 4000) : null;
            try {
                const response = await fetch(`${API_URL}/health`, controller ? { signal: controller.signal } : undefined);
                if (cancelled) return;
                setHealth({
                    status: response.ok ? 'ok' : 'failed',
                    latencyMs: Date.now() - startedAt,
                    checkedAt: Date.now()
                });
            } catch {
                if (!cancelled) setHealth({ status: 'failed', checkedAt: Date.now() });
            } finally {
                if (timer) window.clearTimeout(timer);
            }
        };
        void check();
        const interval = window.setInterval(() => void check(), 15000);
        return () => {
            cancelled = true;
            window.clearInterval(interval);
        };
    }, [isConnected]);

    return { browserOnline, health };
}

function OwnConnectionHealth({
    isConnected,
    connectionState,
    onReconnect
}: {
    isConnected: boolean;
    connectionState: ConnectionState;
    onReconnect: () => void;
}) {
    const { browserOnline, health } = useOwnConnectionHealth(isConnected);
    const platformLinked = connectionState.whatsapp || connectionState.signal;
    const slowApi = health.latencyMs !== undefined && health.latencyMs > 1500;
    const whatsappHealth = connectionState.whatsappHealth;
    const whatsappSocketDown = whatsappHealth !== null && whatsappHealth !== undefined &&
        (whatsappHealth.connected === false || whatsappHealth.state === 'closed' || whatsappHealth.state === 'connecting');
    const verdict = !browserOnline || !isConnected
        ? 'Down'
        : !platformLinked || health.status === 'failed' || slowApi || whatsappSocketDown
            ? 'Degraded'
            : 'Healthy';
    const verdictClass = verdict === 'Healthy'
        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
        : verdict === 'Degraded'
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
            : 'border-rose-500/40 bg-rose-500/10 text-rose-300';
    const dotClass = verdict === 'Healthy' ? 'bg-emerald-400' : verdict === 'Degraded' ? 'bg-amber-400' : 'bg-rose-500';
    const detail = [
        browserOnline ? 'browser online' : 'browser offline',
        isConnected ? 'server socket connected' : 'server socket disconnected',
        connectionState.whatsapp ? 'WhatsApp linked' : connectionState.signal ? 'Signal linked' : 'no account linked yet',
        whatsappHealth?.state ? `WhatsApp socket ${whatsappHealth.state}` : null,
        whatsappHealth?.lastAckAt ? `last receipt ${new Date(whatsappHealth.lastAckAt).toLocaleTimeString()}` : null,
        whatsappHealth?.slowProbeMode ? 'slow probe 30s on' : null,
        health.status === 'ok' && health.latencyMs !== undefined
            ? `API check ${health.latencyMs} ms`
            : health.status === 'failed'
                ? 'API health check failing'
                : 'API check pending',
        health.checkedAt ? `checked ${new Date(health.checkedAt).toLocaleTimeString()}` : null
    ].filter(Boolean).join(' · ');

    return (
        <div
            role="status"
            aria-label={`Your connection health: ${verdict}. ${detail}`}
            className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3"
        >
            <span className="flex items-center gap-2 text-sm font-medium text-zinc-100">
                <Activity aria-hidden="true" size={16} className="text-zinc-400" />
                Your connection
            </span>
            <span className={`flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-semibold ${verdictClass}`}>
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dotClass}`} />
                {verdict}
            </span>
            <span className="text-xs tabular-nums text-zinc-400">{detail}</span>
            <span className="flex flex-wrap items-center gap-x-4 gap-y-1" aria-label="Connection status">
                <StatusItem label="Server" ok={isConnected} okText="connected" badText="not connected" />
                <StatusItem label="WhatsApp" ok={connectionState.whatsapp} okText="linked" badText="not linked" />
                <StatusItem label="Signal" ok={connectionState.signal} okText="linked" badText="not linked" />
            </span>
            {verdict === 'Down' && (
                <button
                    type="button"
                    onClick={onReconnect}
                    className="flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-900 transition-colors hover:bg-white"
                >
                    <RefreshCw aria-hidden="true" size={13} />
                    Reconnect
                </button>
            )}
        </div>
    );
}

function App() {
    const [isConnected, setIsConnected] = useState(socket.connected);
    const [connectionState, setConnectionState] = useState<ConnectionState>(emptyConnectionState);
    const [connectionError, setConnectionError] = useState<string | null>(null);
    const [tokenInput, setTokenInput] = useState('');
    const [hasSavedToken, setHasSavedToken] = useState(() => readStoredToken().length > 0);
    const [tokenNotice, setTokenNotice] = useState<string | null>(null);

    const isAnyPlatformReady = connectionState.whatsapp || connectionState.signal;

    const reconnect = useCallback(() => {
        socket.disconnect();
        socket.connect();
    }, []);

    useEffect(() => {
        function onConnect() {
            setIsConnected(true);
            setConnectionError(null);
        }

        function onDisconnect(reason: string) {
            setIsConnected(false);
            setConnectionState(emptyConnectionState);
            if (reason !== 'io client disconnect') {
                setConnectionError('Lost the connection to the server. Tests are paused until it reconnects. Check that the server is still running.');
            }
        }

        function onConnectError(error: Error) {
            setIsConnected(false);
            if (/unauthor/i.test(error.message)) {
                setConnectionError('The server rejected the token. Enter the correct server token below, then apply it to reconnect. No QR code or test can start until the token is accepted.');
            } else {
                setConnectionError('Could not reach the server. Check that it is running and that this page is using the right server address, then try reconnecting.');
            }
        }

        function onWhatsAppConnectionOpen() {
            setConnectionState(prev => ({ ...prev, whatsapp: true, whatsappQr: null }));
        }

        function onWhatsAppQr(qr: string) {
            setConnectionState(prev => ({ ...prev, whatsappQr: qr }));
        }

        function onSignalConnectionOpen(data: { number: string }) {
            setConnectionState(prev => ({ ...prev, signal: true, signalNumber: data.number, signalQrImage: null }));
        }

        function onSignalDisconnected() {
            setConnectionState(prev => ({ ...prev, signal: false, signalNumber: null }));
        }

        function onSignalApiStatus(data: { available: boolean }) {
            setConnectionState(prev => ({ ...prev, signalApiAvailable: data.available }));
        }

        function onSignalQrImage(url: string) {
            setConnectionState(prev => ({ ...prev, signalQrImage: url }));
        }

        function onWhatsAppHealth(data: unknown) {
            if (!data || typeof data !== 'object' || Array.isArray(data)) return;
            const record = data as Record<string, unknown>;
            const timeOrNull = (value: unknown): number | null =>
                typeof value === 'number' && Number.isFinite(value) ? value : null;
            setConnectionState(prev => ({
                ...prev,
                whatsappHealth: {
                    state: typeof record.state === 'string' ? record.state : undefined,
                    connected: typeof record.connected === 'boolean' ? record.connected : undefined,
                    lastOpenAt: timeOrNull(record.lastOpenAt),
                    lastCloseAt: timeOrNull(record.lastCloseAt),
                    lastProbeAt: timeOrNull(record.lastProbeAt),
                    lastAckAt: timeOrNull(record.lastAckAt),
                    lastProbeErrorAt: timeOrNull(record.lastProbeErrorAt),
                    slowProbeMode: typeof record.slowProbeMode === 'boolean' ? record.slowProbeMode : undefined,
                    probeIntervalMs: typeof record.probeIntervalMs === 'number' && Number.isFinite(record.probeIntervalMs)
                        ? record.probeIntervalMs
                        : undefined
                }
            }));
        }

        socket.on('connect', onConnect);
        socket.on('disconnect', onDisconnect);
        socket.on('connect_error', onConnectError);
        socket.on('qr', onWhatsAppQr);
        socket.on('connection-open', onWhatsAppConnectionOpen);
        socket.on('signal-connection-open', onSignalConnectionOpen);
        socket.on('signal-disconnected', onSignalDisconnected);
        socket.on('signal-api-status', onSignalApiStatus);
        socket.on('signal-qr-image', onSignalQrImage);
        socket.on('whatsapp-health', onWhatsAppHealth);

        if (!socket.connected) {
            socket.connect();
        }

        return () => {
            socket.off('connect', onConnect);
            socket.off('disconnect', onDisconnect);
            socket.off('connect_error', onConnectError);
            socket.off('qr', onWhatsAppQr);
            socket.off('connection-open', onWhatsAppConnectionOpen);
            socket.off('signal-connection-open', onSignalConnectionOpen);
            socket.off('signal-disconnected', onSignalDisconnected);
            socket.off('signal-api-status', onSignalApiStatus);
            socket.off('signal-qr-image', onSignalQrImage);
            socket.off('whatsapp-health', onWhatsAppHealth);
        };
    }, []);

    const applyToken = (event: React.FormEvent) => {
        event.preventDefault();
        const token = tokenInput.trim();
        try {
            if (token) {
                sessionStorage.setItem(TOKEN_KEY, token);
            } else {
                sessionStorage.removeItem(TOKEN_KEY);
            }
            localStorage.removeItem(TOKEN_KEY);
        } catch {
            setTokenNotice('This browser blocked tab storage, so the token cannot be saved for reconnects.');
            return;
        }
        setHasSavedToken(token.length > 0);
        setTokenInput('');
        setTokenNotice(token
            ? 'Token saved for this browser tab only. Reconnecting now. It is cleared when the tab closes.'
            : 'Token cleared. Reconnecting without a token.');
        setConnectionError(null);
        reconnect();
    };

    const clearToken = () => {
        try {
            sessionStorage.removeItem(TOKEN_KEY);
            localStorage.removeItem(TOKEN_KEY);
        } catch {
            setTokenNotice('This browser blocked tab storage, so the saved token could not be cleared here.');
            return;
        }
        setHasSavedToken(false);
        setTokenInput('');
        setTokenNotice('Token cleared from this browser tab. Reconnecting without a token.');
        setConnectionError(null);
        reconnect();
    };

    return (
        <div className="min-h-screen bg-zinc-950 px-4 py-6 text-zinc-100 sm:px-8 sm:py-10">
            <div className="mx-auto max-w-6xl">
                <header className="mb-6">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-zinc-500">
                        Consented timing research
                    </p>
                    <h1 className="mt-1 text-3xl font-bold tracking-tight text-zinc-50">Device Activity Research</h1>
                    <p className="mt-2 max-w-3xl leading-6 text-zinc-400">
                        For your own number, or a person who explicitly agreed to the test. The tool sends
                        probe messages or reactions from your linked account and estimates device activity
                        from reply timing. An estimate is not proof that someone is using their phone.
                    </p>
                    <div className="mt-4">
                        <OwnConnectionHealth
                            isConnected={isConnected}
                            connectionState={connectionState}
                            onReconnect={reconnect}
                        />
                    </div>
                </header>

                {connectionError && (
                    <div role="alert" className="mb-6 rounded-2xl border border-rose-500/40 bg-rose-500/10 p-4 text-rose-200">
                        <p className="font-medium">Connection problem</p>
                        <p className="mt-1 text-sm leading-6">{connectionError}</p>
                        <button
                            type="button"
                            onClick={reconnect}
                            className="mt-3 rounded-lg bg-rose-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-600"
                        >
                            Reconnect
                        </button>
                    </div>
                )}

                <section aria-labelledby="server-token-heading" className="mb-6 rounded-2xl border border-zinc-800 bg-zinc-900/80 p-5 shadow-xl shadow-black/30">
                    <h2 id="server-token-heading" className="text-base font-semibold text-zinc-50">Server token</h2>
                    <p className="mt-1 text-sm leading-6 text-zinc-400">
                        Only needed if the server was started with a token. It is kept in this browser tab
                        only, never shown back, and cleared when the tab closes.
                        {' '}{hasSavedToken ? 'A token is currently saved for this tab.' : 'No token is currently saved.'}
                    </p>
                    <form onSubmit={applyToken} className="mt-3 flex flex-wrap items-end gap-3">
                        <div className="min-w-64 flex-1">
                            <label htmlFor="server-token" className="mb-1 block text-sm font-medium text-zinc-300">
                                Token
                            </label>
                            <input
                                id="server-token"
                                type="password"
                                value={tokenInput}
                                onChange={(event) => setTokenInput(event.target.value)}
                                placeholder={hasSavedToken ? 'Enter a replacement token' : 'Enter token if the server requires one'}
                                autoComplete="off"
                                autoCapitalize="off"
                                autoCorrect="off"
                                spellCheck={false}
                                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-zinc-100 placeholder:text-zinc-500"
                            />
                        </div>
                        <button type="submit" className="rounded-lg bg-zinc-100 px-4 py-2.5 font-medium text-zinc-900 transition-colors hover:bg-white">
                            Apply and reconnect
                        </button>
                        {hasSavedToken && (
                            <button
                                type="button"
                                onClick={clearToken}
                                className="rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2.5 font-medium text-zinc-200 transition-colors hover:bg-zinc-700"
                            >
                                Clear saved token
                            </button>
                        )}
                    </form>
                    {tokenNotice && <p role="status" className="mt-2 text-sm text-zinc-300">{tokenNotice}</p>}
                </section>

                <main>
                    {!isAnyPlatformReady ? (
                        <Login connectionState={connectionState} isConnected={isConnected} />
                    ) : (
                        <Dashboard connectionState={connectionState} isConnected={isConnected} />
                    )}
                </main>

                <footer className="mt-8 border-t border-zinc-800 pt-4 text-xs leading-5 text-zinc-500">
                    Estimates describe device timing behaviour, not a person. Confidence is a signal-quality
                    score, not measured accuracy. Use the ground-truth check on each card to measure accuracy
                    on a consented phone before quoting any number.
                </footer>
            </div>
        </div>
    );
}

export default App;
