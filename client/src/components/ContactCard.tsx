import React, { useEffect, useMemo, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { Square, Activity, Wifi, Smartphone, Monitor, MessageCircle, AlertTriangle, Timer } from 'lucide-react';
import clsx from 'clsx';
import { ActivityTimeline } from './ActivityTimeline';
import { GroundTruthPanel } from './GroundTruthPanel';
import {
    Estimate,
    EstimateKind,
    NormalizedDevice,
    RttPoint,
    Separability,
    normalizeDevices,
    parseEstimate,
    parseSeparability,
    summaryEstimate
} from '../estimate';

type Platform = 'whatsapp' | 'signal';

interface TrackerData extends RttPoint {
    avg: number;
    median: number;
    threshold: number;
}

interface ContactCardProps {
    jid: string;
    displayNumber: string;
    data: TrackerData[];
    devices: unknown[];
    deviceCount: number;
    presence: string | null;
    profilePic: string | null;
    onRemove: () => void;
    privacyMode?: boolean;
    platform?: Platform;
    contactEstimate?: unknown;
    separability?: unknown;
    slowProbe?: boolean;
    slowProbeConfirmed?: boolean;
    probeIntervalMs?: number;
    ownConnection?: unknown;
    lastUpdateAt?: number | null;
}

const KIND_CLASSES: Record<EstimateKind, string> = {
    foreground: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    'screen-on': 'border-teal-500/40 bg-teal-500/15 text-teal-300',
    online: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    standby: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    offline: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
    calibrating: 'border-zinc-600 bg-zinc-800 text-zinc-300',
    uncertain: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
    unknown: 'border-zinc-700 bg-zinc-800 text-zinc-400'
};

const KIND_DOT: Record<EstimateKind, string> = {
    foreground: 'bg-emerald-400',
    'screen-on': 'bg-teal-400',
    online: 'bg-emerald-400',
    standby: 'bg-amber-400',
    offline: 'bg-rose-500',
    calibrating: 'bg-zinc-400',
    uncertain: 'bg-violet-400',
    unknown: 'bg-zinc-500'
};

function formatMs(value: number | undefined): string {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? `${value.toFixed(0)} ms` : 'No data yet';
}

function confidenceText(estimate: Estimate): string {
    if (estimate.confidence === undefined) return 'Confidence not reported yet';
    const level = estimate.confidence >= 70 ? 'higher' : estimate.confidence >= 40 ? 'medium' : 'low';
    const sampleText = estimate.samples === undefined
        ? 'sample count not reported'
        : `${estimate.samples} timing sample${estimate.samples === 1 ? '' : 's'}`;
    return `${estimate.confidence}% confidence (${level}), based on ${sampleText}`;
}

function ageText(lastUpdateAt: number | null | undefined, now: number): string {
    if (!lastUpdateAt) return 'No sample received yet';
    const seconds = Math.max(0, Math.round((now - lastUpdateAt) / 1000));
    if (seconds < 2) return 'Last sample just now';
    if (seconds < 60) return `Last sample ${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    return `Last sample ${minutes} min ${seconds % 60}s ago`;
}

function EstimateBadge({ estimate, large = false }: { estimate: Estimate; large?: boolean }) {
    return (
        <span
            className={clsx(
                'inline-flex items-center gap-2 rounded-full border font-medium',
                large ? 'px-4 py-1.5 text-base' : 'px-2.5 py-0.5 text-xs',
                KIND_CLASSES[estimate.kind]
            )}
        >
            <span aria-hidden="true" className={clsx('rounded-full', large ? 'h-2.5 w-2.5' : 'h-2 w-2', KIND_DOT[estimate.kind])} />
            {estimate.label}
        </span>
    );
}

function ConfidenceBar({ confidence }: { confidence?: number }) {
    if (confidence === undefined) return null;
    const barClass = confidence >= 70 ? 'bg-emerald-400' : confidence >= 40 ? 'bg-amber-400' : 'bg-rose-400';
    return (
        <div
            role="img"
            aria-label={`Confidence ${confidence} percent`}
            className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800"
        >
            <div className={clsx('h-full rounded-full transition-all duration-500', barClass)} style={{ width: `${confidence}%` }} />
        </div>
    );
}

function ProbabilityBars({ estimate }: { estimate: Estimate }) {
    if (!estimate.probabilities) return null;
    const rows: { label: string; value?: number; bar: string }[] = [
        { label: 'Foreground', value: estimate.probabilities.foreground, bar: 'bg-emerald-400' },
        { label: 'Screen on', value: estimate.probabilities.screenOn, bar: 'bg-teal-400' },
        { label: 'Standby', value: estimate.probabilities.standby, bar: 'bg-amber-400' },
        { label: 'Offline', value: estimate.probabilities.offline, bar: 'bg-rose-400' }
    ];
    const present = rows.filter(row => row.value !== undefined);
    if (present.length < 2) return null;
    return (
        <div className="w-full space-y-1.5" aria-label="Estimated state probabilities">
            {present.map(row => (
                <div key={row.label} className="flex items-center gap-2 text-[11px] text-zinc-400">
                    <span className="w-20 shrink-0 text-left">{row.label}</span>
                    <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                        <span className={clsx('block h-full rounded-full', row.bar)} style={{ width: `${row.value}%` }} />
                    </span>
                    <span className="w-9 shrink-0 text-right tabular-nums">{row.value}%</span>
                </div>
            ))}
        </div>
    );
}

export function ContactCard({
    jid,
    displayNumber,
    data,
    devices: rawDevices,
    deviceCount,
    presence,
    profilePic,
    onRemove,
    privacyMode = false,
    platform = 'whatsapp',
    contactEstimate,
    separability: separabilityRaw,
    slowProbe = false,
    slowProbeConfirmed = false,
    probeIntervalMs,
    ownConnection,
    lastUpdateAt
}: ContactCardProps) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 5000);
        return () => window.clearInterval(timer);
    }, []);

    const devices: NormalizedDevice[] = useMemo(() => normalizeDevices(rawDevices), [rawDevices]);
    const parsedContactEstimate = useMemo(() => parseEstimate(contactEstimate), [contactEstimate]);
    const estimate = useMemo(
        () => summaryEstimate(parsedContactEstimate, devices),
        [parsedContactEstimate, devices]
    );
    const serverSeparability: Separability | undefined = useMemo(() => {
        const fromContact = parseSeparability(separabilityRaw);
        if (fromContact) return fromContact;
        const summaryDevice = devices.find(device => device.estimate.kind === estimate.kind && device.separability);
        return summaryDevice?.separability ?? devices.find(device => device.separability)?.separability;
    }, [separabilityRaw, devices, estimate.kind]);

    const lastData = data[data.length - 1];
    const shownDeviceCount = deviceCount > 0 ? deviceCount : devices.length;
    const totalSamples = devices.reduce(
        (sum, device) => sum + (device.estimate.samples ?? 0),
        0
    );
    const hasSampleCounts = devices.some(device => device.estimate.samples !== undefined);
    const lowConfidence =
        estimate.kind === 'unknown' ||
        estimate.kind === 'calibrating' ||
        estimate.kind === 'uncertain' ||
        (estimate.confidence !== undefined && estimate.confidence < 40) ||
        (estimate.samples !== undefined && estimate.samples < 12);
    const stale = lastUpdateAt !== null && lastUpdateAt !== undefined && now - lastUpdateAt > 45000;
    const networkDevice = devices.find(device => device.network?.label);
    const breakdown = useMemo(() => {
        const counts = new Map<string, number>();
        devices.forEach(device => {
            counts.set(device.estimate.label, (counts.get(device.estimate.label) || 0) + 1);
        });
        return Array.from(counts.entries());
    }, [devices]);

    const maskedNumber = privacyMode ? displayNumber.replace(/\d/g, '•') : displayNumber;
    const stopLabel = privacyMode ? 'Stop this test' : `Stop test for ${displayNumber}`;
    const slowStatus = platform !== 'whatsapp'
        ? 'Slow probe applies to WhatsApp tests. Signal probes keep the standard interval.'
        : slowProbe
            ? slowProbeConfirmed || (probeIntervalMs !== undefined && probeIntervalMs >= 20000)
                ? `On for all WhatsApp tests, probing every ${Math.round((probeIntervalMs ?? 30000) / 1000)}s as reported by the server. Change it in the dashboard controls above.`
                : 'On in this tab. Waiting for the server to confirm the 30s interval in its next update.'
            : 'Off. Probes run at the standard interval. The Samsung slow probe switch is in the dashboard controls above.';
    const ownRecord = ownConnection && typeof ownConnection === 'object' && !Array.isArray(ownConnection)
        ? ownConnection as Record<string, unknown>
        : null;
    const ownDown = ownRecord !== null && (ownRecord.connected === false || ownRecord.state === 'closed' || ownRecord.state === 'connecting');
    const ownStateText = ownRecord && typeof ownRecord.state === 'string' ? ownRecord.state : null;

    return (
        <article
            aria-label={privacyMode ? 'Consented test contact' : `Consented test contact ${displayNumber}`}
            className="overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-xl shadow-black/40"
        >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/80 px-6 py-4">
                <div className="flex flex-wrap items-center gap-3">
                    <span className={clsx(
                        'flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
                        platform === 'whatsapp'
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-sky-500/30 bg-sky-500/10 text-sky-300'
                    )}>
                        <MessageCircle aria-hidden="true" size={12} />
                        {platform === 'whatsapp' ? 'WhatsApp' : 'Signal'}
                    </span>
                    <h3 className="text-lg font-semibold text-zinc-50">{maskedNumber}</h3>
                    <span className={clsx('text-xs tabular-nums', stale ? 'font-medium text-amber-300' : 'text-zinc-500')}>
                        {ageText(lastUpdateAt, now)}{stale ? '. Samples may be stale, check your connection.' : ''}
                    </span>
                </div>
                <button
                    type="button"
                    onClick={onRemove}
                    aria-label={stopLabel}
                    className="flex items-center gap-2 rounded-lg bg-rose-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-600"
                >
                    <Square aria-hidden="true" size={16} /> Stop test
                </button>
            </div>

            <div className="space-y-6 p-6">
                {ownDown && (
                    <p role="alert" className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-sm leading-6 text-rose-200">
                        <AlertTriangle aria-hidden="true" size={16} className="mt-1 shrink-0" />
                        <span>
                            Your linked connection is {ownStateText || 'not ready'}, so probes are paused or
                            unreliable right now. That says nothing about the consented phone. Do not read a
                            stale estimate as the phone going offline until your connection is back.
                        </span>
                    </p>
                )}
                <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                    <div className="flex flex-col items-center rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 text-center">
                        <div className="relative mb-4">
                            <div className="h-28 w-28 overflow-hidden rounded-full border-2 border-zinc-700 bg-zinc-800">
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
                                    <div className="flex h-full w-full items-center justify-center text-sm text-zinc-500">
                                        No image
                                    </div>
                                )}
                            </div>
                            <div
                                aria-hidden="true"
                                className={clsx(
                                    'absolute bottom-1.5 right-1.5 h-6 w-6 rounded-full border-[3px] border-zinc-900',
                                    KIND_DOT[estimate.kind]
                                )}
                            />
                        </div>

                        <h4 className="mb-3 text-xl font-bold text-zinc-50">{maskedNumber}</h4>

                        <p className="mb-2 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                            {estimate.source === 'three-state' ? 'Three-state estimate' : 'Estimated device state'}
                        </p>
                        <EstimateBadge estimate={estimate} large />
                        <div className="mt-3 w-full space-y-2">
                            <ConfidenceBar confidence={estimate.confidence} />
                            <p className="text-sm text-zinc-300">
                                {estimate.kind === 'unknown'
                                    ? 'No timing samples yet. The estimate appears after the first probe replies.'
                                    : confidenceText(estimate)}
                            </p>
                            <ProbabilityBars estimate={estimate} />
                            {estimate.source === 'legacy' && estimate.kind !== 'unknown' && (
                                <p className="text-[11px] leading-4 text-zinc-500">
                                    The server has not reported Foreground, Screen on, or Standby fields yet,
                                    so this shows the existing {estimate.label} state. It will upgrade on its
                                    own when those fields arrive.
                                </p>
                            )}
                        </div>

                        {lowConfidence && (
                            <p role="status" className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-left text-sm text-amber-200">
                                <AlertTriangle aria-hidden="true" size={16} className="mt-0.5 shrink-0" />
                                <span>
                                    Low confidence. The test is still calibrating or has few samples, so treat
                                    this as a rough estimate, not proof of phone use. Network delay can change it.
                                </span>
                            </p>
                        )}

                        <div className="mt-5 w-full space-y-2 border-t border-zinc-800 pt-4">
                            <div className="flex items-center justify-between text-sm text-zinc-300">
                                <span className="flex items-center gap-1.5"><Wifi aria-hidden="true" size={16} className="text-zinc-500" /> Reported presence</span>
                                <span className="font-medium text-zinc-100">{presence || 'Unknown'}</span>
                            </div>
                            <div className="flex items-center justify-between text-sm text-zinc-300">
                                <span className="flex items-center gap-1.5"><Smartphone aria-hidden="true" size={16} className="text-zinc-500" /> Devices seen</span>
                                <span className="font-medium tabular-nums text-zinc-100">{shownDeviceCount}</span>
                            </div>
                            <div className="flex items-center justify-between text-sm text-zinc-300">
                                <span className="flex items-center gap-1.5"><Activity aria-hidden="true" size={16} className="text-zinc-500" /> Timing samples</span>
                                <span className="font-medium tabular-nums text-zinc-100">
                                    {hasSampleCounts ? totalSamples : data.length > 0 ? data.length : 'None yet'}
                                </span>
                            </div>
                            {breakdown.length > 0 && (
                                <div className="flex flex-wrap justify-center gap-1.5 pt-1" aria-label="Device count by estimated state">
                                    {breakdown.map(([label, count]) => (
                                        <span key={label} className="rounded-full border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] tabular-nums text-zinc-300">
                                            {count} {label}
                                        </span>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div className="mt-5 w-full border-t border-zinc-800 pt-4 text-left">
                            <h5 className="mb-2 text-[11px] font-semibold uppercase tracking-widest text-zinc-500">
                                Per-device estimates ({devices.length} listed)
                            </h5>
                            {devices.length === 0 ? (
                                <p role="status" className="text-sm text-zinc-400">
                                    No device has answered yet. The list fills in with the first receipt.
                                </p>
                            ) : (
                                <ul className="space-y-2">
                                    {devices.map(device => (
                                        <li
                                            key={device.key}
                                            className="rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2.5"
                                        >
                                            <div className="flex items-center justify-between gap-3">
                                                <span className="flex items-center gap-2 text-sm text-zinc-200">
                                                    <Monitor aria-hidden="true" size={14} className="text-zinc-500" />
                                                    {device.label}
                                                </span>
                                                <EstimateBadge estimate={device.estimate} />
                                            </div>
                                            <p className="mt-1.5 text-xs tabular-nums text-zinc-400">
                                                {confidenceText(device.estimate)}
                                                {device.rtt !== undefined && device.rtt > 0 ? ` · last RTT ${formatMs(device.rtt)}` : ''}
                                                {device.median !== undefined && device.median > 0 ? ` · median ${formatMs(device.median)}` : ''}
                                            </p>
                                            <div className="mt-2">
                                                <ConfidenceBar confidence={device.estimate.confidence} />
                                            </div>
                                            {device.deviceClass && (
                                                <div className="mt-2.5 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-2">
                                                    <p className="text-xs font-medium text-zinc-200">
                                                        {device.deviceClass.label}
                                                        {device.deviceClass.confidence !== undefined ? ` · ${device.deviceClass.confidence}% confidence` : ''}
                                                    </p>
                                                    {device.deviceClass.reasons.length > 0 && (
                                                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] leading-4 text-zinc-400">
                                                            {device.deviceClass.reasons.map(reason => (
                                                                <li key={reason}>{reason}</li>
                                                            ))}
                                                        </ul>
                                                    )}
                                                </div>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            )}
                            {shownDeviceCount > devices.length && (
                                <p className="mt-2 text-[11px] text-zinc-500">
                                    Server reports {shownDeviceCount} devices, {devices.length} with detail so far.
                                </p>
                            )}
                        </div>

                        <div className="mt-5 w-full border-t border-zinc-800 pt-4 text-left">
                            <h5 className="flex items-center gap-1.5 text-sm font-medium text-zinc-100">
                                <Timer aria-hidden="true" size={15} className="text-zinc-400" />
                                Samsung slow probe (30s): {platform === 'whatsapp' && slowProbe ? 'on' : 'off'}
                            </h5>
                            <p role="status" className="mt-1 text-xs leading-5 text-zinc-400">{slowStatus}</p>
                        </div>
                    </div>

                    <div className="space-y-6 md:col-span-2">
                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4">
                                <div className="mb-1 flex items-center gap-1.5 text-sm text-zinc-400">
                                    <Activity aria-hidden="true" size={16} /> Current average RTT
                                </div>
                                <div className="text-2xl font-bold tabular-nums text-zinc-50">{formatMs(lastData?.avg)}</div>
                            </div>
                            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4">
                                <div className="mb-1 text-sm text-zinc-400">Median RTT</div>
                                <div className="text-2xl font-bold tabular-nums text-zinc-50">{formatMs(lastData?.median)}</div>
                                <p className="mt-1 text-xs text-zinc-500">Middle timing value. Less jumpy than a single probe.</p>
                            </div>
                            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4">
                                <div className="mb-1 text-sm text-zinc-400">Decision threshold</div>
                                <div className="text-2xl font-bold tabular-nums text-sky-300">{formatMs(lastData?.threshold)}</div>
                                <p className="mt-1 text-xs text-zinc-500">Timings near this line are the least certain.</p>
                            </div>
                        </div>

                        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5">
                            <h5 className="mb-1 text-sm font-medium text-zinc-200">RTT history and threshold</h5>
                            <p className="mb-4 text-xs text-zinc-500">
                                Lower reply time usually means the device answered faster. It does not by
                                itself prove someone is holding the phone.
                            </p>
                            {data.length === 0 ? (
                                <div role="status" className="flex h-56 items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 px-4 text-center text-sm text-zinc-400">
                                    No timing samples yet. The chart appears after the first probe reply.
                                    If this stays empty, check the linked account and whether the number is reachable.
                                </div>
                            ) : (
                                <div
                                    role="img"
                                    aria-label={`RTT chart with ${data.length} plotted points. Latest average ${formatMs(lastData?.avg)}, median ${formatMs(lastData?.median)}, threshold ${formatMs(lastData?.threshold)}. Estimated state ${estimate.label}, ${confidenceText(estimate)}.`}
                                    className="h-64"
                                >
                                    <ResponsiveContainer width="100%" height="100%">
                                        <LineChart data={data.slice(-300)}>
                                            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#27272a" />
                                            <XAxis dataKey="timestamp" hide />
                                            <YAxis domain={['auto', 'auto']} unit=" ms" width={72} tick={{ fill: '#a1a1aa', fontSize: 12 }} axisLine={{ stroke: '#3f3f46' }} tickLine={{ stroke: '#3f3f46' }} />
                                            <Tooltip
                                                labelFormatter={(t: unknown) => new Date(Number(t)).toLocaleTimeString()}
                                                formatter={(value: unknown, name: unknown) => [`${Number(value).toFixed(0)} ms`, String(name)]}
                                                contentStyle={{ borderRadius: '10px', border: '1px solid #3f3f46', backgroundColor: '#18181b', color: '#f4f4f5' }}
                                            />
                                            <Line type="monotone" dataKey="avg" stroke="#38bdf8" strokeWidth={2} dot={false} name="Average RTT" isAnimationActive={false} />
                                            <Line type="step" dataKey="threshold" stroke="#fb7185" strokeDasharray="5 5" dot={false} name="Threshold" isAnimationActive={false} />
                                        </LineChart>
                                    </ResponsiveContainer>
                                </div>
                            )}
                        </div>
                        <ActivityTimeline data={data} />
                        {networkDevice?.network?.label && (
                            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4" role="status">
                                <div className="mb-1 flex items-center gap-1.5 text-sm font-medium text-zinc-200">
                                    <Wifi aria-hidden="true" size={16} className="text-zinc-400" /> Network change check
                                </div>
                                <p className="text-sm text-zinc-300">{networkDevice.network.label}</p>
                                <p className="mt-1 text-xs tabular-nums text-zinc-500">
                                    {networkDevice.network.confidence !== undefined ? `${networkDevice.network.confidence}% confidence, ` : ''}
                                    baseline {formatMs(networkDevice.network.baselineMedian)}, recent {formatMs(networkDevice.network.recentMedian)}
                                    {networkDevice.network.ratio !== undefined ? `, ratio ${networkDevice.network.ratio.toFixed(2)}x` : ''}.
                                    A guess from timing only, congestion or VPN can look the same.
                                </p>
                            </div>
                        )}
                    </div>
                </div>

                <GroundTruthPanel
                    contactId={jid}
                    estimate={estimate}
                    points={data}
                    serverSeparability={serverSeparability}
                />
            </div>
        </article>
    );
}
