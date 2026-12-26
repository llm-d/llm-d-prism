// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import React, { useEffect, useMemo, useState } from 'react';
import {
    ArrowRight,
    Brain,
    Check,
    Code2,
    Copy,
    Database,
    ExternalLink,
    FileCode2,
    FileJson,
    FileText,
    Github,
    MessageSquare,
    Microscope,
    Workflow,
} from 'lucide-react';
import {
    WORKLOAD_CATALOG,
    WORKLOAD_CATALOG_REPO_URL,
    WORKLOAD_CATEGORIES,
    formatCount,
    formatDistribution,
    formatDurationSeconds,
    formatLatencyMs,
    formatPercent,
    formatRatio,
    formatTokens,
    loadLiveWorkloadCatalog,
    pathForOptimization,
    resolveWorkloadId,
    workloadFileUrl,
} from '../data/workloadCatalog';
import { cn } from '../utils/cn';
import { Badge, Button, EmptyState, PageHeader, Panel, SectionLabel, ShareLinkButton, ToggleGroup } from './ui';

const WORKLOAD_ICONS = {
    'interactive-chat': MessageSquare,
    'code-generation': Code2,
    'deep-research': Microscope,
    'agentic-trace-replay': Workflow,
    reasoning: Brain,
    'batch-summarization-rag': FileText,
    'batch-synthetic-data-generation': Database,
};

function hrefForWorkload(id) {
    if (typeof window === 'undefined') {
        return id ? `?view=workload-catalog&workload=${encodeURIComponent(id)}` : '?view=workload-catalog';
    }
    const params = new URLSearchParams(window.location.search);
    params.set('view', 'workload-catalog');
    if (id) params.set('workload', id);
    else params.delete('workload');
    return `?${params.toString()}`;
}

function isModifiedClick(event) {
    return Boolean(event && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0));
}

function formatMeanMax(dist, formatter) {
    if (!dist) return '-';
    const mean = formatter(dist.mean);
    const max = formatter(dist.max);
    if (mean === max) return mean;
    return `${mean} / ${max}`;
}

function formatSloLabel(slo) {
    return `${slo.metric}${slo.percentile ? ` ${slo.percentile}` : ''} \u2264 ${formatLatencyMs(slo.valueMs)}`;
}

function KpiTile({ label, value, detail }) {
    return (
        <div className="min-w-0 rounded-2xl border border-zinc-200 bg-white px-4 py-3.5">
            <dt className="label-caps text-zinc-500">{label}</dt>
            <dd className="mt-1 font-display text-xl font-bold tabular-nums tracking-display text-zinc-900 truncate">
                {value}
            </dd>
            {detail && <p className="mt-0.5 text-xs text-zinc-600 truncate">{detail}</p>}
        </div>
    );
}

function CommandSnippet({ command }) {
    const [copied, setCopied] = useState(false);

    const handleCopy = () => {
        navigator.clipboard?.writeText(command);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    return (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2">
            <code className="font-mono text-xs text-zinc-800 overflow-x-auto whitespace-nowrap">{command}</code>
            <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={handleCopy}
                aria-label={copied ? 'Copied command' : 'Copy command'}
                className="shrink-0 h-7 w-7"
            >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5 text-zinc-600" />}
            </Button>
        </div>
    );
}

function WorkloadCard({ workload, onOpen }) {
    const Icon = WORKLOAD_ICONS[workload.id] || MessageSquare;
    const isTrace = workload.kind === 'trace-replay';
    const detailHref = hrefForWorkload(workload.id);

    const handleOpen = (event) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        onOpen(workload.id);
    };

    const islTooltip = workload.params.isl
        ? `Mean ${formatTokens(workload.params.isl.mean)}, max ${formatTokens(workload.params.isl.max)} tokens`
        : undefined;
    const oslTooltip = workload.params.osl
        ? `Mean ${formatTokens(workload.params.osl.mean)}, max ${formatTokens(workload.params.osl.max)} tokens`
        : undefined;

    return (
        <article className="group relative flex h-full flex-col rounded-2xl border border-zinc-200/90 bg-white p-5 sm:p-6 shadow-xs transition-colors hover:border-zinc-300 hover:shadow-sm focus-within:ring-2 focus-within:ring-accent-500">
            <div className="flex items-start justify-between gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-zinc-200 text-zinc-600 transition-colors group-hover:border-accent-200 group-hover:bg-accent-50 group-hover:text-accent-600">
                    <Icon className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
                </span>
                <Badge tone={isTrace ? 'brand' : 'neutral'} size="xs">
                    {isTrace ? 'Trace replay' : 'Synthetic'}
                </Badge>
            </div>

            <p className="kicker mt-5 text-zinc-500">{workload.pattern}</p>
            <h2 className="mt-1.5 text-base font-semibold tracking-tight text-zinc-900 sm:text-lg">
                <a
                    href={detailHref}
                    onClick={handleOpen}
                    className="after:absolute after:inset-0 focus:outline-none"
                >
                    {workload.title}
                </a>
            </h2>
            <p className="mt-1.5 flex-1 text-sm leading-relaxed text-zinc-600">{workload.description}</p>

            <dl className="mt-5 grid grid-cols-4 gap-2 border-t border-zinc-100 pt-4">
                <div className="min-w-0" title={islTooltip}>
                    <dt className="label-caps text-zinc-500">ISL</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-zinc-900 truncate">
                        {formatTokens(workload.params.isl?.mean, { compact: true })}
                    </dd>
                </div>
                <div className="min-w-0" title={oslTooltip}>
                    <dt className="label-caps text-zinc-500">OSL</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-zinc-900 truncate">
                        {formatTokens(workload.params.osl?.mean, { compact: true })}
                    </dd>
                </div>
                <div className="min-w-0">
                    <dt className="label-caps text-zinc-500">P/D</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-zinc-900 truncate">
                        {formatRatio(workload.prefillDecodeRatio)}
                    </dd>
                </div>
                <div className="min-w-0">
                    <dt className="label-caps text-zinc-500">Turns</dt>
                    <dd className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-zinc-900 truncate">
                        {formatCount(workload.params.turns?.mean)}
                    </dd>
                </div>
            </dl>

            <div className="mt-4 flex items-center justify-between border-t border-zinc-100 pt-3.5 text-xs font-medium">
                <a
                    href={workload.githubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="relative z-10 inline-flex items-center gap-1.5 text-zinc-600 transition-colors hover:text-zinc-900"
                >
                    <Github className="h-3.5 w-3.5" aria-hidden="true" />
                    Source
                </a>
                <span className="inline-flex items-center gap-1 text-zinc-700 transition-colors group-hover:text-accent-600">
                    View profile
                    <ArrowRight className="h-3.5 w-3.5 transition-transform motion-safe:group-hover:translate-x-0.5" aria-hidden="true" />
                </span>
            </div>
        </article>
    );
}

function ComparisonTable({ workloads, onOpen }) {
    const compactTokens = (v) => formatTokens(v, { compact: true });

    const handleOpen = (event, id) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        onOpen(id);
    };

    return (
        <section aria-labelledby="workload-comparison-heading" className="space-y-4">
            <div>
                <SectionLabel>Comparison</SectionLabel>
                <h2
                    id="workload-comparison-heading"
                    className="font-display text-2xl font-semibold tracking-display text-zinc-900"
                >
                    Configuration summary
                </h2>
                <p className="mt-1.5 text-sm text-zinc-600 max-w-2xl">
                    Side-by-side comparison of token lengths (mean / max), turn cadence, and recommended SLO targets.
                </p>
            </div>

            <div className="overflow-x-auto rounded-2xl border border-zinc-200 bg-white">
                <table className="w-full text-left text-xs sm:text-sm">
                    <caption className="sr-only">Comparison of configuration parameters across workload catalog profiles</caption>
                    <thead className="border-b border-zinc-200 bg-zinc-50/90">
                        <tr>
                            <th scope="col" className="label-caps whitespace-nowrap px-4 py-3 font-semibold text-zinc-700">Workload</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 font-semibold text-zinc-700">Type</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 text-right font-semibold text-zinc-700" title="System prompt tokens (mean)">Sys prompt</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 text-right font-semibold text-zinc-700" title="Input sequence length tokens (mean / max)">ISL (mean / max)</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 text-right font-semibold text-zinc-700" title="Output sequence length tokens (mean / max)">OSL (mean / max)</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 text-right font-semibold text-zinc-700" title="Prefill-to-decode token ratio">P/D ratio</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 text-right font-semibold text-zinc-700" title="Mean turns per session">Turns</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-3 py-3 text-right font-semibold text-zinc-700" title="Mean time between turns">Wait / turn</th>
                            <th scope="col" className="label-caps whitespace-nowrap px-4 py-3 font-semibold text-zinc-700">Target SLOs</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-100">
                        {workloads.map((w) => (
                            <tr key={w.id} className="transition-colors hover:bg-zinc-50/80">
                                <td className="px-4 py-3 align-top">
                                    <a
                                        href={hrefForWorkload(w.id)}
                                        onClick={(e) => handleOpen(e, w.id)}
                                        className="whitespace-nowrap font-medium text-zinc-900 hover:text-accent-600 transition-colors"
                                    >
                                        {w.title}
                                    </a>
                                    <span className="block whitespace-nowrap text-micro text-zinc-500">{w.pattern}</span>
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 align-top">
                                    <Badge tone={w.kind === 'trace-replay' ? 'brand' : 'neutral'} size="xs">
                                        {w.kind === 'trace-replay' ? 'Trace' : 'Synthetic'}
                                    </Badge>
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono text-xs tabular-nums text-zinc-700">
                                    {formatTokens(w.params.systemPrompt?.mean, { compact: true })}
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono text-xs tabular-nums text-zinc-800">
                                    {formatMeanMax(w.params.isl, compactTokens)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono text-xs tabular-nums text-zinc-800">
                                    {formatMeanMax(w.params.osl, compactTokens)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono text-xs tabular-nums text-zinc-800">
                                    {formatRatio(w.prefillDecodeRatio)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono text-xs tabular-nums text-zinc-700">
                                    {formatCount(w.params.turns?.mean)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono text-xs tabular-nums text-zinc-700">
                                    {formatDurationSeconds(w.params.timeBetweenTurns?.mean)}
                                </td>
                                <td className="px-4 py-3 align-top text-xs text-zinc-600">
                                    {w.slos && w.slos.length > 0 ? (
                                        <div className="flex flex-wrap gap-x-2.5 gap-y-0.5">
                                            {w.slos.map((slo) => (
                                                <span key={slo.key} className="whitespace-nowrap font-mono tabular-nums text-zinc-700">
                                                    {formatSloLabel(slo)}
                                                </span>
                                            ))}
                                        </div>
                                    ) : (
                                        '-'
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </section>
    );
}

function buildDistributionRows(workload) {
    const p = workload.params;
    const rows = [
        { key: 'systemPrompt', label: 'System prompt (tokens)', dist: p.systemPrompt, fmt: formatTokens },
        { key: 'isl', label: 'Input sequence length (tokens)', dist: p.isl, fmt: formatTokens },
        { key: 'islPerTurn', label: 'New input per turn (tokens)', dist: p.islPerTurn, fmt: formatTokens },
        { key: 'osl', label: 'Output sequence length (tokens)', dist: p.osl, fmt: formatTokens },
        { key: 'turns', label: workload.kind === 'trace-replay' ? 'LLM calls per session' : 'Turns per session', dist: p.turns, fmt: formatCount },
        { key: 'timeBetweenTurns', label: 'Time between turns', dist: p.timeBetweenTurns, fmt: formatDurationSeconds },
        { key: 'sharedPrefixTokens', label: 'Shared prefix per call (tokens)', dist: p.sharedPrefixTokens, fmt: formatTokens },
        { key: 'cacheableTokens', label: 'Cacheable tokens per call', dist: p.cacheableTokens, fmt: formatTokens },
        { key: 'sessionDurationSec', label: 'Session duration', dist: p.sessionDurationSec, fmt: formatDurationSeconds },
    ];
    return rows.filter((r) => r.dist != null);
}

function WorkloadDetail({ workload, onNavigate }) {
    const isTrace = workload.kind === 'trace-replay';
    const distRows = useMemo(() => buildDistributionRows(workload), [workload]);
    const showDistributionCol = distRows.some((r) => r.dist.distributionType);
    const compactTokens = (v) => formatTokens(v, { compact: true });

    const handleViewLink = (event, view) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        onNavigate?.(view);
    };

    const agenticMetrics = workload.agenticCharacteristics
        ? [
              { label: 'Shared-prefix calls', value: formatPercent(workload.agenticCharacteristics.sharedPrefixRatio) },
              { label: 'Sessions with tools', value: formatPercent(workload.agenticCharacteristics.sessionsWithToolCallsRatio) },
              { label: 'Sessions with tool defs', value: formatPercent(workload.agenticCharacteristics.sessionsWithToolDefinitionsRatio) },
              { label: 'Tool-call turns', value: formatPercent(workload.agenticCharacteristics.toolCallTurnRatio) },
              { label: 'Tool-wait calls', value: formatPercent(workload.agenticCharacteristics.toolWaitCallRatio) },
              { label: 'Avg tool calls / session', value: formatCount(workload.agenticCharacteristics.avgToolCallsPerSession) },
              { label: 'Independent-call sessions', value: formatPercent(workload.agenticCharacteristics.sessionsWithIndependentCallsRatio) },
          ]
        : [];

    const artifactLinks = [
        {
            name: 'config.json',
            desc: isTrace ? 'Observed corpus statistics and metadata' : 'Harness-agnostic statistical profile and SLOs',
            icon: FileJson,
            href: workloadFileUrl(workload.dir, 'config.json'),
        },
        {
            name: 'inference-perf.yaml',
            desc: 'Runnable benchmark configuration for inference-perf',
            icon: FileCode2,
            href: workloadFileUrl(workload.dir, 'inference-perf.yaml'),
        },
        {
            name: 'README.md',
            desc: 'Use-case notes, rationale, and scaling guidance',
            icon: FileText,
            href: workloadFileUrl(workload.dir, 'README.md'),
        },
    ];

    return (
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 py-8 space-y-8">
            <p className="font-mono text-micro text-zinc-500">
                kubernetes-sigs/inference-perf/workload-catalog/{workload.dir}
            </p>

            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <KpiTile
                    label="ISL (mean / max)"
                    value={formatMeanMax(workload.params.isl, compactTokens)}
                    detail={workload.params.isl?.distributionType ? `${formatDistribution(workload.params.isl.distributionType)} tokens` : 'Observed tokens per call'}
                />
                <KpiTile
                    label="OSL (mean / max)"
                    value={formatMeanMax(workload.params.osl, compactTokens)}
                    detail={workload.params.osl?.distributionType ? `${formatDistribution(workload.params.osl.distributionType)} tokens` : 'Observed tokens per call'}
                />
                <KpiTile
                    label="Prefill / decode"
                    value={formatRatio(workload.prefillDecodeRatio)}
                    detail={workload.prefillDecodeRatio >= 1 ? 'Prefill-heavy ratio' : 'Decode-heavy ratio'}
                />
                <KpiTile
                    label={isTrace ? 'Calls / session' : 'Turns (mean)'}
                    value={formatCount(workload.params.turns?.mean)}
                    detail={workload.multiTurn
                        ? (workload.params.timeBetweenTurns ? `Multi-turn, ${formatDurationSeconds(workload.params.timeBetweenTurns.mean)} wait` : 'Multi-turn')
                        : 'Single-turn'}
                />
            </dl>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.2fr_0.8fr]">
                <Panel variant="editorial" kicker="Overview" title="Use case and system impact" titleAs="h2">
                    <p className="text-sm leading-relaxed text-zinc-700">{workload.narrative}</p>
                    {workload.systemImpact.length > 0 && (
                        <ul className="mt-5 space-y-3 border-t border-zinc-100 pt-5">
                            {workload.systemImpact.map((item) => (
                                <li key={item.title} className="text-sm leading-relaxed text-zinc-600">
                                    <span className="font-semibold text-zinc-900">{item.title}:</span>{' '}
                                    {item.detail}
                                </li>
                            ))}
                        </ul>
                    )}
                </Panel>

                <Panel
                    variant="editorial"
                    kicker="Optimization map"
                    title="Suitable optimizations"
                    subtitle="Serving techniques highlighted for this workload profile."
                    titleAs="h2"
                >
                    <ul className="space-y-2">
                        {workload.suitableOptimizations.map((opt) => {
                            const target = pathForOptimization(opt);
                            if (target && onNavigate) {
                                return (
                                    <li key={opt}>
                                        <a
                                            href={`?view=${target.view}`}
                                            onClick={(e) => handleViewLink(e, target.view)}
                                            className="group flex items-center justify-between gap-3 rounded-xl border border-zinc-200 px-3.5 py-2.5 text-sm transition-colors hover:border-accent-200 hover:bg-accent-50/60"
                                        >
                                            <span className="min-w-0">
                                                <span className="block font-medium text-zinc-900">{opt}</span>
                                                <span className="block text-xs text-zinc-500">Well-lit path: {target.label}</span>
                                            </span>
                                            <ArrowRight className="h-4 w-4 shrink-0 text-zinc-400 transition-transform group-hover:text-accent-600 motion-safe:group-hover:translate-x-0.5" aria-hidden="true" />
                                        </a>
                                    </li>
                                );
                            }
                            return (
                                <li
                                    key={opt}
                                    className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3.5 py-2.5 text-sm font-medium text-zinc-800"
                                >
                                    {opt}
                                </li>
                            );
                        })}
                    </ul>

                    {workload.relatedViews?.length > 0 && onNavigate && (
                        <div className="mt-5 border-t border-zinc-100 pt-4">
                            <p className="label-caps text-zinc-500 mb-2">Related Prism guide</p>
                            <div className="flex flex-wrap gap-2">
                                {workload.relatedViews.map((rel) => (
                                    <Button
                                        key={rel.view}
                                        href={`?view=${rel.view}`}
                                        onClick={(e) => handleViewLink(e, rel.view)}
                                        variant="secondary"
                                        size="xs"
                                    >
                                        {rel.label}
                                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                                    </Button>
                                ))}
                            </div>
                        </div>
                    )}
                </Panel>
            </div>

            <Panel
                variant="editorial"
                kicker={isTrace ? 'Observed corpus statistics' : 'Load parameters'}
                title="Configuration variables"
                subtitle={isTrace
                    ? 'Measured across the recorded Exgentic OpenTelemetry trace corpus.'
                    : 'Distribution parameters defined in config.json.'}
                titleAs="h2"
            >
                {workload.replayNote && (
                    <p className="mb-4 rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs leading-relaxed text-zinc-700">
                        {workload.replayNote}
                    </p>
                )}

                <div className="overflow-x-auto rounded-2xl border border-zinc-200">
                    <table className="w-full text-left text-xs sm:text-sm">
                        <thead className="border-b border-zinc-200 bg-zinc-50/90">
                            <tr>
                                <th scope="col" className="label-caps whitespace-nowrap px-4 py-2.5 font-semibold text-zinc-700">Parameter</th>
                                <th scope="col" className="label-caps whitespace-nowrap px-3 py-2.5 text-right font-semibold text-zinc-700">Min</th>
                                <th scope="col" className="label-caps whitespace-nowrap px-3 py-2.5 text-right font-semibold text-zinc-700">Mean</th>
                                <th scope="col" className="label-caps whitespace-nowrap px-3 py-2.5 text-right font-semibold text-zinc-700">Max</th>
                                <th scope="col" className="label-caps whitespace-nowrap px-3 py-2.5 text-right font-semibold text-zinc-700">Std dev</th>
                                {showDistributionCol && (
                                    <th scope="col" className="label-caps whitespace-nowrap px-4 py-2.5 font-semibold text-zinc-700">Distribution</th>
                                )}
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-100">
                            {distRows.map((row) => (
                                <tr key={row.key}>
                                    <th scope="row" className="px-4 py-2.5 font-medium text-zinc-900">{row.label}</th>
                                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs tabular-nums text-zinc-700">{row.fmt(row.dist.min)}</td>
                                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs font-semibold tabular-nums text-zinc-900">{row.fmt(row.dist.mean)}</td>
                                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs tabular-nums text-zinc-700">{row.fmt(row.dist.max)}</td>
                                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs tabular-nums text-zinc-600">{row.fmt(row.dist.stdDev)}</td>
                                    {showDistributionCol && (
                                        <td className="whitespace-nowrap px-4 py-2.5 text-xs text-zinc-600">
                                            {formatDistribution(row.dist.distributionType)}
                                        </td>
                                    )}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>

                <dl className="mt-4 flex flex-wrap gap-x-10 gap-y-4 border-t border-zinc-100 pt-4">
                    <div>
                        <dt className="label-caps text-zinc-500">Multi-turn</dt>
                        <dd className="mt-0.5 text-sm font-medium text-zinc-900">{workload.multiTurn ? 'Yes' : 'No'}</dd>
                    </div>
                    {workload.modelTemperature != null && (
                        <div>
                            <dt className="label-caps text-zinc-500">Model temperature</dt>
                            <dd className="mt-0.5 font-mono text-sm tabular-nums text-zinc-900">
                                {workload.modelTemperature.toFixed(1)}
                            </dd>
                        </div>
                    )}
                    {workload.typeTokenRatio != null && (
                        <div>
                            <dt className="label-caps text-zinc-500">Type-token ratio</dt>
                            <dd className="mt-0.5 font-mono text-sm tabular-nums text-zinc-900">
                                {workload.typeTokenRatio}
                            </dd>
                        </div>
                    )}
                    <div>
                        <dt className="label-caps text-zinc-500">Schema kind</dt>
                        <dd className="mt-0.5 text-sm font-medium text-zinc-900">
                            {isTrace ? 'Trace replay' : 'Synthetic'}
                        </dd>
                    </div>
                </dl>
            </Panel>

            {agenticMetrics.length > 0 && (
                <Panel
                    variant="editorial"
                    kicker="Trace telemetry"
                    title="Agentic characteristics"
                    subtitle="Corpus-level tool-calling and prefix-sharing ratios."
                    titleAs="h2"
                >
                    <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                        {agenticMetrics.map((m) => (
                            <div key={m.label} className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3.5 py-3">
                                <dt className="label-caps text-zinc-500">{m.label}</dt>
                                <dd className="mt-1 font-mono text-base font-semibold tabular-nums text-zinc-900">{m.value}</dd>
                            </div>
                        ))}
                    </dl>
                </Panel>
            )}

            {workload.slos.length > 0 && (
                <Panel
                    variant="editorial"
                    kicker="Latency targets"
                    title="Recommended SLOs"
                    subtitle="Target thresholds documented in metadata.slos."
                    titleAs="h2"
                >
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        {workload.slos.map((slo) => (
                            <div key={slo.key} className="rounded-2xl border border-zinc-200 bg-zinc-50/60 p-4">
                                <div className="flex items-baseline justify-between gap-2">
                                    <span className="text-xs font-semibold uppercase tracking-kicker text-zinc-600">
                                        {slo.metric} {slo.percentile}
                                    </span>
                                    <span className="font-display text-lg font-bold tabular-nums tracking-display text-zinc-900">
                                        &le; {formatLatencyMs(slo.valueMs)}
                                    </span>
                                </div>
                                {slo.justification && (
                                    <p className="mt-2 text-xs leading-relaxed text-zinc-600">{slo.justification}</p>
                                )}
                            </div>
                        ))}
                    </div>
                </Panel>
            )}

            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                <Panel variant="editorial" kicker="References" title="Models and datasets" titleAs="h2">
                    <dl className="divide-y divide-zinc-100">
                        <div className="pb-4">
                            <dt className="label-caps text-zinc-500 mb-2">Representative models</dt>
                            <dd className="flex flex-wrap gap-1.5">
                                {workload.models.map((model) => (
                                    <Badge key={model} tone="neutral" size="md">{model}</Badge>
                                ))}
                            </dd>
                        </div>
                        <div className="pt-4">
                            <dt className="label-caps text-zinc-500 mb-2">Reference datasets</dt>
                            <dd className="space-y-3">
                                {workload.datasets.map((ds) => (
                                    <div key={ds.url}>
                                        <a
                                            href={ds.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1.5 text-sm font-medium text-accent-600 hover:text-accent-700 underline decoration-accent-200 underline-offset-4"
                                        >
                                            {ds.label}
                                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                        </a>
                                        {ds.note && <p className="mt-0.5 text-xs text-zinc-600">{ds.note}</p>}
                                    </div>
                                ))}
                            </dd>
                        </div>
                    </dl>
                </Panel>

                <Panel
                    variant="editorial"
                    kicker="Run it yourself"
                    title="Repository artifacts"
                    subtitle="Files published in kubernetes-sigs/inference-perf."
                    titleAs="h2"
                >
                    <ul className="space-y-2 mb-4">
                        {artifactLinks.map((item) => {
                            const ItemIcon = item.icon;
                            return (
                                <li key={item.name}>
                                    <a
                                        href={item.href}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="group flex items-center justify-between gap-3 rounded-xl border border-zinc-200 px-3.5 py-2.5 transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                                    >
                                        <span className="flex items-center gap-3 min-w-0">
                                            <ItemIcon className="h-4 w-4 shrink-0 text-zinc-500 group-hover:text-accent-600" aria-hidden="true" />
                                            <span className="min-w-0">
                                                <span className="block font-mono text-xs font-semibold text-zinc-900">{item.name}</span>
                                                <span className="block text-xs text-zinc-600 truncate">{item.desc}</span>
                                            </span>
                                        </span>
                                        <ExternalLink className="h-3.5 w-3.5 shrink-0 text-zinc-400 group-hover:text-zinc-700" aria-hidden="true" />
                                    </a>
                                </li>
                            );
                        })}
                    </ul>
                    <CommandSnippet command="inference-perf --config_file inference-perf.yaml" />
                </Panel>
            </div>
        </div>
    );
}

export default function WorkloadCatalog({ onNavigateBack, onNavigate, selectedWorkload }) {
    const [workloads, setWorkloads] = useState(WORKLOAD_CATALOG);
    const [syncState, setSyncState] = useState({ status: 'idle', syncedCount: 0, total: WORKLOAD_CATALOG.length });
    const [category, setCategory] = useState('all');

    useEffect(() => {
        let cancelled = false;
        loadLiveWorkloadCatalog().then((result) => {
            if (cancelled) return;
            setWorkloads(result.workloads);
            setSyncState({
                status: result.syncedCount > 0 ? 'synced' : 'fallback',
                syncedCount: result.syncedCount,
                total: result.total,
            });
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const rawWorkloadParam = selectedWorkload !== undefined
        ? selectedWorkload
        : (typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('workload') : null);

    const resolvedId = resolveWorkloadId(rawWorkloadParam);
    const activeWorkload = resolvedId ? workloads.find((w) => w.id === resolvedId) || null : null;
    const isUnknownWorkload = Boolean(rawWorkloadParam && String(rawWorkloadParam).trim() && !activeWorkload);

    const filteredWorkloads = useMemo(() => {
        if (category === 'all') return workloads;
        return workloads.filter((w) => w.category === category);
    }, [workloads, category]);

    const categoryOptions = useMemo(() => {
        return WORKLOAD_CATEGORIES.map((c) => {
            const count = c.value === 'all' ? workloads.length : workloads.filter((w) => w.category === c.value).length;
            return { value: c.value, label: `${c.label} (${count})` };
        });
    }, [workloads]);

    const handleSelectWorkload = (id) => {
        if (onNavigate) {
            onNavigate('workload-catalog', id ? { workload: id } : {});
        } else if (typeof window !== 'undefined') {
            window.location.assign(hrefForWorkload(id));
        }
    };

    const syncNote = syncState.status === 'synced'
        ? `Synced ${syncState.syncedCount} of ${syncState.total} configs from inference-perf`
        : syncState.status === 'fallback'
            ? 'Showing bundled snapshot'
            : null;

    return (
        <div className={cn('surface-light min-h-full bg-theme-bg text-zinc-900 font-sans antialiased flex flex-col')}>
            {activeWorkload ? (
                <PageHeader
                    kicker={activeWorkload.kind === 'trace-replay' ? 'Trace-replay workload' : 'Synthetic workload'}
                    title={activeWorkload.title}
                    subtitle={activeWorkload.description}
                    badge={
                        <Badge tone={activeWorkload.kind === 'trace-replay' ? 'brand' : 'neutral'} size="sm">
                            {activeWorkload.pattern}
                        </Badge>
                    }
                    onNavigateBack={() => handleSelectWorkload(null)}
                    backLabel="Workload catalog"
                    actions={
                        <>
                            <Button
                                href={activeWorkload.githubUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                variant="secondary"
                                size="sm"
                                className="h-9"
                            >
                                <Github className="h-3.5 w-3.5" aria-hidden="true" />
                                Source
                            </Button>
                            <ShareLinkButton />
                        </>
                    }
                />
            ) : (
                <PageHeader
                    kicker="Reference workloads"
                    title="Workload catalog"
                    subtitle="Standardized LLM serving workload profiles from kubernetes-sigs/inference-perf. Compare token distributions, turn structure, and latency targets across interactive, agentic, reasoning, and batch traffic."
                    onNavigateBack={onNavigateBack}
                    actions={
                        <>
                            <Button
                                href={WORKLOAD_CATALOG_REPO_URL}
                                target="_blank"
                                rel="noopener noreferrer"
                                variant="secondary"
                                size="sm"
                                className="h-9"
                            >
                                <Github className="h-3.5 w-3.5" aria-hidden="true" />
                                View on GitHub
                            </Button>
                            <ShareLinkButton />
                        </>
                    }
                />
            )}

            {activeWorkload ? (
                <WorkloadDetail
                    workload={activeWorkload}
                    onNavigate={onNavigate}
                />
            ) : isUnknownWorkload ? (
                <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 py-16">
                    <EmptyState
                        title="Workload not found"
                        message={`No catalog entry matches "${rawWorkloadParam}". Browse the catalog to pick an available workload profile.`}
                        action={
                            <Button variant="primary" size="sm" onClick={() => handleSelectWorkload(null)}>
                                Browse all workloads
                            </Button>
                        }
                    />
                </div>
            ) : (
                <div className="mx-auto w-full max-w-6xl px-4 sm:px-6 py-10 space-y-12">
                    <section aria-label="Workload profiles" className="space-y-6">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="max-w-full overflow-x-auto pb-0.5">
                                <ToggleGroup
                                    options={categoryOptions}
                                    value={category}
                                    onChange={setCategory}
                                    aria-label="Filter workloads by category"
                                    className="whitespace-nowrap [&>button]:whitespace-nowrap"
                                />
                            </div>
                            {syncNote && (
                                <p className="text-xs text-zinc-500">{syncNote}</p>
                            )}
                        </div>

                        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
                            {filteredWorkloads.map((workload) => (
                                <WorkloadCard
                                    key={workload.id}
                                    workload={workload}
                                    onOpen={handleSelectWorkload}
                                />
                            ))}
                        </div>
                    </section>

                    <ComparisonTable workloads={filteredWorkloads} onOpen={handleSelectWorkload} />
                </div>
            )}
        </div>
    );
}
