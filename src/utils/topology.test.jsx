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

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import {
    extractStackTopology,
    resolveEntryTopology,
    splitTopologySummary,
    stripTopologyFromSeriesName,
} from './topology.js';
import { PointTooltip } from '../components/ResultsStore/CurveChart.jsx';
import { CustomChartTooltip } from '../components/common/CustomChartTooltip.jsx';

describe('topology helpers & tooltips', () => {
    it('splits topology summaries into mode line and detail line', () => {
        expect(splitTopologySummary('Disaggregated · 2P1D (P: TP4, D: TP8)')).toEqual({
            modeLabel: 'Disaggregated',
            detail: '2P1D (P: TP4, D: TP8)',
        });
        expect(splitTopologySummary('Aggregated · 4× TP4')).toEqual({
            modeLabel: 'Aggregated',
            detail: '4× TP4',
        });
        expect(splitTopologySummary('Aggregated')).toEqual({
            modeLabel: 'Aggregated',
            detail: null,
        });
        expect(splitTopologySummary(null)).toBeNull();
    });

    it('strips pure topology segments from tooltip titles while keeping non-topology setup names', () => {
        expect(stripTopologyFromSeriesName('Qwen3-32B · H100 ×16 · 1000/1000 · 1P-TP4 3D-TP4')).toBe(
            'Qwen3-32B · H100 ×16 · 1000/1000'
        );
        expect(stripTopologyFromSeriesName('Qwen3-32B · H100 ×8 · 1000/1000 · 2 TP4')).toBe(
            'Qwen3-32B · H100 ×8 · 1000/1000'
        );
        expect(stripTopologyFromSeriesName('Gemma-4-26B · TPU v6e ×8 · 1000/1000 · llm-d-KV-Events (2 TP4)')).toBe(
            'Gemma-4-26B · TPU v6e ×8 · 1000/1000 · llm-d-KV-Events'
        );
        expect(stripTopologyFromSeriesName('Qwen3-32B · H100 ×8 · 1000/1000 · standard-k8s')).toBe(
            'Qwen3-32B · H100 ×8 · 1000/1000 · standard-k8s'
        );
    });

    it('renders non-bold mode and topology lines under concurrency in Results Store PointTooltip without repeating topology in title', () => {
        const htmlWith = renderToStaticMarkup(
            <PointTooltip
                active
                xLabel="Output throughput (tok/s)"
                yLabel="TTFT p50 (ms)"
                payload={[
                    {
                        payload: {
                            seriesName: 'Qwen3-32B · H100 ×16 · 1000/1000 · 2P-TP4 1D-TP8',
                            conc: 32,
                            x: 2450,
                            y: 184,
                            color: '#1f77b4',
                            topology: 'Disaggregated · 2P1D (P: TP4, D: TP8)',
                        },
                    },
                ]}
            />
        );
        expect(htmlWith).toContain('>Qwen3-32B · H100 ×16 · 1000/1000</div>');
        expect(htmlWith).not.toContain('2P-TP4 1D-TP8');
        expect(htmlWith).toContain('<div>Concurrency 32</div><div>Disaggregated</div><div>2P1D (P: TP4, D: TP8)</div>');
        expect(htmlWith).not.toContain('Topology');

        const htmlWithout = renderToStaticMarkup(
            <PointTooltip
                active
                xLabel="Output throughput (tok/s)"
                yLabel="TTFT p50 (ms)"
                payload={[
                    {
                        payload: {
                            seriesName: 'Qwen3-32B · H100 ×8',
                            conc: 16,
                            x: 1500,
                            y: 220,
                            color: '#1f77b4',
                        },
                    },
                ]}
            />
        );
        expect(htmlWithout).toContain('<div>Concurrency 16</div>');
        expect(htmlWithout).not.toContain('Disaggregated');
        expect(htmlWithout).not.toContain('Aggregated');
    });

    it('renders non-bold disaggregated and aggregated topology lines in CustomChartTooltip', () => {
        const pdHtml = renderToStaticMarkup(
            <CustomChartTooltip
                active
                xLabel="TTFT (ms)"
                yLabel="Throughput (tok/s)"
                label={195}
                payload={[
                    {
                        color: '#1f77b4',
                        value: 2450,
                        payload: {
                            model_name: 'Qwen3-32B',
                            hardware: 'H100',
                            accelerator_count: 16,
                            architecture: 'disaggregated',
                            topology: 'Disaggregated · 2P1D (P: TP4, D: TP8)',
                            metadata: {
                                accelerator_count: 16,
                                prefill_node_count: 2,
                                decode_node_count: 1,
                                prefill_tp: 4,
                                decode_tp: 8,
                            },
                        },
                    },
                ]}
            />
        );
        expect(pdHtml).toContain('<div>Disaggregated</div><div>2P1D (P: TP4, D: TP8)</div>');
        expect(pdHtml).not.toContain('TPundefined');

        const aggHtml = renderToStaticMarkup(
            <CustomChartTooltip
                active
                xLabel="TTFT (ms)"
                yLabel="Throughput (tok/s)"
                label={210}
                payload={[
                    {
                        color: '#ff7f0e',
                        value: 1800,
                        payload: {
                            model_name: 'Qwen3-32B',
                            hardware: 'H100',
                            accelerator_count: 8,
                            architecture: 'aggregated',
                            pd_ratio: 'Aggregated',
                            configuration: '2 TP4',
                            metadata: { accelerator_count: 8 },
                        },
                    },
                ]}
            />
        );
        expect(aggHtml).toContain('<div>Aggregated</div><div>2× TP4</div>');
    });

    it('handles role: replica as aggregated and single decode-only without mislabelling', () => {
        const replicaStack = extractStackTopology([
            { standardized: { kind: 'inference_engine', role: 'replica', replicas: 8, tool: 'vllm' } },
        ]);
        expect(replicaStack.mode).toBe('aggregated');
        expect(replicaStack.summary).toBe('Aggregated · 8 replicas');

        const decodeOnly = extractStackTopology([
            { standardized: { role: 'decode', model: { name: 'gemma-4-31b-it' }, accelerator: { count: 1 } } },
        ]);
        expect(decodeOnly.mode).toBe('decode');
        expect(decodeOnly.summary).toBeNull();
        expect(resolveEntryTopology({ metadata: { topology: decodeOnly, architecture: 'decode' } })).toBeNull();
    });
});
