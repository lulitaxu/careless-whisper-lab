import React from 'react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { Square, Activity, Wifi, Smartphone, Monitor, MessageCircle, AlertTriangle } from 'lucide-react';
import clsx from 'clsx';
import { ActivityTimeline } from './ActivityTimeline';

type Platform = 'whatsapp' | 'signal';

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
    network?: { suspected: boolean; confidence: number; baselineMedian: number; recentMedian: number; ratio: number; direction: string | null; samples: number; label: string };
}

interface ContactCardProps {
    jid: string;
    displayNumber: string;
    data: TrackerData[];
    devices: DeviceInfo[];
    deviceCount: number;
    presence: string | null;
    profilePic: string | null;
    onRemove: () => void;
    privacyMode?: boolean;
    platform?: Platform;
}

function formatMs(value: number | undefined): string {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? `${value.toFixed(0)} ms` : 'No data yet';
}

function stateClasses(state: string): string {
    if (state === 'OFFLINE') return 'bg-red-100 text-red-800';
    if (state.includes('Online')) return 'bg-green-100 text-green-800';
    if (state === 'Standby' || state.includes('Calibrating')) return 'bg-yellow-100 text-yellow-900';
    return 'bg-gray-100 text-gray-800';
}

function confidenceLabel(confidence: number | undefined, samples: number | undefined): string {
    if (confidence === undefined) return 'Confidence not reported yet';
    const level = confidence >= 70 ? 'higher' : confidence >= 40 ? 'medium' : 'low';
    const sampleText = samples === undefined ? 'sample count not reported' : `${samples} timing sample${samples === 1 ? '' : 's'}`;
    return `${confidence}% confidence (${level}), based on ${sampleText}`;
}

export function ContactCard({
    displayNumber,
    data,
    devices,
    deviceCount,
    presence,
    profilePic,
    onRemove,
    privacyMode = false,
    platform = 'whatsapp'
}: ContactCardProps) {
    const lastData = data[data.length - 1];
    const summaryDevice =
        devices.find(device => device.state.includes('Online')) ||
        devices.find(device => device.state === 'Standby') ||
        devices.find(device => device.state.includes('Calibrating')) ||
        devices[0];
    const currentStatus = summaryDevice ? summaryDevice.state : 'Waiting for first sample';
    const totalSamples = devices.reduce(
        (sum, device) => sum + (typeof device.samples === 'number' ? device.samples : 0),
        0
    );
    const hasSampleCounts = devices.some(device => typeof device.samples === 'number');
    const lowConfidence =
        !summaryDevice ||
        summaryDevice.state.includes('Calibrating') ||
        (summaryDevice.confidence !== undefined && summaryDevice.confidence < 40) ||
        (summaryDevice.samples !== undefined && summaryDevice.samples < 12);

    const maskedNumber = privacyMode ? displayNumber.replace(/\d/g, '•') : displayNumber;
    const stopLabel = privacyMode ? 'Stop this test' : `Stop test for ${displayNumber}`;

    return (
        <article
            aria-label={privacyMode ? 'Consented test contact' : `Consented test contact ${displayNumber}`}
            className="overflow-hidden rounded-xl border border-gray-200 bg-gradient-to-br from-white to-gray-50 shadow-lg"
        >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 bg-white px-6 py-4">
                <div className="flex items-center gap-3">
                    <span className={clsx(
                        'flex items-center gap-1 rounded px-2 py-1 text-xs font-medium',
                        platform === 'whatsapp' ? 'bg-green-100 text-green-800' : 'bg-blue-100 text-blue-800'
                    )}>
                        <MessageCircle aria-hidden="true" size={12} />
                        {platform === 'whatsapp' ? 'WhatsApp' : 'Signal'}
                    </span>
                    <h3 className="text-lg font-semibold text-gray-900">{maskedNumber}</h3>
                </div>
                <button
                    type="button"
                    onClick={onRemove}
                    aria-label={stopLabel}
                    className="flex items-center gap-2 rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-800"
                >
                    <Square aria-hidden="true" size={16} /> Stop test
                </button>
            </div>

            <div className="p-6">
                <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                    <div className="flex flex-col items-center rounded-xl border border-gray-200 bg-white p-6 text-center shadow-sm">
                        <div className="relative mb-4">
                            <div className="h-32 w-32 overflow-hidden rounded-full border-4 border-white bg-gray-100 shadow-md">
                                {profilePic ? (
                                    <img
                                        src={profilePic}
                                        alt={privacyMode ? '' : 'Profile picture'}
                                        aria-hidden={privacyMode || undefined}
                                        className={clsx(
                                            'h-full w-full object-cover transition-all duration-200',
                                            privacyMode && 'scale-110 blur-xl'
                                        )}
                                        style={privacyMode ? { filter: 'blur(16px) contrast(0.8)' } : {}}
                                    />
                                ) : (
                                    <div className="flex h-full w-full items-center justify-center text-gray-500">
                                        No image
                                    </div>
                                )}
                            </div>
                            <div
                                aria-hidden="true"
                                className={clsx(
                                    'absolute bottom-2 right-2 h-6 w-6 rounded-full border-2 border-white',
                                    currentStatus === 'OFFLINE' ? 'bg-red-500' :
                                        currentStatus.includes('Online') ? 'bg-green-600' : 'bg-gray-400'
                                )}
                            />
                        </div>

                        <h4 className="mb-1 text-xl font-bold text-gray-900">{maskedNumber}</h4>

                        <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">
                            Estimated device state
                        </p>
                        <div className="mb-2 flex items-center gap-2">
                            <span className={clsx('rounded-full px-3 py-1 text-sm font-medium', stateClasses(currentStatus))}>
                                {currentStatus}
                            </span>
                        </div>
                        <p className="mb-4 text-sm text-gray-700">
                            {summaryDevice
                                ? confidenceLabel(summaryDevice.confidence, summaryDevice.samples)
                                : 'No timing samples yet. The estimate appears after the first probe replies.'}
                        </p>

                        {lowConfidence && (
                            <p role="status" className="mb-4 flex items-start gap-2 rounded-lg bg-yellow-50 p-3 text-left text-sm text-yellow-950">
                                <AlertTriangle aria-hidden="true" size={16} className="mt-0.5 shrink-0" />
                                <span>
                                    Low confidence. The test is still calibrating or has few samples, so treat
                                    this as a rough estimate, not proof of phone use. Network delay can change it.
                                </span>
                            </p>
                        )}

                        <div className="w-full space-y-2 border-t border-gray-100 pt-4">
                            <div className="flex items-center justify-between text-sm text-gray-700">
                                <span className="flex items-center gap-1"><Wifi aria-hidden="true" size={16} /> Reported presence</span>
                                <span className="font-medium">{presence || 'Unknown'}</span>
                            </div>
                            <div className="flex items-center justify-between text-sm text-gray-700">
                                <span className="flex items-center gap-1"><Smartphone aria-hidden="true" size={16} /> Devices seen</span>
                                <span className="font-medium">{deviceCount || devices.length || 0}</span>
                            </div>
                            <div className="flex items-center justify-between text-sm text-gray-700">
                                <span className="flex items-center gap-1"><Activity aria-hidden="true" size={16} /> Timing samples</span>
                                <span className="font-medium">
                                    {hasSampleCounts ? totalSamples : data.length > 0 ? data.length : 'None yet'}
                                </span>
                            </div>
                        </div>

                        {devices.length > 0 && (
                            <div className="mt-4 w-full border-t border-gray-100 pt-4">
                                <h5 className="mb-2 text-xs font-semibold uppercase text-gray-600">Per-device estimates</h5>
                                <ul className="space-y-2">
                                    {devices.map((device, index) => (
                                        <li key={device.jid} className="flex items-start justify-between gap-3 py-1 text-sm">
                                            <span className="flex items-center gap-2 text-gray-700">
                                                <Monitor aria-hidden="true" size={14} className="text-gray-500" />
                                                Device {index + 1}
                                            </span>
                                            <span className="text-right">
                                                <span className={clsx('rounded px-2 py-0.5 text-xs font-medium', stateClasses(device.state))}>
                                                    {device.state}
                                                </span>
                                                <span className="mt-1 block text-xs text-gray-600">
                                                    {confidenceLabel(device.confidence, device.samples)}
                                                </span>
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </div>

                    <div className="space-y-6 md:col-span-2">
                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                            <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
                                <div className="mb-1 flex items-center gap-1 text-sm text-gray-600">
                                    <Activity aria-hidden="true" size={16} /> Current average RTT
                                </div>
                                <div className="text-2xl font-bold text-gray-900">{formatMs(lastData?.avg)}</div>
                            </div>
                            <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
                                <div className="mb-1 text-sm text-gray-600">Median RTT</div>
                                <div className="text-2xl font-bold text-gray-900">{formatMs(lastData?.median)}</div>
                                <p className="mt-1 text-xs text-gray-600">Middle timing value. Less jumpy than a single probe.</p>
                            </div>
                            <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
                                <div className="mb-1 text-sm text-gray-600">Decision threshold</div>
                                <div className="text-2xl font-bold text-blue-700">{formatMs(lastData?.threshold)}</div>
                                <p className="mt-1 text-xs text-gray-600">Timings near this line are the least certain.</p>
                            </div>
                        </div>

                        <div className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
                            <h5 className="mb-1 text-sm font-medium text-gray-700">RTT history and threshold</h5>
                            <p className="mb-4 text-xs text-gray-600">
                                Lower reply time usually means the device answered faster. It does not by
                                itself prove someone is holding the phone.
                            </p>
                            {data.length === 0 ? (
                                <div role="status" className="flex h-56 items-center justify-center rounded-lg bg-gray-50 px-4 text-center text-sm text-gray-600">
                                    No timing samples yet. The chart appears after the first probe reply.
                                    If this stays empty, check the linked account and whether the number is reachable.
                                </div>
                            ) : (
                                <div
                                    role="img"
                                    aria-label={`RTT chart with ${data.length} plotted points. Latest average ${formatMs(lastData?.avg)}, median ${formatMs(lastData?.median)}, threshold ${formatMs(lastData?.threshold)}. Estimated state ${currentStatus}, ${summaryDevice ? confidenceLabel(summaryDevice.confidence, summaryDevice.samples) : 'confidence not reported'}.`}
                                    className="h-64"
                                >
                                    <ResponsiveContainer width="100%" height="100%">
                                        <LineChart data={data.slice(-300)}>
                                            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f0f0f0" />
                                            <XAxis dataKey="timestamp" hide />
                                            <YAxis domain={['auto', 'auto']} unit=" ms" width={72} />
                                            <Tooltip
                                                labelFormatter={(t: unknown) => new Date(Number(t)).toLocaleTimeString()}
                                                formatter={(value: unknown, name: unknown) => [`${Number(value).toFixed(0)} ms`, String(name)]}
                                                contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                                            />
                                            <Line type="monotone" dataKey="avg" stroke="#2563eb" strokeWidth={2} dot={false} name="Average RTT" isAnimationActive={false} />
                                            <Line type="step" dataKey="threshold" stroke="#dc2626" strokeDasharray="5 5" dot={false} name="Threshold" isAnimationActive={false} />
                                        </LineChart>
                                    </ResponsiveContainer>
                                </div>
                            )}
                        </div>
                        <ActivityTimeline data={data} />
                        {summaryDevice?.network && (
                            <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm" role="status">
                                <div className="mb-1 flex items-center gap-1 text-sm font-medium text-gray-700"><Wifi aria-hidden="true" size={16} /> Network change check</div>
                                <p className="text-sm text-gray-800">{summaryDevice.network.label}</p>
                                <p className="mt-1 text-xs text-gray-600">
                                    {summaryDevice.network.confidence}% confidence, baseline {formatMs(summaryDevice.network.baselineMedian)}, recent {formatMs(summaryDevice.network.recentMedian)}, ratio {summaryDevice.network.ratio.toFixed(2)}x. A guess from timing only, congestion or VPN can look the same.
                                </p>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </article>
    );
}
