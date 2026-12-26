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

// Standalone parser for llm-d-benchmark Benchmark Report v0.2 YAML files.
//
// This module is intentionally separate from dataParser.js so it does not
// affect the existing llm-d Results Store or inference-perf integrations.
//
// Schema reference:
//   llm-d-benchmark/docs/analysis/benchmark_report/schema_v0_2.py

import yaml from 'js-yaml';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { createEntry, normalizeModelName, normalizeHardware, extractAcceleratorCount } from './dataParser.js';
import { extractStackTopology } from './topology.js';

export { extractStackTopology };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const safeNum = (val) => {
    if (val === null || val === undefined) return null;
    const n = typeof val === 'number' ? val : parseFloat(val);
    return isNaN(n) ? null : n;
};

export function unitToSecondsFactor(units) {
    if (!units || typeof units !== 'string') return 1;
    const u = units.trim().toLowerCase().replace(/\s*\/\s*/g, '/');
    if (
        u === 's' ||
        u === 'sec' ||
        u === 'second' ||
        u === 'seconds' ||
        u === 's/token' ||
        u === 'sec/token' ||
        u === 'second/token' ||
        u === 'seconds/token'
    ) {
        return 1;
    }
    if (
        u === 'ms' ||
        u === 'msec' ||
        u === 'millisecond' ||
        u === 'milliseconds' ||
        u === 'ms/token' ||
        u === 'msec/token' ||
        u === 'millisecond/token' ||
        u === 'milliseconds/token'
    ) {
        return 1e-3;
    }
    if (
        u === 'us' ||
        u === 'µs' ||
        u === 'microsecond' ||
        u === 'microseconds' ||
        u === 'us/token' ||
        u === 'µs/token' ||
        u === 'microsecond/token' ||
        u === 'microseconds/token'
    ) {
        return 1e-6;
    }
    if (
        u === 'ns' ||
        u === 'nsec' ||
        u === 'nanosecond' ||
        u === 'nanoseconds' ||
        u === 'ns/token' ||
        u === 'nsec/token' ||
        u === 'nanosecond/token' ||
        u === 'nanoseconds/token'
    ) {
        return 1e-9;
    }
    return 1;
}

// Units that measure the same thing on a different scale can share one axis once
// scaled; units that don't must never be co-plotted. Families mirror the report
// spec's own compatibility lists, so a unit the spec keeps separate -- RATIO is
// unbounded and is not a portion -- stays separate here. The unit enum is closed,
// so anything unrecognized is its own family rather than joining one.
const PORTION_FACTORS = { percent: 1, fraction: 100 };

export function resolveUnitFamily(units) {
    if (units === null || units === undefined || units === '') {
        return { family: 'unitless', axisUnits: null, factor: 1 };
    }
    if (typeof units !== 'string') return { family: 'unknown', axisUnits: units, factor: 1 };
    const u = units.trim();
    if (u === '') return { family: 'unitless', axisUnits: null, factor: 1 };
    if (u in PORTION_FACTORS) {
        return { family: 'portion', axisUnits: 'percent', factor: PORTION_FACTORS[u] };
    }
    return { family: u, axisUnits: u, factor: 1 };
}

export function normalizeLatencyStatistics(statBlock, defaultToken = false) {
    if (!statBlock) return statBlock;
    if (typeof statBlock === 'number' && Number.isFinite(statBlock)) {
        return {
            mean: statBlock,
            units: defaultToken ? 's/token' : 's',
        };
    }
    if (typeof statBlock !== 'object') return statBlock;

    const units = typeof statBlock.units === 'string' ? statBlock.units : null;
    const factor = unitToSecondsFactor(units);
    const hasToken = defaultToken || Boolean(units && units.toLowerCase().includes('/token'));
    const targetUnits = hasToken ? 's/token' : 's';

    const normalized = { ...statBlock, units: targetUnits };
    for (const [key, val] of Object.entries(statBlock)) {
        if (key === 'units') continue;
        const num = safeNum(val);
        if (num !== null) {
            normalized[key] = num * factor;
        }
    }
    return normalized;
}

export function normalizeTimeSeriesLatency(tsData, defaultToken = false) {
    if (!tsData || typeof tsData !== 'object') return tsData;
    const units = typeof tsData.units === 'string' ? tsData.units : null;
    const factor = unitToSecondsFactor(units);
    const hasToken = defaultToken || Boolean(units && units.toLowerCase().includes('/token'));
    const targetUnits = hasToken ? 's/token' : 's';

    const normalized = { ...tsData, units: targetUnits };
    if (Array.isArray(tsData.series)) {
        normalized.series = tsData.series.map(pt => {
            if (!pt || typeof pt !== 'object') return pt;
            const newPt = { ...pt };
            for (const [k, v] of Object.entries(pt)) {
                if (k === 'ts') continue;
                const num = safeNum(v);
                if (num !== null) {
                    newPt[k] = num * factor;
                }
            }
            return newPt;
        });
    }
    return normalized;
}

export const isPerTokenMetric = (key) =>
    Boolean(key && (
        key === 'time_per_output_token' ||
        key === 'normalized_time_per_output_token' ||
        key === 'inter_token_latency' ||
        key.includes('/token') ||
        key.includes('per_output_token') ||
        key.includes('per_token')
    ));

export function hasMetricData(val) {
    if (typeof val === 'number') return Number.isFinite(val);
    if (!val || typeof val !== 'object') return false;
    for (const [k, v] of Object.entries(val)) {
        if (k === 'units') continue;
        if (typeof v === 'number' && Number.isFinite(v)) return true;
        if (typeof v === 'string' && v.trim() !== '' && !isNaN(parseFloat(v))) return true;
        if (Array.isArray(v) && v.length > 0) return true;
    }
    return false;
}

export function isMissingUnits(val) {
    if (!hasMetricData(val)) return false;
    if (typeof val === 'number') return true;
    return !val.units || typeof val.units !== 'string' || val.units.trim() === '';
}

export function detectMissingUnitWarnings(rawReport, filename = '') {
    if (!rawReport) return [];

    let doc = rawReport;
    if (typeof rawReport === 'string') {
        try {
            doc = yaml.load(rawReport);
        } catch {
            return [];
        }
    }
    if (!doc || typeof doc !== 'object') return [];

    const warnings = [];
    const prefix = filename ? `[${filename}] ` : '';

    const addWarning = (path, defaultUnit) => {
        warnings.push(
            `${prefix}Missing units for '${path}'; assumed ${defaultUnit}, but validation is needed since units are missing from original report file.`
        );
    };

    // 1. Aggregate latency metrics
    const aggLat = doc.results?.request_performance?.aggregate?.latency;
    if (aggLat && typeof aggLat === 'object') {
        for (const [key, val] of Object.entries(aggLat)) {
            if (isMissingUnits(val)) {
                const isToken = isPerTokenMetric(key);
                const defaultUnit = isToken ? "'s/token' (seconds per token)" : "'s' (seconds)";
                addWarning(`$.results.request_performance.aggregate.latency.${key}`, defaultUnit);
            }
        }
    }

    // 2. Aggregate throughput metrics
    const aggTput = doc.results?.request_performance?.aggregate?.throughput;
    if (aggTput && typeof aggTput === 'object') {
        for (const [key, val] of Object.entries(aggTput)) {
            if (isMissingUnits(val)) {
                const defaultUnit = key === 'request_rate' ? "'queries/s'" : "'tokens/s'";
                addWarning(`$.results.request_performance.aggregate.throughput.${key}`, defaultUnit);
            }
        }
    }

    // 3. Time series latency metrics
    const tsLat = doc.results?.request_performance?.time_series?.latency;
    if (tsLat && typeof tsLat === 'object') {
        for (const [key, val] of Object.entries(tsLat)) {
            if (isMissingUnits(val)) {
                const isToken = isPerTokenMetric(key);
                const defaultUnit = isToken ? "'s/token' (seconds per token)" : "'s' (seconds)";
                addWarning(`$.results.request_performance.time_series.latency.${key}`, defaultUnit);
            }
        }
    }

    // 4. Pod startup times observability
    const podStartup = doc.results?.observability?.pod_startup_times?.aggregate;
    if (isMissingUnits(podStartup)) {
        addWarning('$.results.observability.pod_startup_times.aggregate', "'s' (seconds)");
    }
    const podStartupByPod = doc.results?.observability?.pod_startup_times?.by_pod;
    if (podStartupByPod && typeof podStartupByPod === 'object') {
        for (const [podName, val] of Object.entries(podStartupByPod)) {
            if (isMissingUnits(val)) {
                addWarning(`$.results.observability.pod_startup_times.by_pod.${podName}`, "'s' (seconds)");
            }
        }
    }

    // 5. Session performance latency
    const sessionLatency = doc.results?.session_performance?.aggregate?.latency;
    if (sessionLatency && typeof sessionLatency === 'object') {
        for (const [key, val] of Object.entries(sessionLatency)) {
            if (isMissingUnits(val)) {
                const isToken = isPerTokenMetric(key);
                const defaultUnit = isToken ? "'s/token' (seconds per token)" : "'s' (seconds)";
                addWarning(`$.results.session_performance.aggregate.latency.${key}`, defaultUnit);
            }
        }
    }

    // 6. Session duration and rate
    const sessions = doc.results?.session_performance?.sessions;
    if (sessions && typeof sessions === 'object' && !Array.isArray(sessions)) {
        if (isMissingUnits(sessions.session_duration)) {
            addWarning('$.results.session_performance.sessions.session_duration', "'s' (seconds)");
        }
        if (isMissingUnits(sessions.session_rate)) {
            addWarning('$.results.session_performance.sessions.session_rate', "'queries/s'");
        }
    }

    return warnings;
}

export function normalizeReportUnits(rawReport) {
    if (!rawReport || typeof rawReport !== 'object') return rawReport;

    const newReport = JSON.parse(JSON.stringify(rawReport));

    // 1. Aggregate latency metrics
    const latency = newReport.results?.request_performance?.aggregate?.latency;
    if (latency && typeof latency === 'object') {
        for (const [key, val] of Object.entries(latency)) {
            if (val !== null && val !== undefined) {
                const isPerToken = isPerTokenMetric(key);
                latency[key] = normalizeLatencyStatistics(val, isPerToken);
            }
        }
    }

    // 2. Time series latency metrics
    const tsLatency = newReport.results?.request_performance?.time_series?.latency;
    if (tsLatency && typeof tsLatency === 'object') {
        for (const [key, val] of Object.entries(tsLatency)) {
            if (val !== null && val !== undefined) {
                const isPerToken = isPerTokenMetric(key);
                tsLatency[key] = normalizeTimeSeriesLatency(val, isPerToken);
            }
        }
    }

    // 3. Pod startup times observability
    const podStartup = newReport.results?.observability?.pod_startup_times?.aggregate;
    if (podStartup && typeof podStartup === 'object') {
        newReport.results.observability.pod_startup_times.aggregate = normalizeLatencyStatistics(podStartup, false);
    }
    const podStartupByPod = newReport.results?.observability?.pod_startup_times?.by_pod;
    if (podStartupByPod && typeof podStartupByPod === 'object') {
        for (const [k, v] of Object.entries(podStartupByPod)) {
            if (v && typeof v === 'object') {
                podStartupByPod[k] = normalizeLatencyStatistics(v, false);
            }
        }
    }

    // 4. Session performance latency
    const sessionLatency = newReport.results?.session_performance?.aggregate?.latency;
    if (sessionLatency && typeof sessionLatency === 'object') {
        for (const [key, val] of Object.entries(sessionLatency)) {
            if (val !== null && val !== undefined) {
                const isPerToken = isPerTokenMetric(key);
                sessionLatency[key] = normalizeLatencyStatistics(val, isPerToken);
            }
        }
    }

    // 5. Aggregate throughput metrics
    const throughput = newReport.results?.request_performance?.aggregate?.throughput;
    if (throughput && typeof throughput === 'object') {
        for (const [key, val] of Object.entries(throughput)) {
            if (val && typeof val === 'object' && (!val.units || typeof val.units !== 'string' || val.units.trim() === '')) {
                val.units = key === 'request_rate' ? 'queries/s' : 'tokens/s';
            } else if (typeof val === 'number') {
                throughput[key] = {
                    mean: val,
                    units: key === 'request_rate' ? 'queries/s' : 'tokens/s',
                };
            }
        }
    }

    return newReport;
}

// Convert latency value to milliseconds, respecting declared units (defaults to seconds)
const toMs = (val, units) => {
    const n = safeNum(val);
    if (n === null) return null;
    const factor = unitToSecondsFactor(units);
    return n * (factor * 1000);
};

// vllm cache rates are emitted as fractions for kv_cache_usage but as
// percentages for prefix_cache_hit_rate. Normalize a whole stats block to 0-100
// with one scale: the block's declared units decide it, and only a block without
// recognized units falls back to "every stat is <= 1, so it is a fraction".
// Deciding per value would turn a 0.4 percent hit rate into 40 percent and leave
// a p99 of 3.5 percent alone, so mean and p50 could land above p99.
const PERCENT_STAT_KEYS = ['mean', 'p50', 'p99'];

const normalizePercentStats = (block) => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
    const units = typeof block.units === 'string' ? block.units.trim().toLowerCase() : '';
    const values = PERCENT_STAT_KEYS
        .filter(k => k in block)
        .map(k => safeNum(block[k]));
    let scale;
    if (units === 'percent') scale = 1;
    else if (units === 'fraction') scale = 100;
    else scale = values.every(v => v === null || v <= 1) ? 100 : 1;

    const out = { ...block };
    for (const k of PERCENT_STAT_KEYS) {
        if (!(k in block)) continue;
        const v = safeNum(block[k]);
        out[k] = v === null ? null : v * scale;
    }
    return out;
};

// Human-readable labels for the TimeSeriesResourceMetrics fields the benchmark
// harness embeds; unknown fields fall back to a humanized key so a future
// schema field renders without code changes.
const TIME_SERIES_LABELS = {
    kv_cache_usage: 'KV Cache Usage',
    gpu_cache_usage: 'GPU Cache Usage',
    cpu_cache_usage: 'CPU Cache Usage',
    gpu_memory_usage: 'GPU Memory Usage',
    cpu_memory_usage: 'CPU Memory Usage',
    storage_usage: 'Storage Usage',
    gpu_utilization: 'GPU Utilization',
    cpu_utilization: 'CPU Utilization',
    power_consumption: 'Power Consumption',
};

const humanizeMetricKey = (key) => key
    .replace(/^vllm_/, '')
    .replace(/^epp_/, 'EPP ')
    .replace(/_perc$/, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

// Extract embedded per-timestamp series from results.observability.components[].
// v0.2 shape: each component is a ComponentObservability whose `time_series` is a
// TimeSeriesResourceMetrics -- one TimeSeriesData per named field (kv_cache_usage,
// gpu_utilization, ...). Pivots that per-component structure into a map keyed by
// metric field, which is what the chart consumes:
//   { label, units, components: [{ pod, role, points: [{ tSec, value }] }] }
// tSec is seconds since the field's earliest sample across every component, so
// pods that joined the run late stay aligned on a shared time origin.
//
// Two passes, because scale, units and the time origin are properties of the
// field as a whole, not of whichever component happened to be parsed first:
// deciding them per component put two pods of one run on the same axis 100x
// apart, mislabelled a disagreeing unit, and drew a late-starting pod as though
// it had started with the run.
const extractTimeSeries = (obs) => {
    if (!obs || typeof obs !== 'object') return null;
    const comps = obs.components;
    if (!Array.isArray(comps)) return null;

    // Pass 1: collect every component's samples per field, keeping raw values.
    const fields = new Map();
    for (const comp of comps) {
        const tsBlock = comp?.time_series;
        if (!tsBlock || typeof tsBlock !== 'object') continue;

        for (const [field, data] of Object.entries(tsBlock)) {
            const series = data?.series;
            if (!Array.isArray(series) || series.length === 0) continue;
            const parsed = series
                .map(p => ({ t: Date.parse(p.ts), value: safeNum(p.value) }))
                .filter(p => Number.isFinite(p.t) && p.value !== null)
                .sort((a, b) => a.t - b.t)
                // Repeated timestamps would draw a vertical segment and the
                // tooltip's exact-match lookup could only ever report the first.
                .filter((p, i, arr) => i === 0 || p.t !== arr[i - 1].t);
            if (parsed.length === 0) continue;

            const entry = fields.get(field) || {
                units: undefined,
                unitsConflict: false,
                raw: [],
            };
            const units = typeof data?.units === 'string' ? data.units.trim() || null : null;
            if (entry.units === undefined) entry.units = units;
            else if (entry.units !== units) entry.unitsConflict = true;
            entry.raw.push({
                pod: comp.replica_id || comp.pod || null,
                role: comp.component_label || comp.role || null,
                parsed,
            });
            fields.set(field, entry);
        }
    }

    // Pass 2: resolve units and the shared origin per field, then scale.
    const out = {};
    for (const [field, entry] of fields) {
        const { units, unitsConflict, raw } = entry;
        // Fraction-vs-percent is decided once from every sample of the field:
        // a per-value heuristic would rescale only the sub-1% samples and
        // fabricate spikes in a series that legitimately dips near zero, and
        // deciding per component would scale one pod but not its neighbour.
        // Only a fraction series is rescaled: a percent series is already
        // 0-100, even when every sample is <= 1 (an idle GPU, a low prefix
        // cache hit rate).
        const isFraction = !unitsConflict && typeof units === 'string'
            && units.toLowerCase() === 'fraction';
        const allPoints = raw.flatMap(r => r.parsed);
        const scale = isFraction && allPoints.every(p => p.value <= 1) ? 100 : 1;
        const t0 = raw.reduce((earliest, r) => Math.min(earliest, r.parsed[0].t), Infinity);

        out[field] = {
            label: TIME_SERIES_LABELS[field] || humanizeMetricKey(field),
            // Only claim percent when the values were actually rescaled: a
            // fraction series holding one >1 glitch sample stays a fraction
            // rather than being labelled "%" while reading ~0.
            units: scale === 100 ? 'percent' : units,
            // Components disagreed on units, so the caller must not co-plot
            // them on one axis under a single label.
            ...(unitsConflict ? { unitsConflict: true } : {}),
            components: raw.map(r => ({
                pod: r.pod,
                role: r.role,
                points: r.parsed.map(p => ({ tSec: (p.t - t0) / 1000, value: p.value * scale })),
            })),
        };
    }
    return Object.keys(out).length > 0 ? out : null;
};

const deriveRunLabel = (doc) => {
    if (doc.run?.description) return doc.run.description;
    if (doc.run?.label) return doc.run.label;
    return "";
};

// ---------------------------------------------------------------------------
// Zod Schemas for Benchmark Report v0.2
// ---------------------------------------------------------------------------

const numericField = z.preprocess(safeNum, z.number().nullable());

const MetricValuesSchema = z.object({
    units: z.string().optional().nullable(),
    mean: numericField.optional(),
    p50: numericField.optional(),
    p99: numericField.optional(),
}).passthrough().optional().nullable();

const PercentValuesSchema = z.preprocess(normalizePercentStats, z.object({
    units: z.string().optional().nullable(),
    mean: z.number().optional().nullable(),
    p50: z.number().optional().nullable(),
    p99: z.number().optional().nullable(),
}).passthrough().optional().nullable());

const ThroughputMetricSchema = z.object({
    units: z.string().optional().nullable(),
    mean: numericField.optional(),
    p50: numericField.optional(),
    p99: numericField.optional(),
}).passthrough().optional().nullable();

const LatencyValuesSchema = z.preprocess((val) => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'number' || typeof val === 'string') {
        const ms = toMs(val, null);
        return { mean: ms, p50: ms, p99: ms };
    }
    if (typeof val === 'object') {
        const units = typeof val.units === 'string' ? val.units : null;
        const res = { ...val };
        for (const [k, v] of Object.entries(val)) {
            if (k === 'units') continue;
            const num = safeNum(v);
            if (num !== null) {
                res[k] = toMs(v, units);
            }
        }
        return res;
    }
    return val;
}, z.object({
    units: z.string().optional().nullable(),
    mean: z.number().optional().nullable(),
    p50: z.number().optional().nullable(),
    p99: z.number().optional().nullable(),
}).passthrough().optional().nullable());

// One TimeSeriesData: { units, series: [{ ts, value }] }.
const TimeSeriesDataSchema = z.object({
    units: z.string().nullable().optional(),
    series: z.array(z.object({
        ts: z.string(),
        value: numericField,
    })).optional(),
});

// TimeSeriesResourceMetrics: named fields (kv_cache_usage, gpu_utilization, ...),
// each a TimeSeriesData. Modelled as an open record so a new schema field needs
// no change here.
const TimeSeriesResourceMetricsSchema = z
    .record(z.string(), TimeSeriesDataSchema.nullable().optional())
    .optional()
    .nullable();

// ComponentObservability: per-replica entry carrying the embedded series.
const ObservabilityComponentSchema = z.object({
    component_label: z.string().nullable().optional(),
    replica_id: z.string().nullable().optional(),
    time_series: TimeSeriesResourceMetricsSchema,
}).passthrough();

const ObservabilityMetricSchema = z.object({
    aggregated: MetricValuesSchema,
}).passthrough().optional().nullable();

const PercentObservabilityMetricSchema = z.object({
    aggregated: PercentValuesSchema,
}).passthrough().optional().nullable();

const PodStartupMetricSchema = z.object({
    aggregate: MetricValuesSchema,
    by_pod: z.record(z.string(), MetricValuesSchema).optional().nullable(),
}).passthrough().optional().nullable();

const ObservabilitySchema = z.object({
    vllm_kv_cache_usage_perc: PercentObservabilityMetricSchema,
    vllm_prefix_cache_hit_rate: PercentObservabilityMetricSchema,
    epp_pool_avg_kv_cache_utilization: PercentObservabilityMetricSchema,
    epp_pool_avg_queue_size: ObservabilityMetricSchema,
    epp_pool_avg_running_requests: ObservabilityMetricSchema,
    vllm_num_requests_running: ObservabilityMetricSchema,
    vllm_num_requests_waiting: ObservabilityMetricSchema,
    vllm_num_preemptions_total: ObservabilityMetricSchema,
    pod_startup_times: PodStartupMetricSchema,
    components: z.array(ObservabilityComponentSchema).optional().nullable(),
}).passthrough().optional().nullable();

const RawBRV02ReportSchema = z.object({
    version: z.string(),
    run: z.object({
        uid: z.string().nullable().optional(),
        eid: z.string().nullable().optional(),
        cid: z.string().nullable().optional(),
        pid: z.string().nullable().optional(),
        time: z.object({
            start: z.string().nullable().optional(),
        }).passthrough().nullable().optional(),
        description: z.string().nullable().optional(),
        // Loose on purpose: a strict shape here rejects the whole report, and
        // normalizeTags already tolerates anything.
        keywords: z.any().optional(),
    }).passthrough().nullable().optional(),
    scenario: z.object({
        stack: z.array(z.any()).nullable().optional(),
        load: z.object({
            standardized: z.object({
                stage: numericField.optional(),
                tool: z.string().nullable().optional(),
                input_seq_len: z.object({ value: numericField }).passthrough().nullable().optional(),
                output_seq_len: z.object({ value: numericField }).passthrough().nullable().optional(),
                rate_qps: numericField.optional(),
                concurrency: numericField.optional(),
            }).passthrough().nullable().optional(),
            native: z.object({
                config: z.object({
                    server: z.object({
                        model_name: z.string().nullable().optional(),
                    }).passthrough().nullable().optional(),
                }).passthrough().nullable().optional(),
            }).passthrough().nullable().optional(),
            metadata: z.record(z.string(), z.unknown()).nullable().optional(),
        }).passthrough().nullable().optional(),
    }).passthrough().nullable().optional(),
    results: z.object({
        request_performance: z.object({
            aggregate: z.object({
                throughput: z.object({
                    output_token_rate: ThroughputMetricSchema,
                    input_token_rate: ThroughputMetricSchema,
                    total_token_rate: ThroughputMetricSchema,
                    request_rate: ThroughputMetricSchema,
                }).passthrough().nullable().optional(),
                latency: z.object({
                    time_to_first_token: LatencyValuesSchema,
                    time_per_output_token: LatencyValuesSchema,
                    normalized_time_per_output_token: LatencyValuesSchema,
                    inter_token_latency: LatencyValuesSchema,
                    request_latency: LatencyValuesSchema,
                }).passthrough().nullable().optional(),
                requests: z.object({
                    total: numericField.optional(),
                    failures: numericField.optional(),
                }).passthrough().nullable().optional(),
            }).passthrough().nullable().optional(),
            time_series: z.object({
                latency: z.record(z.string(), z.unknown()).optional().nullable(),
            }).passthrough().optional().nullable(),
        }).passthrough().nullable().optional(),
        session_performance: z.object({
            aggregate: z.object({
                latency: z.record(z.string(), z.unknown()).optional().nullable(),
            }).passthrough().optional().nullable(),
            // Left opaque on purpose: typing it would make one bad session field
            // reject the whole report and lose request metrics that are fine.
            // The reader coerces each field itself.
            sessions: z.unknown().optional().nullable(),
        }).passthrough().optional().nullable(),
        observability: ObservabilitySchema,
    }).passthrough().nullable().optional(),
}).passthrough();

const requestsCompleted = (reqs) => {
    const total = safeNum(reqs?.total);
    const failures = safeNum(reqs?.failures);
    if (total === null || failures === null) return null;
    const completed = total - failures;
    return completed >= 0 ? completed : null;
};

// Sessions come in their own report file, so one report holds either request
// metrics or session metrics, not both.
const extractSessionStats = (doc) => {
    const s = doc?.results?.session_performance?.sessions;
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;

    const stats = (val) => (val && typeof val === 'object' && !Array.isArray(val) ? val : {});

    const total = safeNum(s.total);
    const failed = safeNum(s.failed);
    const succeeded = safeNum(s.succeeded);
    // Some reports give total and failed but no succeeded. A negative result
    // cannot happen in a real run, so treat it as a broken report, not a count.
    const derived = total !== null && failed !== null ? total - failed : null;
    const completed = succeeded ?? (derived !== null && derived >= 0 ? derived : null);

    const dur = stats(s.session_duration);
    const durFactor = unitToSecondsFactor(dur.units);
    const toSeconds = (v) => {
        const n = safeNum(v);
        return n === null ? null : n * durFactor;
    };

    const values = {
        sessionsTotal:     total,
        sessionsCompleted: completed,
        sessionsFailed:    failed,
        sessionDurationMeanS: toSeconds(dur.mean),
        sessionDurationP50S:  toSeconds(dur.p50),
        sessionDurationP99S:  toSeconds(dur.p99),
        sessionRateMean:   safeNum(stats(s.session_rate).mean),
    };

    const hasAny = Object.values(values).some(v => v !== null);
    return hasAny ? values : null;
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// In BR v0.2 an inference_engine component's accelerator.count is the chips one
// replica uses (llm-d-benchmark writes tp * dp_local), and replicas is how many
// copies run. The chips the run used are the sum over engine components of
// replicas * count, so a P/D run counts both its prefill and decode pools.
const brv02EngineComponents = (stack) => (
    Array.isArray(stack)
        ? stack.filter(c => c?.standardized && c.standardized.kind === 'inference_engine')
        : []
);

const brv02Replicas = (comp) => {
    const r = Number(comp?.standardized?.replicas);
    return Number.isInteger(r) && r >= 1 ? r : 1;
};

/**
 * Total accelerators used by a BR v0.2 scenario.stack: sum of replicas * accelerator.count
 * over inference_engine components. Returns null when no engine component declares a count.
 */
export function brv02StackAcceleratorCount(stack) {
    let total = 0;
    for (const comp of brv02EngineComponents(stack)) {
        const count = Number(comp.standardized.accelerator?.count);
        if (!Number.isFinite(count) || count <= 0) continue;
        total += count * brv02Replicas(comp);
    }
    return total > 0 ? total : null;
}

const setPerReplicaCount = (comp, chips) => {
    if (!comp.standardized.accelerator) comp.standardized.accelerator = {};
    const replicas = brv02Replicas(comp);
    if (chips % replicas === 0) {
        comp.standardized.accelerator.count = chips / replicas;
    } else {
        comp.standardized.accelerator.count = chips;
        comp.standardized.replicas = 1;
    }
};

/**
 * Writes a run-level chip count into a BR v0.2 scenario.stack (mutates it).
 *
 * Stacks without inference_engine components keep the old behavior of setting
 * accelerator.count on every component. Stacks with engine components are left
 * alone when they already add up to the count, so exporting a parsed run does not
 * turn per-replica counts into the run total. Otherwise the primary engine is
 * resized so the stack adds up to the count; if the other engines alone already
 * use that many chips the stack is left as is.
 */
export function applyBRV02StackAcceleratorCount(stack, accelerator_count) {
    const countNum = Number(accelerator_count);
    if (!Array.isArray(stack) || !Number.isFinite(countNum) || countNum <= 0) return stack;

    const engines = brv02EngineComponents(stack);
    if (engines.length === 0) {
        stack.forEach(comp => {
            if (comp?.standardized) {
                if (!comp.standardized.accelerator) comp.standardized.accelerator = {};
                comp.standardized.accelerator.count = countNum;
            }
        });
        return stack;
    }

    if (brv02StackAcceleratorCount(stack) === countNum) return stack;

    const [primary, ...others] = engines;
    const othersTotal = brv02StackAcceleratorCount(others) || 0;
    const needed = countNum - othersTotal;
    if (needed > 0) setPerReplicaCount(primary, needed);
    return stack;
}

const extractComponents = (stack) => {
    const components = [];
    if (!Array.isArray(stack)) return components;
    for (const c of stack) {
        if (!c) continue;
        const label = String(c.metadata?.label || '');
        const tool = String(c.standardized?.tool || '');
        const kind = String(c.standardized?.kind || '');
        
        const isGateway = label.toLowerCase().includes('gateway') || tool.toLowerCase().includes('gateway') || kind.toLowerCase().includes('gateway');
        const isScheduler = label.toLowerCase().includes('scheduler') || tool.toLowerCase().includes('scheduler') || kind.toLowerCase().includes('scheduler');
        const isLws = label.toLowerCase().includes('lws') || label.toLowerCase().includes('leaderworkerset') || tool.toLowerCase().includes('lws') || tool.toLowerCase().includes('leaderworkerset');
        
        if (isGateway && !components.includes("Inference Gateway")) {
            components.push("Inference Gateway");
        }
        if (isScheduler && !components.includes("Inference Scheduler")) {
            components.push("Inference Scheduler");
        }
        if (isLws && !components.includes("LeaderWorkerSet")) {
            components.push("LeaderWorkerSet");
        }
    }
    return components;
};

/**
 * Parse a single benchmark_report_v0.2 YAML file text.
 *
 * Returns a stage record or null if the content is not a valid v0.2 report.
 */
export function parseReportV02(yamlText, filename) {
    let rawDoc;
    if (typeof yamlText === 'object' && yamlText !== null) {
        rawDoc = yamlText;
    } else {
        try {
            rawDoc = yaml.load(yamlText);
        } catch {
            return null;
        }
    }
    if (!rawDoc) return null;

    const parseResult = RawBRV02ReportSchema.safeParse(rawDoc);
    if (!parseResult.success) return null;

    const doc = parseResult.data;
    const ver = String(doc.version || '').trim();
    if (ver !== '0.2' && !ver.startsWith('0.2.') && ver !== 'v0.2' && !ver.startsWith('v0.2.')) return null;

    // --- Scenario ---
    const stack = doc.scenario?.stack || [];
    const components = extractComponents(stack);
    const primaryComponent = (
        stack.find(c => c.standardized?.kind === 'inference_engine') ||
        stack.find(c => ['vllm', 'tgi', 'tensorrt', 'tensorrt_llm', 'sglang', 'ollama'].includes(String(c.standardized?.tool || '').toLowerCase())) ||
        stack.find(c => c.standardized?.role === 'aggregate') ||
        stack.find(c => c.standardized?.role === 'decode') ||
        stack.find(c => c.standardized?.role === 'prefill') ||
        stack[0] ||
        {}
    );
    const std = primaryComponent.standardized || {};
    const accel = std.accelerator || {};
    const parallelism = accel.parallelism || std.parallelism || {};
    const topology = extractStackTopology(stack);
    const load = doc.scenario?.load?.standardized || {};

    const rawModel = std.model?.name || doc.scenario?.load?.native?.config?.server?.model_name;
    const modelVal = rawModel && rawModel !== 'Unknown' && rawModel !== 'Unknown Model' ? rawModel : '';
    const accelVal = accel.model && accel.model !== 'Unknown' && accel.model !== 'Unknown Hardware' ? accel.model : '';
    const inferenceToolVal = std.tool && std.tool !== 'unknown' && std.tool !== 'service' ? std.tool : '';
    const inferenceToolVersionVal = std.tool_version && std.tool_version !== 'unknown' && std.tool_version !== '//:' ? std.tool_version : '';
    const harnessVal = load.tool && load.tool !== 'unknown' ? load.tool : '';
    const harnessVersionVal = load.tool_version && load.tool_version !== 'unknown' && load.tool_version !== '//:' ? load.tool_version : '';

    const scenario = {
        model: modelVal,
        hardware: accelVal,
        acceleratorCount: brv02StackAcceleratorCount(stack) ?? accel.count ?? (extractAcceleratorCount(accelVal) > 1 ? extractAcceleratorCount(accelVal) : null),
        tp: parallelism.tp ?? topology?.tp ?? null,
        role: topology?.mode === 'disaggregated' ? 'disaggregated' : (std.role || 'aggregate'),
        topology,
        inferenceTool: inferenceToolVal,
        inferenceToolVersion: inferenceToolVersionVal,
        harness: harnessVal,
        harnessVersion: harnessVersionVal,
        isl: load.input_seq_len?.value ?? null,
        osl: load.output_seq_len?.value ?? null,
        rateQps: load.rate_qps ?? null,
        concurrency: Number.isFinite(load.concurrency) ? load.concurrency : null,
    };

    // --- Performance ---
    const agg = doc.results?.request_performance?.aggregate || {};
    const tput = agg.throughput || {};
    const lat = agg.latency || {};
    const reqs = agg.requests || {};

    const performance = {
        outputTokenRate: tput.output_token_rate?.mean ?? null,
        inputTokenRate: tput.input_token_rate?.mean ?? null,
        totalTokenRate: tput.total_token_rate?.mean ?? null,
        requestRate: tput.request_rate?.mean ?? null,
        ttftMean: lat.time_to_first_token?.mean ?? null,
        ttftP50: lat.time_to_first_token?.p50 ?? null,
        ttftP99: lat.time_to_first_token?.p99 ?? null,
        // GuideLLM reports inter-token latency but not TPOT. Use ITL as the
        // closest reported per-token metric; a measured TPOT always wins.
        tpotMean: lat.time_per_output_token?.mean ?? lat.inter_token_latency?.mean ?? null,
        tpotP50: lat.time_per_output_token?.p50 ?? lat.inter_token_latency?.p50 ?? null,
        tpotP99: lat.time_per_output_token?.p99 ?? lat.inter_token_latency?.p99 ?? null,
        ntpotMean: lat.normalized_time_per_output_token?.mean ?? null,
        ntpotP50: lat.normalized_time_per_output_token?.p50 ?? null,
        ntpotP99: lat.normalized_time_per_output_token?.p99 ?? null,
        itlMean: lat.inter_token_latency?.mean ?? null,
        itlP50: lat.inter_token_latency?.p50 ?? null,
        itlP99: lat.inter_token_latency?.p99 ?? null,
        e2eMean: lat.request_latency?.mean ?? null,
        e2eP50: lat.request_latency?.p50 ?? null,
        e2eP99: lat.request_latency?.p99 ?? null,
        totalRequests: reqs.total ?? null,
        failures: reqs.failures ?? null,
        // Derived here, not per caller, so a missing block stays null instead
        // of turning into a zero that looks measured. A negative result cannot
        // happen in a real run, so treat it as a broken report, not a count.
        requestsCompleted: requestsCompleted(reqs),
    };

    // --- Observability (optional) ---
    const obs = doc.results?.observability;
    let observability = null;
    if (obs) {
        // Prefer the aggregated stats (across components/pods) when available.
        const kvAgg     = obs.vllm_kv_cache_usage_perc?.aggregated || {};
        const prefixAgg = obs.vllm_prefix_cache_hit_rate?.aggregated || {};
        const eppKvAgg  = obs.epp_pool_avg_kv_cache_utilization?.aggregated || {};
        const eppQAgg   = obs.epp_pool_avg_queue_size?.aggregated || {};
        const eppRunAgg = obs.epp_pool_avg_running_requests?.aggregated || {};
        const numRunAgg = obs.vllm_num_requests_running?.aggregated || {};
        const numWaitAgg = obs.vllm_num_requests_waiting?.aggregated || {};
        const preemptAgg = obs.vllm_num_preemptions_total?.aggregated || {};
        const podStartup = normalizeLatencyStatistics(obs.pod_startup_times?.aggregate) || {};

        const obsValues = {
            kvCacheUsageMean:    kvAgg.mean ?? null,
            kvCacheUsageP50:     kvAgg.p50 ?? null,
            kvCacheUsageP99:     kvAgg.p99 ?? null,
            prefixCacheHitMean:  prefixAgg.mean ?? null,
            prefixCacheHitP50:   prefixAgg.p50 ?? null,
            prefixCacheHitP99:   prefixAgg.p99 ?? null,
            eppKvMean:           eppKvAgg.mean ?? null,
            eppKvP50:            eppKvAgg.p50 ?? null,
            eppKvP99:            eppKvAgg.p99 ?? null,
            eppQueueMean:        eppQAgg.mean ?? null,
            eppQueueP50:         eppQAgg.p50 ?? null,
            eppQueueP99:         eppQAgg.p99 ?? null,
            eppRunningMean:      eppRunAgg.mean ?? null,
            numRequestsRunningMean: numRunAgg.mean ?? null,
            numRequestsWaitingMean: numWaitAgg.mean ?? null,
            numPreemptionsMean:  preemptAgg.mean ?? null,
            podStartupMeanS:     podStartup.mean ?? null,
            podStartupP50S:      podStartup.p50 ?? null,
            podStartupP99S:      podStartup.p99 ?? null,
        };

        const timeSeries = extractTimeSeries(obs);

        const hasAny = Object.values(obsValues).some(v => v !== null) || timeSeries !== null;
        if (hasAny) observability = { ...obsValues, timeSeries };
    }

    const sessionStats = extractSessionStats(doc);

    const warnings = detectMissingUnitWarnings(rawDoc);

    return {
        runLabel: deriveRunLabel(doc, filename),
        filename,
        runUid: doc.run?.uid || null,
        runEid: doc.run?.eid || null,
        runCid: doc.run?.cid || null,
        runPid: doc.run?.pid || null,
        timestamp: doc.run?.time?.start || null,
        tags: normalizeTags(doc.run?.keywords),
        stageIndex: doc.workload?.stage ?? load.stage ?? getOriginalStageIndex({ raw_report: doc, filename }),
        loadMetadata: doc.scenario?.load?.metadata || null,
        inference_tool: inferenceToolVal || null,
        inference_tool_version: inferenceToolVersionVal || null,
        benchmark_harness: harnessVal || null,
        benchmark_harness_version: harnessVersionVal || null,
        scenario,
        performance,
        observability,
        sessionStats,
        components,
        warnings,
        // The document as uploaded, not the parsed copy: parsing converts
        // latencies to ms, and re-queuing or submitting re-parses this, so the
        // parsed copy would multiply every latency by 1,000 again.
        rawReport: rawDoc,
    };
}

// Derived time series are large -- a 1-hour 8-pod report adds ~65% on top of the
// rawReport it was derived from -- and localStorage has a ~5MB budget shared by
// every persisted run. Drop them on the way out and rebuild them on the way in,
// so persistence costs nothing and a reloaded run still charts.
export function stripDerivedTimeSeries(runs) {
    if (!Array.isArray(runs)) return runs;
    return runs.map(run => ({
        ...run,
        stages: (run.stages || []).map(stage => {
            if (!stage?.observability?.timeSeries) return stage;
            const rest = { ...stage.observability };
            delete rest.timeSeries;
            return { ...stage, observability: rest };
        }),
    }));
}

export function rehydrateDerivedTimeSeries(runs) {
    if (!Array.isArray(runs)) return runs;
    return runs.map(run => ({
        ...run,
        stages: (run.stages || []).map(stage => {
            if (!stage?.observability || stage.observability.timeSeries) return stage;
            const obs = stage.rawReport?.results?.observability;
            const timeSeries = extractTimeSeries(obs);
            if (!timeSeries) return stage;
            return { ...stage, observability: { ...stage.observability, timeSeries } };
        }),
    }));
}

export function getOriginalStageIndex(entry) {
    if (!entry) return 0;
    
    const raw = entry.raw_report || entry.rawReport || entry;
    if (raw?.workload?.stage !== undefined && raw?.workload?.stage !== null) {
        const num = Number(raw.workload.stage);
        if (!isNaN(num)) return num;
    }
    if (raw?.stageIndex !== undefined && raw?.stageIndex !== null) {
        const num = Number(raw.stageIndex);
        if (!isNaN(num)) return num;
    }
    const strToMatch = (entry.filename || entry.run_uid || '').split('/').pop();
    const match = strToMatch.match(/stage[_-]?(\d+)/i);
    if (match) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num)) return num;
    }
    return 0;
}

/**
 * Compares two stage entries by original BRV02 stage number or filename.
 */
export function compareOriginalStageOrder(a, b) {
    const filenameA = a.filename || a.run_uid || '';
    const filenameB = b.filename || b.run_uid || '';
    const slashIdxA = filenameA.indexOf('/');
    const slashIdxB = filenameB.indexOf('/');
    const dirA = slashIdxA !== -1 ? filenameA.slice(0, slashIdxA) : '';
    const dirB = slashIdxB !== -1 ? filenameB.slice(0, slashIdxB) : '';
    if (dirA !== dirB) {
        const dirCmp = dirA.localeCompare(dirB, undefined, { numeric: true, sensitivity: 'base' });
        if (dirCmp !== 0) return dirCmp;
    }
    const idxA = getOriginalStageIndex(a);
    const idxB = getOriginalStageIndex(b);
    if (idxA !== idxB) {
        return idxA - idxB;
    }
    return filenameA.localeCompare(filenameB, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Compares two stage entries respecting prism_stage_index first, then original stage number or filename.
 */
export function compareStageOrder(a, b) {
    const idxA = a?.prism_stage_index !== undefined && a?.prism_stage_index !== null ? Number(a.prism_stage_index) : null;
    const idxB = b?.prism_stage_index !== undefined && b?.prism_stage_index !== null ? Number(b.prism_stage_index) : null;
    if (idxA !== null && idxB !== null && !isNaN(idxA) && !isNaN(idxB)) {
        return idxA - idxB;
    }
    return compareOriginalStageOrder(a, b);
}

// Collapse casing so filter options and predicates agree by construction.
export function normalizeTags(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const t of raw) {
        if (typeof t !== 'string') continue;
        const tag = t.trim().toLowerCase();
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
    }
    return out;
}

/**
 * Parse and sanitize reviewer handles from a comma/whitespace-delimited string or string array.
 * Strips leading '@', trims, drops empty entries, and deduplicates case-insensitively while preserving casing.
 */
export function normalizeReviewers(raw) {
    if (raw === null || raw === undefined) return [];
    const tokens = Array.isArray(raw)
        ? raw.flatMap(item => (typeof item === 'string' ? item.split(/[,;\s]+/) : []))
        : (typeof raw === 'string' ? raw.split(/[,;\s]+/) : []);
    const seen = new Set();
    const out = [];
    for (const token of tokens) {
        const cleaned = token.trim().replace(/^@+/, '').trim();
        if (!cleaned) continue;
        const key = cleaned.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(cleaned);
    }
    return out;
}

/**
 * Merge an array of stage records into grouped runs.
 */
export const canonicalStringify = (obj) => {
    if (obj === null || obj === undefined) return '';
    if (typeof obj !== 'object') return JSON.stringify(obj);
    if (Array.isArray(obj)) return '[' + obj.map(canonicalStringify).join(',') + ']';
    const keys = Object.keys(obj).sort();
    return '{' + keys.map(k => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',') + '}';
};

export function forwardBundleMetadata(stage, payload) {
    if (!stage || !payload) return stage;
    stage.payload = payload;
    if (payload.runId) stage.runId = payload.runId;
    if (payload.runLabel) stage.runLabel = payload.runLabel;
    if (payload.model_name && (!stage.model_name || stage.model_name === 'Unknown' || stage.model_name === 'Custom Model')) {
        stage.model_name = payload.model_name;
    }
    if (payload.hardware) {
        stage.hardware = payload.hardware;
        if (payload.hardware.accelerator_count !== undefined && payload.hardware.accelerator_count !== null) {
            stage.accelerator_count = payload.hardware.accelerator_count;
        }
    }
    if (payload.github_author) stage.github_author = payload.github_author;
    if (Array.isArray(payload.requested_reviewers) && payload.requested_reviewers.length > 0) {
        stage.requested_reviewers = normalizeReviewers(payload.requested_reviewers);
    }
    if (payload.forked_from) stage.forked_from = payload.forked_from;
    if (payload.well_lit_path !== undefined) {
        stage.well_lit_path = payload.well_lit_path;
        stage.wellLitPath = payload.well_lit_path;
    }
    if (payload.submission_state) stage.submission_state = payload.submission_state;
    if (payload.submitted_at) stage.submitted_at = payload.submitted_at;
    if (payload.approved_at) stage.approved_at = payload.approved_at;
    if (payload.inference_tool !== undefined && payload.inference_tool !== null) stage.inference_tool = payload.inference_tool;
    if (payload.inference_tool_version !== undefined && payload.inference_tool_version !== null) stage.inference_tool_version = payload.inference_tool_version;
    if (payload.benchmark_harness !== undefined && payload.benchmark_harness !== null) stage.benchmark_harness = payload.benchmark_harness;
    if (payload.benchmark_harness_version !== undefined && payload.benchmark_harness_version !== null) stage.benchmark_harness_version = payload.benchmark_harness_version;
    if (payload.other_tools) stage.other_tools = payload.other_tools;
    if (payload.tags) stage.tags = normalizeTags(payload.tags);
    if (payload.manifests) stage.manifests = payload.manifests;
    if (payload.evidence) stage.evidence = payload.evidence;
    if (payload.run_metadata) stage.run_metadata = payload.run_metadata;
    if (payload.experiment_id !== undefined) stage.experiment_id = payload.experiment_id;
    if (payload.experiment_label !== undefined) stage.experiment_label = payload.experiment_label;
    if (payload.baseline_run_id !== undefined) stage.baseline_run_id = payload.baseline_run_id;
    if (payload.dco_signoff !== undefined) stage.dco_signoff = payload.dco_signoff;
    if (payload.agent_provenance !== undefined) stage.agent_provenance = payload.agent_provenance;
    if (payload.pii_scrub_summary !== undefined) stage.pii_scrub_summary = payload.pii_scrub_summary;
    if (payload.metadata) {
        stage.metadata = {
            ...(stage.metadata || {}),
            ...payload.metadata
        };
    }
    return stage;
}

export const LEGACY_EMPTY_RUN_EID = '1b4db7eb-4057-5ddf-91e0-36dec72071f5';

export function isValidRunEid(eid) {
    if (!eid || typeof eid !== 'string') return false;
    const trimmed = eid.trim();
    return trimmed !== '' && trimmed.toLowerCase() !== 'unknown' && trimmed !== LEGACY_EMPTY_RUN_EID;
}

export function groupStandaloneBRV02Stages(standaloneReportFiles, getFilePath = (f) => (f && (f.webkitRelativePath || f.name)) || '', makeId = uuidv4) {
    const groups = [];
    for (const item of standaloneReportFiles) {
        if (item.validation?.format === 'brv02') {
            const parsedStage = item.parsedStage !== undefined
                ? item.parsedStage
                : parseReportV02(item.content, getFilePath(item.file));
            if (!parsedStage) {
                const tempId = makeId();
                groups.push({
                    id: tempId,
                    dirKey: `staged-${tempId}`,
                    name: '',
                    runEid: null,
                    files: [item.file],
                    parsedStages: [{ file: item.file, content: item.content, validation: item.validation }]
                });
                continue;
            }

            const validEid = isValidRunEid(parsedStage.runEid) ? parsedStage.runEid.trim() : null;
            let targetGroup = null;
            if (validEid) {
                targetGroup = groups.find(g => g.runEid === validEid);
            }

            if (targetGroup) {
                targetGroup.files.push(item.file);
                targetGroup.parsedStages.push({ file: item.file, content: item.content, validation: item.validation });
            } else {
                const tempId = makeId();
                groups.push({
                    id: tempId,
                    dirKey: validEid || `staged-${tempId}`,
                    name: parsedStage.runLabel || '',
                    runEid: validEid,
                    files: [item.file],
                    parsedStages: [{ file: item.file, content: item.content, validation: item.validation }]
                });
            }
        } else {
            // inference-perf standalone file
            const tempId = makeId();
            const baseName = (item.file?.name || '').replace(/\.(ya?ml|json)$/i, '');
            groups.push({
                id: tempId,
                dirKey: `staged-${tempId}`,
                name: baseName,
                runEid: null,
                files: [item.file],
                parsedStages: [{ file: item.file, content: item.content, validation: item.validation }]
            });
        }
    }
    return groups;
}

export function mergeStagedBundlesByRunEid(existingBundles, newBundles) {
    const combined = (existingBundles || []).map(b => ({
        ...b,
        stageFiles: [...(b.stageFiles || [])],
        payload: b.payload ? {
            ...b.payload,
            entries: [...(b.payload.entries || [])]
        } : b.payload,
        validation: b.validation ? {
            ...b.validation,
            entries: [...(b.validation.entries || [])],
            errors: [...(b.validation.errors || [])],
            warnings: [...(b.validation.warnings || [])]
        } : b.validation
    }));

    for (const newBundle of (newBundles || [])) {
        const validEid = isValidRunEid(newBundle.runEid) ? newBundle.runEid.trim() : null;
        let targetBundle = null;
        if (validEid && !newBundle.isDirUpload) {
            targetBundle = combined.find(b => !b.isDirUpload && isValidRunEid(b.runEid) && b.runEid.trim() === validEid);
        }

        if (targetBundle) {
            const existingFilenames = new Set(targetBundle.stageFiles.map(sf => sf.file?.name || sf.filename));
            for (const sf of (newBundle.stageFiles || [])) {
                const fname = sf.file?.name || sf.filename;
                if (!existingFilenames.has(fname)) {
                    targetBundle.stageFiles.push(sf);
                    existingFilenames.add(fname);
                }
            }

            if (targetBundle.payload && newBundle.payload) {
                const existingEntryNames = new Set((targetBundle.payload.entries || []).map(e => e.filename));
                for (const entry of (newBundle.payload.entries || [])) {
                    if (!existingEntryNames.has(entry.filename)) {
                        targetBundle.payload.entries.push(entry);
                        existingEntryNames.add(entry.filename);
                    }
                }
                targetBundle.payload.entries.sort(compareOriginalStageOrder);
                targetBundle.payload.entries.forEach((entry, idx) => {
                    entry.prism_stage_index = idx;
                });
            }

            if (targetBundle.validation && newBundle.validation) {
                targetBundle.validation.entries.push(...(newBundle.validation.entries || []));
                targetBundle.validation.errors = [...new Set([...targetBundle.validation.errors, ...(newBundle.validation.errors || [])])];
                targetBundle.validation.warnings = [...new Set([...targetBundle.validation.warnings, ...(newBundle.validation.warnings || [])])];
            }
        } else {
            combined.push(newBundle);
        }
    }

    combined.sort((a, b) => {
        return (a.dirKey || '').localeCompare(b.dirKey || '', undefined, { numeric: true, sensitivity: 'base' });
    });

    return combined;
}

export function groupStagesIntoRuns(stageRecords) {
    const runsList = [];

    for (const record of stageRecords) {
        // 1. Find an existing run that has the same explicit runId
        let targetRun = null;
        if (record.runId) {
            targetRun = runsList.find(run => run.runId === record.runId);
        }

        // 2. Directory-based fallback: if runId is missing and filename has a directory prefix
        if (!targetRun && !record.runId && record.filename && record.filename.includes('/')) {
            const dirPrefix = record.filename.slice(0, record.filename.lastIndexOf('/'));
            targetRun = runsList.find(run => {
                if (isPristineScannedRun(run)) return false;
                return run.stages.some(s => {
                    if (!s.filename || !s.filename.includes('/')) return false;
                    return s.filename.slice(0, s.filename.lastIndexOf('/')) === dirPrefix;
                });
            });
        }

        // 3. Coalescing fallback: group by valid runEid (only if runId is missing).
        // Scanned runs are excluded: a report on disk and an upload can share an eid,
        // and fusing them would put the upload under a run the next scan
        // rebuilds from disk, destroying it.
        if (!targetRun && !record.runId && isValidRunEid(record.runEid)) {
            const validEid = record.runEid.trim();
            targetRun = runsList.find(run => {
                if (isPristineScannedRun(run)) return false;
                return run.stages.some(s => isValidRunEid(s.runEid) && s.runEid.trim() === validEid);
            });
        }

        if (!targetRun) {
            targetRun = {
                runId: record.runId || uuidv4(),
                runEid: isValidRunEid(record.runEid) ? record.runEid.trim() : null,
                runLabel: record.runLabel || "",
                stages: [],
                model_name: record.model_name || null,
                hardware: record.hardware || null,
                accelerator_count: record.accelerator_count || record.hardware?.accelerator_count || null,
                config: record.config || null,
                summary: record.summary || null,
                wellLitPath: record.wellLitPath || record.well_lit_path || null,
                well_lit_path: record.well_lit_path || record.wellLitPath || null,
                manifests: record.manifests || null,
                evidence: record.evidence || null,
                run_metadata: record.run_metadata || null,
                metadata: record.metadata || null,
                inference_tool: record.inference_tool || null,
                inference_tool_version: record.inference_tool_version || null,
                benchmark_harness: record.benchmark_harness || null,
                benchmark_harness_version: record.benchmark_harness_version || null,
                other_tools: record.other_tools || null,
                payload: record.payload || null,
                bundle: record.bundle || null,
                forked_from: record.forked_from || record.payload?.forked_from || null,
                github_author: record.github_author || record.payload?.github_author || null,
                requested_reviewers: record.requested_reviewers || record.payload?.requested_reviewers || null,
                experiment_id: record.experiment_id || record.payload?.experiment_id || null,
                experiment_label: record.experiment_label || record.payload?.experiment_label || null,
                baseline_run_id: record.baseline_run_id || record.payload?.baseline_run_id || null,
                dco_signoff: record.dco_signoff || record.payload?.dco_signoff || null,
                agent_provenance: record.agent_provenance || record.payload?.agent_provenance || null,
                pii_scrub_summary: record.pii_scrub_summary || record.payload?.pii_scrub_summary || null,
                targetDashboards: record.targetDashboards || [],
                origin: record.origin || null
            };
            runsList.push(targetRun);
        }

        // Ensure the stage has the same runId as the group it joined
        record.runId = targetRun.runId;
        targetRun.stages.push(record);
        
        if (!targetRun.runEid && isValidRunEid(record.runEid)) targetRun.runEid = record.runEid.trim();
        
        if (!targetRun.model_name && record.model_name) targetRun.model_name = record.model_name;
        if (!targetRun.hardware && record.hardware) targetRun.hardware = record.hardware;
        if (!targetRun.accelerator_count && (record.accelerator_count || record.hardware?.accelerator_count)) {
            targetRun.accelerator_count = record.accelerator_count || record.hardware?.accelerator_count;
        }
        if (!targetRun.config && record.config) targetRun.config = record.config;
        if (!targetRun.summary && record.summary) targetRun.summary = record.summary;
        if (!targetRun.wellLitPath && (record.wellLitPath || record.well_lit_path)) targetRun.wellLitPath = record.wellLitPath || record.well_lit_path;
        if (!targetRun.well_lit_path && (record.well_lit_path || record.wellLitPath)) targetRun.well_lit_path = record.well_lit_path || record.wellLitPath;
        if (!targetRun.manifests && record.manifests) targetRun.manifests = record.manifests;
        if (!targetRun.evidence && record.evidence) targetRun.evidence = record.evidence;
        if (!targetRun.run_metadata && record.run_metadata) targetRun.run_metadata = record.run_metadata;
        if (!targetRun.metadata && record.metadata) targetRun.metadata = record.metadata;
        if (!targetRun.inference_tool && record.inference_tool) targetRun.inference_tool = record.inference_tool;
        if (!targetRun.inference_tool_version && record.inference_tool_version) targetRun.inference_tool_version = record.inference_tool_version;
        if (!targetRun.benchmark_harness && record.benchmark_harness) targetRun.benchmark_harness = record.benchmark_harness;
        if (!targetRun.benchmark_harness_version && record.benchmark_harness_version) targetRun.benchmark_harness_version = record.benchmark_harness_version;
        if (!targetRun.other_tools && record.other_tools) targetRun.other_tools = record.other_tools;
        if (!targetRun.payload && record.payload) targetRun.payload = record.payload;
        if (!targetRun.bundle && record.bundle) targetRun.bundle = record.bundle;
        if (!targetRun.forked_from && (record.forked_from || record.payload?.forked_from)) targetRun.forked_from = record.forked_from || record.payload?.forked_from;
        if (!targetRun.github_author && (record.github_author || record.payload?.github_author)) targetRun.github_author = record.github_author || record.payload?.github_author;
        if (!targetRun.requested_reviewers && (record.requested_reviewers || record.payload?.requested_reviewers)) {
            targetRun.requested_reviewers = record.requested_reviewers || record.payload?.requested_reviewers;
        }
        if (!targetRun.experiment_id && (record.experiment_id || record.payload?.experiment_id)) {
            targetRun.experiment_id = record.experiment_id || record.payload?.experiment_id;
        }
        if (!targetRun.experiment_label && (record.experiment_label || record.payload?.experiment_label)) {
            targetRun.experiment_label = record.experiment_label || record.payload?.experiment_label;
        }
        if (!targetRun.baseline_run_id && (record.baseline_run_id || record.payload?.baseline_run_id)) {
            targetRun.baseline_run_id = record.baseline_run_id || record.payload?.baseline_run_id;
        }
        if (!targetRun.dco_signoff && (record.dco_signoff || record.payload?.dco_signoff)) {
            targetRun.dco_signoff = record.dco_signoff || record.payload?.dco_signoff;
        }
        if (!targetRun.agent_provenance && (record.agent_provenance || record.payload?.agent_provenance)) {
            targetRun.agent_provenance = record.agent_provenance || record.payload?.agent_provenance;
        }
        if (!targetRun.pii_scrub_summary && (record.pii_scrub_summary || record.payload?.pii_scrub_summary)) {
            targetRun.pii_scrub_summary = record.pii_scrub_summary || record.payload?.pii_scrub_summary;
        }
        if (!targetRun.targetDashboards && record.targetDashboards) targetRun.targetDashboards = record.targetDashboards;
        if (!targetRun.origin && record.origin) targetRun.origin = record.origin;
    }
    
    // Sort stages within each run respecting prism_stage_index then original stage index
    for (const run of runsList) {
        run.stages.sort(compareStageOrder);
    }

    // Propagate all run-level metadata to every child stage
    for (const run of runsList) {
        let uniqueLabel = run.runLabel || "";
        run.runLabel = uniqueLabel;
        
        for (const stage of run.stages) {
            stage.runLabel = uniqueLabel;
            stage.runId = run.runId;
            if (!stage.model_name && run.model_name) stage.model_name = run.model_name;
            if (!stage.hardware && run.hardware) stage.hardware = run.hardware;
            if (!stage.accelerator_count && (run.accelerator_count || run.hardware?.accelerator_count)) {
                stage.accelerator_count = run.accelerator_count || run.hardware?.accelerator_count;
            }
            if (!stage.payload && run.payload) stage.payload = run.payload;
            if (!stage.bundle && run.bundle) stage.bundle = run.bundle;
            if (!stage.well_lit_path && (run.well_lit_path || run.wellLitPath)) {
                stage.well_lit_path = run.well_lit_path || run.wellLitPath;
                stage.wellLitPath = run.well_lit_path || run.wellLitPath;
            }
            if (!stage.inference_tool && run.inference_tool) stage.inference_tool = run.inference_tool;
            if (!stage.inference_tool_version && run.inference_tool_version) stage.inference_tool_version = run.inference_tool_version;
            if (!stage.benchmark_harness && run.benchmark_harness) stage.benchmark_harness = run.benchmark_harness;
            if (!stage.benchmark_harness_version && run.benchmark_harness_version) stage.benchmark_harness_version = run.benchmark_harness_version;
            if (!stage.other_tools && run.other_tools) stage.other_tools = run.other_tools;
            if (!stage.manifests && run.manifests) stage.manifests = run.manifests;
            if (!stage.evidence && run.evidence) stage.evidence = run.evidence;
            if (!stage.run_metadata && run.run_metadata) stage.run_metadata = run.run_metadata;
            if (!stage.forked_from && run.forked_from) stage.forked_from = run.forked_from;
            if (!stage.github_author && run.github_author) stage.github_author = run.github_author;
            if (!stage.requested_reviewers && run.requested_reviewers) stage.requested_reviewers = run.requested_reviewers;
            if (!stage.experiment_id && run.experiment_id) stage.experiment_id = run.experiment_id;
            if (!stage.experiment_label && run.experiment_label) stage.experiment_label = run.experiment_label;
            if (!stage.baseline_run_id && run.baseline_run_id) stage.baseline_run_id = run.baseline_run_id;
            if (!stage.dco_signoff && run.dco_signoff) stage.dco_signoff = run.dco_signoff;
            if (!stage.agent_provenance && run.agent_provenance) stage.agent_provenance = run.agent_provenance;
            if (!stage.pii_scrub_summary && run.pii_scrub_summary) stage.pii_scrub_summary = run.pii_scrub_summary;
            if (run.metadata) {
                stage.metadata = { ...(stage.metadata || {}), ...run.metadata };
            }
        }
    }

    return runsList;
}

/**
 * True when a run is still backed by a file in the scanned directory.
 *
 * Keyed on stage filenames because only they survive an edit's re-parse. A null
 * scannedFilenames means no scan succeeded, which is not a scan that found
 * nothing — neither caller may act on it.
 */
export function isFileBackedRun(run, scannedFilenames) {
    if (!scannedFilenames) return false;
    const prefix = run?.runId ? `${run.runId}/` : '';
    return (run?.stages || []).some(stage => {
        const filename = stage.filename || '';
        if (scannedFilenames.has(filename)) return true;
        return prefix && filename.startsWith(prefix)
            && scannedFilenames.has(filename.slice(prefix.length));
    });
}

/**
 * True for a run the scanner produced and nothing has since edited, i.e. one the
 * next scan may safely rebuild from disk.
 *
 * Requires both marks. Grouping by load metadata can fuse an upload into a
 * scanned run and spread origin to it, but never the local: runId.
 */
export function isPristineScannedRun(run) {
    return run?.origin === 'local-scan' && !!run?.runId?.startsWith('local:');
}

/**
 * Convert a parsed stage record into a Prism normalized entry suitable for
 * the main dashboard scatter chart.
 */
export function stageToEntry(stage) {
    const { scenario, performance, runId, timestamp, components, config } = stage;
    const rootHardware = stage.hardware || stage.payload?.hardware || stage.bundle?.payload?.hardware || stage.rootHardware || null;
    const rootModelName = stage.model_name || stage.payload?.model_name || stage.bundle?.payload?.model_name || null;

    let modelName = scenario.model;
    if ((!modelName || modelName === 'Unknown') && rootModelName) {
        modelName = rootModelName;
    }
    modelName = normalizeModelName(modelName);

    let hardware = scenario.hardware;
    const effectiveHardwareName = typeof rootHardware === 'string'
        ? rootHardware
        : (rootHardware?.hardware_name || null);

    if ((!hardware || hardware === 'Unknown' || hardware === 'TPU' || hardware === 'GPU') && effectiveHardwareName) {
        hardware = effectiveHardwareName;
    }
    
    // Fallback to config if needed
    if ((!hardware || hardware === 'Unknown' || hardware === 'TPU' || hardware === 'GPU') && config) {
        const accBackend = config.kustomize?.acceleratorBackend;
        let inferredHw = null;
        if (accBackend) {
            const match = accBackend.match(/^(tpu-v\d+|h100|a100|l40s|l40|l4)/i);
            if (match) {
                const accel = match[1].toLowerCase();
                if (accel.includes('v6')) inferredHw = 'TPU v6e';
                else if (accel.includes('v7')) inferredHw = 'TPU v7';
                else if (accel.includes('v5')) inferredHw = 'TPU v5e';
                else if (accel.includes('h100')) inferredHw = 'H100';
                else if (accel.includes('a100')) inferredHw = 'A100';
                else if (accel.includes('l40s')) inferredHw = 'L40S';
                else if (accel.includes('l40')) inferredHw = 'L40';
                else if (accel.includes('l4')) inferredHw = 'L4';
            }
        }
        if (!inferredHw) {
            const stdType = config.standalone?.acceleratorType?.labelValue || config.prefill?.acceleratorType?.labelValue;
            if (stdType) {
                const match = stdType.match(/(h100|a100|l40s|l40|l4|tpu-v\d+)/i);
                if (match) {
                    const accel = match[1].toLowerCase();
                    if (accel.includes('v6')) inferredHw = 'TPU v6e';
                    else if (accel.includes('v7')) inferredHw = 'TPU v7';
                    else if (accel.includes('v5')) inferredHw = 'TPU v5e';
                    else if (accel.includes('h100')) inferredHw = 'H100';
                    else if (accel.includes('a100')) inferredHw = 'A100';
                    else if (accel.includes('l40s')) inferredHw = 'L40S';
                    else if (accel.includes('l40')) inferredHw = 'L40';
                    else if (accel.includes('l4')) inferredHw = 'L4';
                }
            }
        }
        if (inferredHw) {
            hardware = inferredHw;
        }
    }

    let acceleratorCount = 1;
    const explicitCountCandidates = [
        stage.accelerator_count,
        rootHardware?.accelerator_count,
        stage.payload?.hardware?.accelerator_count,
        stage.bundle?.payload?.hardware?.accelerator_count,
        stage.metadata?.accelerator_count,
        scenario.acceleratorCount,
        extractAcceleratorCount(scenario.hardware),
        extractAcceleratorCount(effectiveHardwareName),
        extractAcceleratorCount(hardware)
    ];
    for (const c of explicitCountCandidates) {
        if (typeof c === 'number' && c > 1) {
            acceleratorCount = c;
            break;
        }
    }
    if (acceleratorCount === 1) {
        for (const c of explicitCountCandidates) {
            if (typeof c === 'number' && c > 0) {
                acceleratorCount = c;
                break;
            }
        }
    }

    hardware = normalizeHardware(hardware);
    const ts = timestamp || new Date().toISOString();
    const outputTokenRate = performance.outputTokenRate ?? null;
    const reportedInputTokenRate = performance.inputTokenRate ?? null;
    const reportedTotalTokenRate = performance.totalTokenRate ?? null;
    const inputTokenRate = reportedInputTokenRate ?? (
        reportedTotalTokenRate !== null &&
        outputTokenRate !== null &&
        reportedTotalTokenRate >= outputTokenRate
            ? reportedTotalTokenRate - outputTokenRate
            : null
    );
    const totalTokenRate = reportedTotalTokenRate ?? (
        inputTokenRate !== null && outputTokenRate !== null
            ? inputTokenRate + outputTokenRate
            : null
    );
    const throughput = outputTokenRate;
    const latency    = {
        mean: performance.e2eMean ?? null,
        p50: performance.e2eP50 ?? null,
        p99: performance.e2eP99 ?? null,
    };
    const ttft       = {
        mean: performance.ttftMean ?? null,
        p50: performance.ttftP50 ?? null,
        p99: performance.ttftP99 ?? null,
    };

    const harness = scenario.harness && scenario.harness !== 'unknown' ? scenario.harness : '';
    const harnessVersion = scenario.harnessVersion && scenario.harnessVersion !== 'unknown' && scenario.harnessVersion !== '//:' ? scenario.harnessVersion : null;
    const scenarioInferenceTool = scenario.inferenceTool && scenario.inferenceTool !== 'unknown' && scenario.inferenceTool !== 'service' ? scenario.inferenceTool : '';
    const scenarioInferenceToolVersion = scenario.inferenceToolVersion && scenario.inferenceToolVersion !== 'unknown' && scenario.inferenceToolVersion !== '//:' ? scenario.inferenceToolVersion : null;

    // normalizeModelName strips the bracketed part from model_name, so without this
    // the description never reaches a label.
    const variant = stage.runLabel || '';

    const tags = normalizeTags(
        stage.tags || stage.payload?.tags || stage.metadata?.tags || stage.payload?.metadata?.tags
    );

    const topology = scenario.topology || (stage.rawReport?.scenario?.stack ? extractStackTopology(stage.rawReport.scenario.stack) : null);
    const isDisaggregated = topology?.mode === 'disaggregated';
    const isAggregated = topology?.mode === 'aggregated';

    return createEntry({
        payload: stage.payload || null,
        forked_from: stage.forked_from || stage.payload?.forked_from || null,
        run_id: stage.runId,
        runLabel: stage.runLabel || '',
        github_author: stage.github_author || stage.payload?.github_author || null,
        requested_reviewers: stage.requested_reviewers || stage.payload?.requested_reviewers || null,
        model: modelName,
        model_name: modelName,
        hardware: hardware,
        hardware_details: rootHardware || null,
        precision: '',
        backend: harness,
        isl: scenario.isl ?? null,
        osl: scenario.osl ?? null,
        timestamp: ts,
        throughput,
        latency,
        ttft,
        components: components || [],
        tags,
        well_lit_path: stage.well_lit_path || stage.wellLitPath || stage.payload?.well_lit_path || null,
        wellLitPath: stage.well_lit_path || stage.wellLitPath || stage.payload?.well_lit_path || null,
        inference_tool: stage.inference_tool || stage.payload?.inference_tool || scenarioInferenceTool || '',
        inference_tool_version: stage.inference_tool_version || stage.payload?.inference_tool_version || scenarioInferenceToolVersion || null,
        benchmark_harness: stage.benchmark_harness || stage.payload?.benchmark_harness || harness,
        benchmark_harness_version: stage.benchmark_harness_version || stage.payload?.benchmark_harness_version || harnessVersion || null,
        other_tools: stage.other_tools || stage.payload?.other_tools || null,
        manifests: stage.manifests || stage.payload?.manifests || null,
        evidence: stage.evidence || stage.payload?.evidence || null,
        run_metadata: stage.run_metadata || stage.payload?.run_metadata || null,
        experiment_id: stage.experiment_id || stage.payload?.experiment_id || null,
        experiment_label: stage.experiment_label || stage.payload?.experiment_label || null,
        baseline_run_id: stage.baseline_run_id || stage.payload?.baseline_run_id || null,
        dco_signoff: stage.dco_signoff || stage.payload?.dco_signoff || null,
        agent_provenance: stage.agent_provenance || stage.payload?.agent_provenance || null,
        pii_scrub_summary: stage.pii_scrub_summary || stage.payload?.pii_scrub_summary || null,

        // Hoist key metrics to root for Chart compatibility
        ...(isDisaggregated ? {
            architecture: 'disaggregated',
            pd_ratio: topology.pdRatioColon || topology.pdRatio,
        } : isAggregated ? {
            architecture: 'aggregated',
            pd_ratio: 'Aggregated',
        } : {}),
        ...(topology?.summary ? { topology: topology.summary } : {}),
        time_per_output_token: performance.tpotMean ?? null,
        tpot: performance.tpotMean ?? null,
        ntpot: performance.ntpotMean ?? performance.tpotMean ?? null,
        itl: performance.itlMean ?? null,
        failures: performance.failures ?? null,
        total_requests: performance.totalRequests ?? null,
        accelerator_count: acceleratorCount,

        prism_stage_index: stage.prism_stage_index !== undefined && stage.prism_stage_index !== null
            ? stage.prism_stage_index
            : (stage.stageIndex !== undefined && stage.stageIndex !== null ? stage.stageIndex : null),
        stageIndex: stage.prism_stage_index !== undefined && stage.prism_stage_index !== null
            ? stage.prism_stage_index
            : (stage.stageIndex !== undefined && stage.stageIndex !== null ? stage.stageIndex : null),

        source: `brv02:${runId}`,
        source_info: {
            type: 'benchmark_report_v02',
            origin: 'brv02:' + (stage.runLabel || runId || 'local-upload'),
            file_identifier: stage.filename,
            experiment_id: stage.runEid,
            submission_state: stage.submission_state,
            submitted_at: stage.submitted_at,
            approved_at: stage.approved_at,
        },

        metadata: {
            ...(stage.metadata || {}),
            ...(stage.payload?.metadata || {}),
            model_name: modelName,
            backend: harness,
            hardware: hardware,
            accelerator_type: hardware,
            accelerator_count: acceleratorCount,
            precision: '',
            timestamp: ts,
            tp: scenario.tp || 1,
            architecture: isDisaggregated ? 'disaggregated' : (scenario.role || 'aggregate'),
            ...(topology ? { topology } : {}),
            ...(isDisaggregated ? {
                pd_ratio: topology.pdRatioColon || topology.pdRatio,
                ...(topology.prefillReplicas > 0 ? { prefill_node_count: topology.prefillReplicas } : {}),
                ...(topology.decodeReplicas > 0 ? { decode_node_count: topology.decodeReplicas } : {}),
                ...(topology.prefillTp !== null ? { prefill_tp: topology.prefillTp } : {}),
                ...(topology.decodeTp !== null ? { decode_tp: topology.decodeTp } : {}),
                ...(topology.roles?.length ? { roles: topology.roles } : {}),
            } : isAggregated ? {
                pd_ratio: 'Aggregated',
                ...(topology.replicas ? { node_count: topology.replicas } : {}),
            } : {}),
            components: components || [],
            tags,
            stage_index: stage.prism_stage_index !== undefined && stage.prism_stage_index !== null
                ? stage.prism_stage_index
                : (stage.stageIndex !== undefined && stage.stageIndex !== null ? stage.stageIndex : null),
            stage: stage.prism_stage_index !== undefined && stage.prism_stage_index !== null
                ? stage.prism_stage_index
                : (stage.stageIndex !== undefined && stage.stageIndex !== null ? stage.stageIndex : null),
            variant,
            configuration: scenario.configuration || '',
        },

        workload: {
            input_tokens: scenario.isl ?? null,
            output_tokens: scenario.osl ?? null,
            target_qps: scenario.rateQps ?? null,
            concurrency: scenario.concurrency ?? null,
            stage: stage.prism_stage_index !== undefined && stage.prism_stage_index !== null
                ? stage.prism_stage_index
                : (stage.stageIndex !== undefined && stage.stageIndex !== null ? stage.stageIndex : null),
        },

        metrics: {
            throughput: throughput ?? null,
            output_tput: outputTokenRate,
            input_tput: inputTokenRate,
            total_tput: totalTokenRate,
            request_rate: performance.requestRate ?? null,
            latency,
            ttft,
            tpot: performance.tpotMean ?? null,
            tpot_ms: performance.tpotMean ?? null,
            tpot_p50: performance.tpotP50 ?? null,
            tpot_p99: performance.tpotP99 ?? null,
            ntpot: performance.ntpotMean ?? performance.tpotMean ?? null,
            ntpot_ms: performance.ntpotMean ?? performance.tpotMean ?? null,
            ntpot_p50: performance.ntpotP50 ?? performance.tpotP50 ?? null,
            ntpot_p99: performance.ntpotP99 ?? performance.tpotP99 ?? null,
            itl: performance.itlMean ?? null,
            itl_ms: performance.itlMean ?? null,
            itl_p50: performance.itlP50 ?? null,
            itl_p99: performance.itlP99 ?? null,
            e2e_latency: performance.e2eMean ?? null,
            error_count: performance.failures ?? 0,
            requests_total: performance.totalRequests ?? null,
            requests_completed: performance.requestsCompleted ?? null,
            // Not error_count above: that one says 0 when the block is missing,
            // which would look like a measured zero.
            requests_failed: performance.failures ?? null,
            failures: performance.failures ?? null,
            total_requests: performance.totalRequests ?? null,
            observability: stage.observability || null,
            sessions: stage.sessionStats || null,
        },

        rawReport: stage.rawReport || null,
        _diagnostics: { msg: [...(stage.warnings || [])], raw_snapshot: {} },
    });
}

/**
 * Mutates/synchronizes metadata fields (model_name, hardware_name, runLabel, tags, inference_tool, inference_tool_version, benchmark_harness, benchmark_harness_version, accelerator_count) in a BRV02 raw_report.
 * Note: Stage numbers / uids are intentionally untouched.
 */
export function mutateRawReportMetadata(rawReport, {
    model_name,
    hardware_name,
    runLabel,
    tags,
    inference_tool,
    inference_tool_version,
    benchmark_harness,
    benchmark_harness_version,
    accelerator_count
} = {}) {
    if (!rawReport || typeof rawReport !== 'object') return rawReport;

    const newReport = normalizeReportUnits(rawReport);

    // 1. Update run description if provided
    if (runLabel) {
        if (!newReport.run) newReport.run = {};
        newReport.run.description = runLabel;
    }

    if (tags !== undefined && tags !== null) {
        if (!newReport.run) newReport.run = {};
        newReport.run.keywords = normalizeTags(tags);
    }

    if (model_name || hardware_name || (accelerator_count !== undefined && accelerator_count !== null)) {
        if (!newReport.scenario) newReport.scenario = {};
        if (!Array.isArray(newReport.scenario.stack) || newReport.scenario.stack.length === 0) {
            newReport.scenario.stack = [{ standardized: {} }];
        }
    }

    // 2. Update model name in scenario.stack and load.native
    if (model_name) {
        if (newReport.scenario) {
            if (Array.isArray(newReport.scenario.stack)) {
                newReport.scenario.stack.forEach(comp => {
                    if (comp.standardized) {
                        if (!comp.standardized.model) comp.standardized.model = {};
                        comp.standardized.model.name = model_name;
                    }
                });
            }
            if (newReport.scenario.load?.native?.config?.server) {
                newReport.scenario.load.native.config.server.model_name = model_name;
            }
        }
    }

    // 3. Update hardware name in scenario.stack
    if (hardware_name) {
        if (newReport.scenario && Array.isArray(newReport.scenario.stack)) {
            newReport.scenario.stack.forEach(comp => {
                if (comp.standardized) {
                    if (!comp.standardized.accelerator) comp.standardized.accelerator = {};
                    comp.standardized.accelerator.model = hardware_name;
                }
            });
        }
    }

    // 3b. Update accelerator count in scenario.stack
    if (accelerator_count !== undefined && accelerator_count !== null) {
        applyBRV02StackAcceleratorCount(newReport.scenario?.stack, accelerator_count);
    }

    // 4. Update inference_tool & version (serving stack) in scenario.stack
    if (inference_tool !== undefined || inference_tool_version !== undefined) {
        if (!newReport.scenario) newReport.scenario = {};
        if (!Array.isArray(newReport.scenario.stack) || newReport.scenario.stack.length === 0) {
            newReport.scenario.stack = [{ standardized: { kind: 'inference_engine' } }];
        }
        const primary = newReport.scenario.stack.find(comp => 
            comp.standardized?.kind === 'inference_engine' ||
            ['vllm', 'tgi', 'tensorrt', 'tensorrt_llm', 'sglang', 'ollama'].includes(String(comp.standardized?.tool || '').toLowerCase()) ||
            comp.standardized?.role === 'aggregate' ||
            comp.standardized?.role === 'decode' ||
            comp.standardized?.role === 'prefill'
        ) || newReport.scenario.stack[0];
        if (primary) {
            if (!primary.standardized) primary.standardized = {};
            if (inference_tool !== undefined) {
                primary.standardized.tool = inference_tool || '';
            }
            if (inference_tool_version !== undefined) {
                primary.standardized.tool_version = inference_tool_version || '';
            }
        }
    }

    // 5. Update benchmark_harness & version in scenario.load.standardized
    if (benchmark_harness !== undefined || benchmark_harness_version !== undefined) {
        if (!newReport.scenario) newReport.scenario = {};
        if (!newReport.scenario.load) newReport.scenario.load = {};
        if (!newReport.scenario.load.standardized) newReport.scenario.load.standardized = {};
        if (benchmark_harness !== undefined) {
            newReport.scenario.load.standardized.tool = benchmark_harness || '';
        }
        if (benchmark_harness_version !== undefined) {
            newReport.scenario.load.standardized.tool_version = benchmark_harness_version || '';
        }
    }

    return newReport;
}

/**
 * Combines parsed stage items into a canonical PrismResultPayload bundle while preserving
 * campaign grouping (#185), DCO sign-off, agent provenance, and PII scrub summary metadata.
 */
export function combineStagesToRunBundle(stages = [], existingBundle = {}) {
    const firstStage = stages[0] || {};
    const runId = existingBundle.runId || firstStage.runId || uuidv4();
    const runLabel = existingBundle.runLabel || firstStage.runLabel || 'Benchmark Run';
    const modelName = existingBundle.model_name || firstStage.model_name || firstStage.scenario?.model || 'Unknown';
    const hardwareName = existingBundle.hardware?.hardware_name
        || (typeof existingBundle.hardware === 'string' ? existingBundle.hardware : null)
        || firstStage.hardware?.hardware_name
        || (typeof firstStage.hardware === 'string' ? firstStage.hardware : null)
        || firstStage.scenario?.hardware
        || 'Unknown';
    const acceleratorCount = existingBundle.hardware?.accelerator_count
        ?? existingBundle.accelerator_count
        ?? firstStage.accelerator_count
        ?? firstStage.scenario?.acceleratorCount
        ?? 1;

    const entries = stages.map((stage, idx) => ({
        run_id: stage.run_id || stage.runId || uuidv4(),
        run_description: runLabel,
        filename: stage.filename || `benchmark_report_v0.2,_stage_${stage.prism_stage_index ?? stage.stageIndex ?? idx}_lifecycle_metrics.json.yaml`,
        prism_stage_index: stage.prism_stage_index ?? stage.stageIndex ?? idx,
        raw_report: stage.raw_report || stage.rawReport || stage
    }));

    return {
        runId,
        runLabel,
        model_name: modelName,
        hardware: {
            hardware_name: hardwareName,
            accelerator_count: Number(acceleratorCount) || 1
        },
        format: 'brv02',
        well_lit_path: existingBundle.well_lit_path ?? firstStage.well_lit_path ?? null,
        tags: existingBundle.tags ? normalizeTags(existingBundle.tags) : (firstStage.tags ? normalizeTags(firstStage.tags) : []),
        inference_tool: existingBundle.inference_tool ?? firstStage.inference_tool ?? null,
        inference_tool_version: existingBundle.inference_tool_version ?? firstStage.inference_tool_version ?? null,
        benchmark_harness: existingBundle.benchmark_harness ?? firstStage.benchmark_harness ?? null,
        benchmark_harness_version: existingBundle.benchmark_harness_version ?? firstStage.benchmark_harness_version ?? null,
        other_tools: existingBundle.other_tools ?? firstStage.other_tools ?? null,
        manifests: existingBundle.manifests ?? firstStage.manifests ?? null,
        evidence: existingBundle.evidence ?? firstStage.evidence ?? null,
        run_metadata: existingBundle.run_metadata ?? firstStage.run_metadata ?? null,
        metadata: existingBundle.metadata ?? firstStage.metadata ?? null,
        requested_reviewers: existingBundle.requested_reviewers ?? firstStage.requested_reviewers ?? null,
        experiment_id: existingBundle.experiment_id ?? firstStage.experiment_id ?? null,
        experiment_label: existingBundle.experiment_label ?? firstStage.experiment_label ?? null,
        baseline_run_id: existingBundle.baseline_run_id ?? firstStage.baseline_run_id ?? null,
        dco_signoff: existingBundle.dco_signoff ?? firstStage.dco_signoff ?? null,
        agent_provenance: existingBundle.agent_provenance ?? firstStage.agent_provenance ?? null,
        pii_scrub_summary: existingBundle.pii_scrub_summary ?? firstStage.pii_scrub_summary ?? null,
        entries
    };
}

