import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Eraser, Hand, Lock, Plane, Scale } from 'lucide-react';
import clsx from 'clsx';
import {
    Estimate,
    GROUND_TRUTH_LABELS,
    GroundTruth,
    LabelRecord,
    MATRIX_COLUMNS,
    RttPoint,
    Separability,
    clearLabels,
    deriveSeparability,
    isCompatible,
    loadLabels,
    saveLabel,
    summarizeLabels
} from '../estimate';

interface GroundTruthPanelProps {
    contactId: string;
    estimate: Estimate;
    points: RttPoint[];
    serverSeparability?: Separability;
}

const TRUTH_BUTTONS: { truth: GroundTruth; hint: string; icon: React.ReactNode }[] = [
    { truth: 'in-hand', hint: 'Unlocked, in use', icon: <Hand aria-hidden="true" size={16} /> },
    { truth: 'locked', hint: 'Locked, resting', icon: <Lock aria-hidden="true" size={16} /> },
    { truth: 'airplane', hint: 'Airplane mode on', icon: <Plane aria-hidden="true" size={16} /> }
];

const VERDICT_CLASSES: Record<Separability['verdict'], string> = {
    Strong: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
    Moderate: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
    Weak: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
    'Not separable': 'border-rose-500/40 bg-rose-500/10 text-rose-300',
    'Not enough data': 'border-zinc-700 bg-zinc-800/60 text-zinc-300'
};

export function GroundTruthPanel({ contactId, estimate, points, serverSeparability }: GroundTruthPanelProps) {
    const [labels, setLabels] = useState<LabelRecord[]>(() => loadLabels(contactId));
    const [lastLabel, setLastLabel] = useState<LabelRecord | null>(null);
    const [coolingDown, setCoolingDown] = useState(false);

    useEffect(() => {
        setLabels(loadLabels(contactId));
        setLastLabel(null);
    }, [contactId]);

    const summary = useMemo(() => summarizeLabels(labels), [labels]);
    const separability = useMemo(
        () => deriveSeparability({ server: serverSeparability, points, labels }),
        [serverSeparability, points, labels]
    );
    const canLabel = estimate.kind !== 'unknown' && !coolingDown;

    const handleLabel = (truth: GroundTruth) => {
        if (!canLabel) return;
        const next = saveLabel(contactId, truth, estimate);
        setLabels(next);
        setLastLabel(next[next.length - 1] ?? null);
        setCoolingDown(true);
        window.setTimeout(() => setCoolingDown(false), 1500);
    };

    const handleClear = () => {
        clearLabels(contactId);
        setLabels([]);
        setLastLabel(null);
    };

    return (
        <section
            aria-label="Ground-truth labelling and measured accuracy"
            className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5"
        >
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h5 className="text-sm font-semibold text-zinc-100">Ground-truth check</h5>
                    <p className="mt-1 max-w-xl text-xs leading-5 text-zinc-400">
                        Set the consented phone to a known state, let it settle, then label what it is
                        actually doing. Each click records the estimate shown right now, so accuracy is
                        measured, not guessed. Labels stay in this browser tab only and clear when it closes.
                    </p>
                </div>
                {labels.length > 0 && (
                    <button
                        type="button"
                        onClick={handleClear}
                        className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-700"
                    >
                        <Eraser aria-hidden="true" size={14} />
                        Clear labels
                    </button>
                )}
            </div>

            <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Label the true phone state">
                {TRUTH_BUTTONS.map(({ truth, hint, icon }) => (
                    <button
                        key={truth}
                        type="button"
                        disabled={!canLabel}
                        onClick={() => handleLabel(truth)}
                        className="flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-2.5 text-left transition-colors hover:border-zinc-500 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                        <span className="text-zinc-300">{icon}</span>
                        <span>
                            <span className="block text-sm font-medium text-zinc-100">{GROUND_TRUTH_LABELS[truth]}</span>
                            <span className="block text-[11px] text-zinc-400">{hint}</span>
                        </span>
                    </button>
                ))}
                <p role="status" className="flex items-center text-xs text-zinc-400">
                    {estimate.kind === 'unknown'
                        ? 'Labelling unlocks after the first timing sample.'
                        : coolingDown
                            ? 'Label saved. Let the state settle before labelling again.'
                            : `Current estimate: ${estimate.label}${estimate.confidence !== undefined ? `, ${estimate.confidence}% confidence` : ''}.`}
                </p>
            </div>

            {lastLabel && (
                <p role="status" className="mt-3 flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-300">
                    <CheckCircle2 aria-hidden="true" size={14} className="mt-0.5 shrink-0 text-emerald-400" />
                    <span>
                        Labelled {GROUND_TRUTH_LABELS[lastLabel.truth]} while the estimate was {lastLabel.estimateLabel}
                        {isCompatible(lastLabel.truth, lastLabel.estimateKind) ? ', which counts as a match.' : ', which does not match.'}
                    </span>
                </p>
            )}

            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                <div>
                    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                        <p className="text-sm text-zinc-300">
                            Measured accuracy{' '}
                            <span className="text-xl font-bold tabular-nums text-zinc-50">
                                {summary.accuracy !== undefined ? `${summary.accuracy}%` : 'not measured yet'}
                            </span>
                        </p>
                        <p className="text-xs tabular-nums text-zinc-400">
                            {summary.total === 0
                                ? 'No labels yet for this contact.'
                                : `${summary.correct} of ${summary.total} labels matched` +
                                  (summary.decidedAccuracy !== undefined
                                      ? `, ${summary.decidedAccuracy}% of ${summary.decided} decided (uncertain excluded)`
                                      : '') +
                                  '.'}
                        </p>
                    </div>

                    <div className="mt-3 overflow-x-auto">
                        <table className="w-full min-w-[430px] border-collapse text-center text-xs">
                            <caption className="pb-2 text-left text-xs text-zinc-400">
                                Confusion matrix. Rows are the true state you labelled, columns are the estimate at that moment.
                                Shaded cells count as matches.
                            </caption>
                            <thead>
                                <tr>
                                    <th scope="col" className="border border-zinc-800 bg-zinc-950 px-2 py-2 text-left font-medium text-zinc-400">
                                        True \ Estimated
                                    </th>
                                    {MATRIX_COLUMNS.map(column => (
                                        <th key={column.key} scope="col" className="border border-zinc-800 bg-zinc-950 px-2 py-2 font-medium text-zinc-400">
                                            {column.label}
                                        </th>
                                    ))}
                                    <th scope="col" className="border border-zinc-800 bg-zinc-950 px-2 py-2 font-medium text-zinc-400">
                                        Row match
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {(Object.keys(GROUND_TRUTH_LABELS) as GroundTruth[]).map(truth => (
                                    <tr key={truth}>
                                        <th scope="row" className="border border-zinc-800 bg-zinc-950 px-2 py-2 text-left font-medium text-zinc-200">
                                            {GROUND_TRUTH_LABELS[truth]}
                                        </th>
                                        {MATRIX_COLUMNS.map(column => {
                                            const count = summary.matrix[truth][column.key] || 0;
                                            const matchCell = column.kinds.some(kind => isCompatible(truth, kind));
                                            return (
                                                <td
                                                    key={column.key}
                                                    className={clsx(
                                                        'border border-zinc-800 px-2 py-2 tabular-nums',
                                                        matchCell ? 'bg-emerald-500/10 text-emerald-200' : 'text-zinc-300',
                                                        count > 0 && 'font-semibold'
                                                    )}
                                                >
                                                    {count}
                                                </td>
                                            );
                                        })}
                                        <td className="border border-zinc-800 px-2 py-2 tabular-nums text-zinc-300">
                                            {summary.rowTotals[truth] > 0
                                                ? `${summary.rowCorrect[truth]}/${summary.rowTotals[truth]}`
                                                : '0/0'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <p className="mt-2 text-[11px] leading-4 text-zinc-500">
                        In-hand matches Foreground or Screen on, because both mean the phone is awake.
                        Locked matches Standby. Airplane matches Offline. Uncertain and Calibrating never
                        count as matches, but they are excluded from the decided figure.
                    </p>
                </div>

                <div
                    role="status"
                    aria-label={`Signal separability verdict: ${separability.verdict}`}
                    className="h-fit rounded-xl border border-zinc-800 bg-zinc-950/70 p-4"
                >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h6 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                            <Scale aria-hidden="true" size={16} className="text-zinc-400" />
                            Signal separability
                        </h6>
                        <span className={clsx('rounded-full border px-2.5 py-1 text-xs font-semibold', VERDICT_CLASSES[separability.verdict])}>
                            {separability.verdict}
                        </span>
                    </div>
                    <p className="mt-2 text-xs leading-5 text-zinc-400">{separability.detail}</p>
                    <p className="mt-2 text-[11px] text-zinc-500">
                        {separability.source === 'server'
                            ? 'Verdict reported by the server.'
                            : separability.source === 'local-rtt'
                                ? 'Verdict worked out in this tab from the timing bands on this card.'
                                : separability.source === 'labels'
                                    ? 'Verdict worked out in this tab from your labels.'
                                    : 'No verdict yet. That is an honest answer, not a missing feature.'}
                    </p>
                </div>
            </div>
        </section>
    );
}
