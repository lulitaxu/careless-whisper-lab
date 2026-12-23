import React, { useMemo } from 'react';

export interface ActivityTimelinePoint {
    timestamp: number;
    state: string;
}

export interface ActivityTimelineProps {
    data: ActivityTimelinePoint[];
}

type Category = 'Foreground' | 'Screen on' | 'Online' | 'Standby' | 'Offline' | 'Calibrating' | 'Uncertain';

interface Segment {
    category: Category;
    start: number;
    end: number;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;

const CATEGORY_STYLES: Record<Category, { bar: string; dot: string }> = {
    Foreground: { bar: 'bg-emerald-400 hover:bg-emerald-300', dot: 'bg-emerald-400' },
    'Screen on': { bar: 'bg-teal-500 hover:bg-teal-400', dot: 'bg-teal-500' },
    Online: { bar: 'bg-emerald-600 hover:bg-emerald-500', dot: 'bg-emerald-600' },
    Standby: { bar: 'bg-amber-500 hover:bg-amber-400', dot: 'bg-amber-500' },
    Offline: { bar: 'bg-red-500 hover:bg-red-400', dot: 'bg-red-500' },
    Calibrating: { bar: 'bg-slate-400 hover:bg-slate-300', dot: 'bg-slate-400' },
    Uncertain: { bar: 'bg-zinc-600 hover:bg-zinc-500', dot: 'bg-zinc-600' }
};

const LEGEND: Category[] = ['Foreground', 'Screen on', 'Online', 'Standby', 'Offline', 'Calibrating', 'Uncertain'];

function categorize(state: string): Category {
    const value = state.trim().toLowerCase();
    if (value.includes('foreground')) return 'Foreground';
    if (value.replace(/[\s_-]+/g, '').includes('screenon')) return 'Screen on';
    if (value.includes('online')) return 'Online';
    if (value.includes('standby')) return 'Standby';
    if (value.includes('offline')) return 'Offline';
    if (value.includes('calibrat')) return 'Calibrating';
    return 'Uncertain';
}

function formatTime(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatRange(start: number, end: number): string {
    const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
    if (sameDay) return `${formatTime(start)} to ${formatTime(end)}`;
    const startLabel = new Date(start).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
    return `${startLabel} to ${formatTime(end)}`;
}

function formatDuration(ms: number): string {
    const minutes = Math.round(ms / 60000);
    if (minutes < 1) return 'under a minute';
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

function buildSegments(data: ActivityTimelinePoint[], windowStart: number, windowEnd: number): Segment[] {
    const points = data
        .filter(point => Number.isFinite(point.timestamp) && typeof point.state === 'string')
        .slice()
        .sort((a, b) => a.timestamp - b.timestamp);

    const segments: Segment[] = [];

    for (let index = 0; index < points.length; index += 1) {
        const point = points[index];
        const nextTimestamp = index + 1 < points.length ? points[index + 1].timestamp : windowEnd;
        const start = Math.max(point.timestamp, windowStart);
        const end = Math.min(nextTimestamp, windowEnd);
        if (end <= start) continue;

        const category = categorize(point.state);
        const previous = segments[segments.length - 1];
        if (previous && previous.category === category && previous.end >= start) {
            previous.end = Math.max(previous.end, end);
        } else {
            segments.push({ category, start, end });
        }
    }

    return segments;
}

export function ActivityTimeline({ data }: ActivityTimelineProps) {
    const { segments, windowStart, windowEnd } = useMemo(() => {
        const end = Date.now();
        const start = end - WINDOW_MS;
        return { segments: buildSegments(data, start, end), windowStart: start, windowEnd: end };
    }, [data]);

    const totals = useMemo(() => {
        const map = new Map<Category, number>();
        segments.forEach(segment => {
            map.set(segment.category, (map.get(segment.category) || 0) + (segment.end - segment.start));
        });
        return map;
    }, [segments]);

    const summary = segments.length === 0
        ? 'Activity timeline for the last 24 hours. No consented test samples in this window.'
        : `Activity timeline for the last 24 hours, ${formatRange(windowStart, windowEnd)}. ` +
          LEGEND
              .filter(category => (totals.get(category) || 0) > 0)
              .map(category => `${category} ${formatDuration(totals.get(category) || 0)}`)
              .join(', ') +
          '. Estimates only, not proof of phone use.';

    return (
        <section
            aria-label="Activity timeline, last 24 hours"
            className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 sm:p-5"
        >
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <h5 className="text-sm font-medium text-zinc-100">Last 24 hours</h5>
                <p className="text-xs text-zinc-500">
                    {formatRange(windowStart, windowEnd)} · estimated state
                </p>
            </div>

            {segments.length === 0 ? (
                <div
                    role="status"
                    className="flex h-16 items-center justify-center rounded-lg border border-dashed border-zinc-800 bg-zinc-900/60 px-4 text-center text-sm text-zinc-400"
                >
                    No samples in the last 24 hours yet. The timeline fills in once the consented test reports a state.
                </div>
            ) : (
                <>
                    <div
                        role="img"
                        aria-label={summary}
                        className="flex h-9 w-full overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-inset ring-zinc-800"
                    >
                        {segments[0].start > windowStart && (
                            <div
                                aria-hidden="true"
                                className="h-full shrink-0 bg-zinc-900"
                                style={{ width: `${((segments[0].start - windowStart) / WINDOW_MS) * 100}%` }}
                            />
                        )}
                        {segments.map((segment, index) => {
                            const width = ((segment.end - segment.start) / WINDOW_MS) * 100;
                            const label = `${segment.category}, ${formatRange(segment.start, segment.end)} (${formatDuration(segment.end - segment.start)})`;
                            return (
                                <div
                                    key={`${segment.start}-${segment.category}-${index}`}
                                    title={label}
                                    aria-hidden="true"
                                    className={`h-full shrink-0 transition-colors ${CATEGORY_STYLES[segment.category].bar}`}
                                    style={{ width: `${width}%`, minWidth: width > 0 ? 2 : 0 }}
                                />
                            );
                        })}
                    </div>
                    <ul className="sr-only">
                        {segments.map((segment, index) => (
                            <li key={`sr-${segment.start}-${index}`}>
                                {segment.category}, {formatRange(segment.start, segment.end)}, {formatDuration(segment.end - segment.start)}
                            </li>
                        ))}
                    </ul>
                    <div aria-hidden="true" className="mt-1.5 flex justify-between text-[11px] tabular-nums text-zinc-500">
                        <span>{formatTime(windowStart)}</span>
                        <span>-18h</span>
                        <span>-12h</span>
                        <span>-6h</span>
                        <span>Now</span>
                    </div>
                </>
            )}

            <ul aria-label="Timeline legend" className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
                {LEGEND.map(category => (
                    <li key={category} className="flex items-center gap-1.5 text-xs text-zinc-400">
                        <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-sm ${CATEGORY_STYLES[category].dot}`} />
                        <span>{category}</span>
                        {(totals.get(category) || 0) > 0 && (
                            <span className="tabular-nums text-zinc-500">{formatDuration(totals.get(category) || 0)}</span>
                        )}
                    </li>
                ))}
            </ul>
        </section>
    );
}

export default ActivityTimeline;
