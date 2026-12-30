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

import { describe, expect, it } from 'vitest';
import {
    OPTIMIZATION_PATHS,
    WORKLOAD_CATALOG,
    formatCount,
    formatDistribution,
    formatDurationSeconds,
    formatLatencyMs,
    formatPercent,
    formatRatio,
    formatSloKey,
    formatTokens,
    loadLiveWorkloadCatalog,
    mergeWorkloadConfig,
    pathForOptimization,
    resetWorkloadCatalogCache,
    resolveWorkloadId,
} from './workloadCatalog';
import { isKnownView } from '../components/layout/navigation';

describe('workloadCatalog', () => {
    it('defines 7 unique workloads with valid metadata and Prism route targets', () => {
        expect(WORKLOAD_CATALOG).toHaveLength(7);
        const ids = new Set();
        const dirs = new Set();
        for (const w of WORKLOAD_CATALOG) {
            expect(w.id).toBeTruthy();
            expect(w.dir).toBeTruthy();
            expect(w.title).toBeTruthy();
            expect(w.description).toBeTruthy();
            expect(w.narrative).toBeTruthy();
            expect(w.githubUrl).toContain(`/workload-catalog/${w.dir}`);
            expect(w.datasets.length).toBeGreaterThan(0);
            expect(w.params.isl?.mean).toBeGreaterThan(0);
            expect(w.params.osl?.mean).toBeGreaterThan(0);
            expect(ids.has(w.id)).toBe(false);
            expect(dirs.has(w.dir)).toBe(false);
            ids.add(w.id);
            dirs.add(w.dir);
            for (const rel of w.relatedViews || []) {
                expect(isKnownView(rel.view)).toBe(true);
            }
        }
        for (const target of Object.values(OPTIMIZATION_PATHS)) {
            expect(isKnownView(target.view)).toBe(true);
        }
    });

    it('resolves canonical ids and legacy workload-catalog-app aliases', () => {
        expect(resolveWorkloadId('interactive-chat')).toBe('interactive-chat');
        expect(resolveWorkloadId('Interactive Chat')).toBe('interactive-chat');
        expect(resolveWorkloadId('reasoning')).toBe('reasoning');
        expect(resolveWorkloadId('deep-thinking')).toBe('reasoning');
        expect(resolveWorkloadId('batch-summarization')).toBe('batch-summarization-rag');
        expect(resolveWorkloadId('synthetic-data-generation')).toBe('batch-synthetic-data-generation');
        expect(resolveWorkloadId('agentic-trace-replay')).toBe('agentic-trace-replay');
        expect(resolveWorkloadId('unknown-workload')).toBeNull();
        expect(resolveWorkloadId('')).toBeNull();
        expect(resolveWorkloadId(null)).toBeNull();
    });

    it('maps optimization names case-insensitively', () => {
        expect(pathForOptimization('Prefix aware routing')?.view).toBe('inference-scheduling');
        expect(pathForOptimization('  KV Cache Offloading ')?.view).toBe('prefix-cache-offloading');
        expect(pathForOptimization('P/D disaggregation')?.view).toBe('pd-disaggregation');
        expect(pathForOptimization('Wide Expert Parallelism')).toBeNull();
    });

    it('merges a live synthetic config.json including SLOs and metadata', () => {
        const base = WORKLOAD_CATALOG.find((w) => w.id === 'interactive-chat');
        const merged = mergeWorkloadConfig(base, {
            input_sequence_length: { min: 100, mean: 5000, max: 20000, standard_deviation: 3000, distribution_type: 'log_normal' },
            output_sequence_length: { min: 20, mean: 400, max: 1200, standard_deviation: 200, distribution_type: 'normal' },
            input_sequence_length_per_turn: { min: 0, mean: 0, max: 0 },
            time_between_turns: { min: 1, mean: 30, max: 120, standard_deviation: 10, distribution_type: 'normal' },
            multi_turn: true,
            input_sequence_type_token_ratio: 0.4,
            metadata: {
                prefill_decode_ratio: 12.5,
                suitable_optimizations: ['Prefix aware routing'],
                slos: {
                    ttft_p99_ms: 800,
                    ttft_p99_ms_justification: 'Updated target.',
                },
            },
        });
        expect(merged.params.isl.mean).toBe(5000);
        expect(merged.params.islPerTurn).toBeNull();
        expect(merged.params.timeBetweenTurns.mean).toBe(30);
        expect(merged.prefillDecodeRatio).toBe(12.5);
        expect(merged.typeTokenRatio).toBe(0.4);
        expect(merged.suitableOptimizations).toEqual(['Prefix aware routing']);
        expect(merged.slos).toEqual([
            { key: 'ttft_p99_ms', metric: 'TTFT', percentile: 'P99', valueMs: 800, justification: 'Updated target.' },
        ]);
    });

    it('merges a live trace-replay config.json including agentic characteristics', () => {
        const base = WORKLOAD_CATALOG.find((w) => w.id === 'agentic-trace-replay');
        const merged = mergeWorkloadConfig(base, {
            input_sequence_length: { min: 0, mean: 50000.4, max: 3500000, standard_deviation: 140000 },
            number_of_turns: { min: 1, mean: 22.3, max: 300, standard_deviation: 23.4 },
            shared_prefix_tokens_per_call: { min: 0, mean: 45000, max: 3300000, standard_deviation: 130000 },
            metadata: {
                prefill_decode_ratio: 75.1,
                agentic_characteristics: {
                    avg_tool_calls_per_session: 21.0,
                    sessions_with_tool_calls_ratio: 0.7,
                    sessions_with_tool_definitions_ratio: 0.8,
                    tool_call_turn_ratio: 0.62,
                    tool_wait_call_ratio: 0.55,
                    shared_prefix_ratio: 0.93,
                    sessions_with_independent_calls_ratio: 0.08,
                },
            },
        });
        expect(merged.multiTurn).toBe(true);
        expect(merged.params.sharedPrefixTokens.mean).toBe(45000);
        expect(merged.agenticCharacteristics.sharedPrefixRatio).toBe(0.93);
    });

    it('falls back cleanly when live config fetch fails', async () => {
        resetWorkloadCatalogCache();
        const failingFetch = async () => {
            throw new Error('offline');
        };
        const res = await loadLiveWorkloadCatalog(failingFetch);
        expect(res.syncedCount).toBe(0);
        expect(res.workloads).toHaveLength(7);
    });

    it('formats display values cleanly', () => {
        expect(formatTokens(4000, { compact: true })).toBe('4k');
        expect(formatTokens(49141.36, { compact: true })).toBe('49k');
        expect(formatTokens(3403502, { compact: true })).toBe('3.4M');
        expect(formatTokens(49141.36)).toBe('49,141');
        expect(formatCount(21.88)).toBe('21.9');
        expect(formatCount(4.0)).toBe('4');
        expect(formatDurationSeconds(0.001)).toBe('1 ms');
        expect(formatDurationSeconds(45)).toBe('45s');
        expect(formatDurationSeconds(405.6)).toBe('6.8 min');
        expect(formatDurationSeconds(7200)).toBe('2 hr');
        expect(formatLatencyMs(50)).toBe('50 ms');
        expect(formatLatencyMs(1000)).toBe('1s');
        expect(formatLatencyMs(630000)).toBe('10.5 min');
        expect(formatRatio(376.47)).toBe('376x');
        expect(formatRatio(13.3)).toBe('13.3x');
        expect(formatRatio(0.125)).toBe('0.125x');
        expect(formatPercent(0.92)).toBe('92%');
        expect(formatPercent(0.659)).toBe('65.9%');
        expect(formatDistribution('log_normal')).toBe('Log Normal');
        expect(formatSloKey('ttft_p99_ms')).toEqual({ metric: 'TTFT', percentile: 'P99' });
    });
});
