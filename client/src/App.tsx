import React, { useCallback, useEffect, useState } from 'react';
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

export interface ConnectionState {
    whatsapp: boolean;
    signal: boolean;
    signalNumber: string | null;
    signalApiAvailable: boolean;
    signalQrImage: string | null;
    whatsappQr: string | null;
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
        <span className="flex items-center gap-2 text-sm text-gray-700">
            <span aria-hidden="true" className={`w-3 h-3 rounded-full ${ok ? 'bg-green-600' : 'bg-red-500'}`} />
            <span>{label}: {ok ? okText : badText}</span>
        </span>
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

        socket.on('connect', onConnect);
        socket.on('disconnect', onDisconnect);
        socket.on('connect_error', onConnectError);
        socket.on('qr', onWhatsAppQr);
        socket.on('connection-open', onWhatsAppConnectionOpen);
        socket.on('signal-connection-open', onSignalConnectionOpen);
        socket.on('signal-disconnected', onSignalDisconnected);
        socket.on('signal-api-status', onSignalApiStatus);
        socket.on('signal-qr-image', onSignalQrImage);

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
        <div className="min-h-screen bg-gray-100 p-4 sm:p-8">
            <div className="max-w-6xl mx-auto">
                <header className="mb-6">
                    <h1 className="text-3xl font-bold text-gray-900">Device Activity Research</h1>
                    <p className="mt-2 max-w-3xl text-gray-700">
                        For your own number, or a person who explicitly agreed to the test. The tool sends
                        probe messages or reactions from your linked account and estimates device activity
                        from reply timing. An estimate is not proof that someone is using their phone.
                    </p>
                    <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2" aria-label="Connection status">
                        <StatusItem label="Server" ok={isConnected} okText="connected" badText="not connected" />
                        <StatusItem label="WhatsApp" ok={connectionState.whatsapp} okText="linked" badText="not linked" />
                        <StatusItem label="Signal" ok={connectionState.signal} okText="linked" badText="not linked" />
                    </div>
                </header>

                {connectionError && (
                    <div role="alert" className="mb-6 rounded-xl border border-red-300 bg-red-50 p-4 text-red-900">
                        <p className="font-medium">Connection problem</p>
                        <p className="mt-1 text-sm">{connectionError}</p>
                        <button
                            type="button"
                            onClick={reconnect}
                            className="mt-3 rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white hover:bg-red-800"
                        >
                            Reconnect
                        </button>
                    </div>
                )}

                <section aria-labelledby="server-token-heading" className="mb-6 rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
                    <h2 id="server-token-heading" className="text-base font-semibold text-gray-900">Server token</h2>
                    <p className="mt-1 text-sm text-gray-600">
                        Only needed if the server was started with a token. It is kept in this browser tab
                        only, never shown back, and cleared when the tab closes.
                        {' '}{hasSavedToken ? 'A token is currently saved for this tab.' : 'No token is currently saved.'}
                    </p>
                    <form onSubmit={applyToken} className="mt-3 flex flex-wrap items-end gap-3">
                        <div className="min-w-64 flex-1">
                            <label htmlFor="server-token" className="mb-1 block text-sm font-medium text-gray-700">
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
                                className="w-full rounded-lg border border-gray-300 px-3 py-2"
                            />
                        </div>
                        <button type="submit" className="rounded-lg bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800">
                            Apply and reconnect
                        </button>
                        {hasSavedToken && (
                            <button
                                type="button"
                                onClick={clearToken}
                                className="rounded-lg border border-gray-300 bg-white px-4 py-2 font-medium text-gray-700 hover:bg-gray-100"
                            >
                                Clear saved token
                            </button>
                        )}
                    </form>
                    {tokenNotice && <p role="status" className="mt-2 text-sm text-gray-700">{tokenNotice}</p>}
                </section>

                <main>
                    {!isAnyPlatformReady ? (
                        <Login connectionState={connectionState} isConnected={isConnected} />
                    ) : (
                        <Dashboard connectionState={connectionState} isConnected={isConnected} />
                    )}
                </main>
            </div>
        </div>
    );
}

export default App;
