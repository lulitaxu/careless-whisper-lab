import React from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ConnectionState } from '../App';
import { CheckCircle, ShieldCheck } from 'lucide-react';

interface LoginProps {
    connectionState: ConnectionState;
    isConnected: boolean;
}

function WaitingBox({ isConnected, label }: { isConnected: boolean; label: string }) {
    return (
        <div
            role="status"
            className="flex h-64 w-64 items-center justify-center rounded-xl border border-dashed border-zinc-700 bg-zinc-950/70 px-4 text-center text-sm leading-6 text-zinc-400"
        >
            {isConnected
                ? `Waiting for the ${label} QR code from the server. This can take a few seconds.`
                : 'Waiting for the server connection. Fix the connection problem above before a QR code can appear.'}
        </div>
    );
}

export function Login({ connectionState, isConnected }: LoginProps) {
    return (
        <div className="space-y-6">
            <section aria-labelledby="consent-scope-heading" className="rounded-2xl border border-sky-500/30 bg-sky-500/10 p-5">
                <h2 id="consent-scope-heading" className="flex items-center gap-2 text-lg font-semibold text-sky-100">
                    <ShieldCheck aria-hidden="true" size={20} />
                    Before you link an account
                </h2>
                <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-6 text-sky-100/90">
                    <li>Link only your own WhatsApp or Signal account. Never scan a QR code for someone else, and never ask anyone to scan yours.</li>
                    <li>Tests send probe messages or reactions from your linked account to a number you add. Only add your own number or a person who explicitly agreed to this test.</li>
                    <li>Results are timing estimates with a confidence score, not proof of phone use.</li>
                    <li>You can stop a test in the dashboard, and unlink this device at any time in the app under Settings, then Linked Devices.</li>
                </ul>
            </section>

            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                <section
                    aria-labelledby="connect-whatsapp-heading"
                    className="flex flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/80 p-8 shadow-xl shadow-black/30"
                >
                    <h2 id="connect-whatsapp-heading" className="mb-6 flex items-center gap-2 text-2xl font-semibold text-zinc-50">
                        Connect WhatsApp
                        {connectionState.whatsapp && <CheckCircle aria-hidden="true" className="text-emerald-400" size={24} />}
                    </h2>
                    {connectionState.whatsapp ? (
                        <div role="status" className="flex h-64 w-64 flex-col items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-200">
                            <CheckCircle aria-hidden="true" size={64} className="mb-4" />
                            <span className="text-lg font-medium">WhatsApp linked</span>
                            <span className="mt-2 px-4 text-center text-sm">You can unlink it later in WhatsApp under Linked Devices.</span>
                        </div>
                    ) : (
                        <>
                            <div className="mb-6 rounded-xl bg-white p-4">
                                {connectionState.whatsappQr ? (
                                    <div role="img" aria-label="WhatsApp QR code. Scan it with your own phone to link your account.">
                                        <QRCodeSVG value={connectionState.whatsappQr} size={256} />
                                    </div>
                                ) : (
                                    <WaitingBox isConnected={isConnected} label="WhatsApp" />
                                )}
                            </div>
                            <p className="max-w-md text-center leading-6 text-zinc-400">
                                On your own phone, open WhatsApp, go to Settings, then Linked Devices, and scan
                                this QR code. The code refreshes on its own if it expires.
                            </p>
                        </>
                    )}
                </section>

                <section
                    aria-labelledby="connect-signal-heading"
                    className="flex flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/80 p-8 shadow-xl shadow-black/30"
                >
                    <h2 id="connect-signal-heading" className="mb-6 flex items-center gap-2 text-2xl font-semibold text-zinc-50">
                        Connect Signal
                        {connectionState.signal && <CheckCircle aria-hidden="true" className="text-sky-400" size={24} />}
                    </h2>
                    {connectionState.signal ? (
                        <div role="status" className="flex h-64 w-64 flex-col items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-200">
                            <CheckCircle aria-hidden="true" size={64} className="mb-4" />
                            <span className="text-lg font-medium">Signal linked</span>
                            {connectionState.signalNumber && (
                                <span className="mt-2 text-sm">{connectionState.signalNumber}</span>
                            )}
                            <span className="mt-2 px-4 text-center text-sm">You can unlink it later in Signal under Linked Devices.</span>
                        </div>
                    ) : connectionState.signalApiAvailable ? (
                        <>
                            <div className="mb-6 rounded-xl bg-white p-4">
                                {connectionState.signalQrImage ? (
                                    <img
                                        src={connectionState.signalQrImage}
                                        alt="Signal QR code. Scan it with your own phone to link your account."
                                        width={256}
                                        height={256}
                                        className="bg-white"
                                    />
                                ) : (
                                    <WaitingBox isConnected={isConnected} label="Signal" />
                                )}
                            </div>
                            <p className="max-w-md text-center leading-6 text-zinc-400">
                                On your own phone, open Signal, go to Settings, then Linked Devices, and scan
                                this QR code. The code refreshes on its own if it expires.
                            </p>
                        </>
                    ) : (
                        <div role="status" className="flex h-64 w-64 flex-col items-center justify-center rounded-xl border border-dashed border-zinc-700 bg-zinc-950/70 px-4 text-zinc-300">
                            <p className="text-center font-medium">Signal is not available on this server</p>
                            <p className="mt-2 text-center text-sm leading-6 text-zinc-400">
                                {isConnected
                                    ? 'The Signal helper service is not running. Start the signal-cli-rest-api container, then reconnect. WhatsApp can still be used without it.'
                                    : 'Connect to the server first. Signal availability is reported by the server after it connects.'}
                            </p>
                        </div>
                    )}
                </section>
            </div>
        </div>
    );
}
