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

import { useState } from 'react';
import { defaultLatency } from './CurveChart';
import { availableMetrics, defaultStat, seriesPoints } from './catalog';

const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Normalizes a StoredResult.sweep point (`{ lat: { ttft: { p50, mean, p99 } }, ... }`)
 * into the flat keys expected by `availableMetrics` / `seriesPoints`.
 */
export function normalizeSweepPoint(p, fallbackChips = null) {
    if (!p) return null;
    const chips = finiteNum(p.chips) ?? finiteNum(fallbackChips);
    const output = finiteNum(p.output);
    const total = finiteNum(p.total);
    const out = {
        ...p,
        output,
        total,
        outputPerChip: finiteNum(p.outputPerChip) ?? (output != null && chips ? output / chips : null),
        totalPerChip: finiteNum(p.totalPerChip) ?? (total != null && chips ? total / chips : null),
    };
    for (const metric of ['ttft', 'tpot', 'e2e', 'itl']) {
        const grp = p.lat?.[metric];
        if (p[`${metric}Mean`] == null && grp?.mean != null) out[`${metric}Mean`] = grp.mean;
        if (p[`${metric}P50`] == null && grp?.p50 != null) out[`${metric}P50`] = grp.p50;
        if (p[`${metric}P99`] == null && grp?.p99 != null) out[`${metric}P99`] = grp.p99;
    }
    return out;
}

export function toChartSeries(seriesItems, view) {
    return (seriesItems || [])
        .map((s) => ({
            ...s,
            points: seriesPoints(s.points || [], view),
        }))
        .filter((s) => s.points.length > 0);
}

// What a throughput-vs-latency chart shows (latency metric, statistic,
// throughput) and what its MetricToggles offer.
//
// `pointLists` holds one list of points per series the chart is about. The
// defaults follow those: open on a metric they recorded, at P50 only when
// every one of them has it (else the mean), so one chart never puts a median
// next to a mean. `extraLists` (baselines, one list each) widen what the
// toggles offer and steer the statistic toward one everyone shares, but never
// flip the chart to something the main series lack. `initial` ({ latency,
// stat, throughput }) comes from a shared link; null fields follow the data.
export function useChartView(pointLists, { extraLists = [], initial = null } = {}) {
    const [picked, setPicked] = useState(() => ({
        latency: initial?.latency || null,
        stat: initial?.stat || null,
        throughput: initial?.throughput || null,
    }));
    const own = pointLists.flat();
    const available = availableMetrics(extraLists.length ? [...own, ...extraLists.flat()] : own);
    const latency = picked.latency ?? defaultLatency(availableMetrics(own));
    // A statistic picked for another metric falls back when this one lacks it.
    const stat = picked.stat && available.stats[latency]?.has(picked.stat) ? picked.stat : defaultStat(pointLists, latency, extraLists);
    return {
        latency,
        stat,
        throughput: picked.throughput ?? 'output',
        available,
        setLatency: (latency) => setPicked((p) => ({ ...p, latency })),
        setStat: (stat) => setPicked((p) => ({ ...p, stat })),
        setThroughput: (throughput) => setPicked((p) => ({ ...p, throughput })),
    };
}
