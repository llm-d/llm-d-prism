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

import { describe, it, expect, vi } from 'vitest';
import { createRegressionsStore } from './regressions.js';

function stubParseReport(content, filePath, metadataContent, jsonContent, planConfigContent) {
    return {
        filePath,
        content,
        metadata: metadataContent,
        duration: jsonContent?.benchmark_time_seconds ?? 0,
        config: planConfigContent,
    };
}

function createFakeGcs() {
    const objects = new Map();
    const listCalls = [];
    const getCalls = [];
    const notFoundCalls = [];
    const authHeaders = [];
    let failListsWith = null;
    const failListPrefix = new Map();
    const failGetsWith = new Map();
    let pageSize = 1000;
    let delayMs = 0;
    let active = 0;
    let maxActive = 0;
    let activeLists = 0;
    let maxActiveLists = 0;
    let canceledBodies = 0;

    const makeErrorBody = () => ({
        cancel: async () => { canceledBodies++; },
    });

    function put(name, body, generation = '1') {
        objects.set(name, { body, generation: String(generation) });
    }

    function del(name) {
        objects.delete(name);
    }

    async function fetchImpl(rawUrl, opts = {}) {
        if (opts.headers?.Authorization) authHeaders.push(opts.headers.Authorization);
        const signal = opts.signal;
        if (signal?.aborted) throw signal.reason ?? new Error('Aborted');

        const url = new URL(rawUrl);
        const match = url.pathname.match(/^\/storage\/v1\/b\/[^/]+\/o\/(.+)$/);
        const isList = !match;

        active++;
        if (active > maxActive) maxActive = active;
        if (isList) {
            activeLists++;
            if (activeLists > maxActiveLists) maxActiveLists = activeLists;
        }

        try {
            if (delayMs > 0) {
                await new Promise((resolve, reject) => {
                    const t = setTimeout(resolve, delayMs);
                    signal?.addEventListener('abort', () => {
                        clearTimeout(t);
                        reject(signal.reason ?? new Error('Aborted'));
                    }, { once: true });
                });
            }

            if (isList) {
                const prefix = url.searchParams.get('prefix') || '';
                const delimiter = url.searchParams.get('delimiter') || '';
                const pageToken = url.searchParams.get('pageToken') || '';
                listCalls.push({ prefix, delimiter, pageToken, fields: url.searchParams.get('fields') || '' });

                const status = failListPrefix.get(prefix) ?? failListsWith;
                if (status) {
                    return { ok: false, status, body: makeErrorBody(), json: async () => ({}) };
                }

                const items = [];
                const prefixSet = new Set();
                for (const name of [...objects.keys()].filter((n) => n.startsWith(prefix)).sort()) {
                    const rest = name.slice(prefix.length);
                    if (delimiter && rest.includes(delimiter)) {
                        prefixSet.add(prefix + rest.slice(0, rest.indexOf(delimiter) + delimiter.length));
                        continue;
                    }
                    items.push({ name, generation: objects.get(name).generation });
                }
                const allPrefixes = [...prefixSet].sort();
                const start = pageToken ? Number(pageToken) : 0;
                if (delimiter) {
                    const slice = allPrefixes.slice(start, start + pageSize);
                    const next = start + slice.length;
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            prefixes: slice,
                            items: start === 0 ? items : [],
                            nextPageToken: next < allPrefixes.length ? String(next) : undefined,
                        }),
                    };
                }
                const slice = items.slice(start, start + pageSize);
                const next = start + slice.length;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        items: slice,
                        nextPageToken: next < items.length ? String(next) : undefined,
                    }),
                };
            }

            const name = decodeURIComponent(match[1]);
            getCalls.push(name);
            const fault = failGetsWith.get(name);
            if (fault === 'throw') throw new Error(`network failure for ${name}`);
            if (typeof fault === 'number') {
                return { ok: false, status: fault, body: makeErrorBody(), text: async () => 'err' };
            }
            const entry = objects.get(name);
            if (!entry) {
                notFoundCalls.push(name);
                return { ok: false, status: 404, body: makeErrorBody(), text: async () => 'Not Found' };
            }
            return { ok: true, status: 200, text: async () => entry.body };
        } finally {
            active--;
            if (isList) activeLists--;
        }
    }

    return {
        put,
        del,
        listCalls,
        getCalls,
        notFoundCalls,
        authHeaders,
        setFailListsWith(status) { failListsWith = status; },
        setFailListPrefix(prefix, status) {
            if (status == null) failListPrefix.delete(prefix);
            else failListPrefix.set(prefix, status);
        },
        setFailGet(name, fault) {
            if (fault == null) failGetsWith.delete(name);
            else failGetsWith.set(name, fault);
        },
        setPageSize(n) { pageSize = n; },
        setDelayMs(ms) { delayMs = ms; },
        getMaxActive: () => maxActive,
        getMaxActiveLists: () => maxActiveLists,
        getCanceledBodies: () => canceledBodies,
        resetCounters() {
            listCalls.length = 0;
            getCalls.length = 0;
            notFoundCalls.length = 0;
            authHeaders.length = 0;
            maxActive = 0;
            maxActiveLists = 0;
            canceledBodies = 0;
        },
        fetchImpl,
    };
}

function seedRun(gcs, {
    date = '2026-11-20',
    runId = 'runner-1',
    stages = [0, 1],
    withJson = false,
    withConfig = true,
    generation = '1',
    config = 'h100',
} = {}) {
    const base = `regressions/optimized-baseline/gke/kustomize/${date}/${runId}`;
    const resultsDir = `${base}/results/inference-perf-1`;
    gcs.put(`${base}/setup/commands/001_stdout.log`, 'noise');
    gcs.put(`${base}/logs/runner.log`, 'noise');
    gcs.put(`${resultsDir}/run_metadata.yaml`, `run: ${runId}`, generation);
    if (withConfig) {
        gcs.put(`${base}/plan/optimized-baseline/config.yaml`, config, generation);
    }
    for (const s of stages) {
        gcs.put(`${resultsDir}/benchmark_report_v0.2,_stage_${s}_lifecycle_metrics.json.yaml`, `stage-${s}`, generation);
        if (withJson) {
            gcs.put(`${resultsDir}/stage_${s}_lifecycle_metrics.json`, JSON.stringify({ benchmark_time_seconds: 100 + s }), generation);
        }
    }
}

describe('createRegressionsStore', () => {
    it('discovers paginated results/ via delimiter=/, skips missing JSONs, deduplicates shared files, and bounds concurrency', async () => {
        const gcs = createFakeGcs();
        for (let i = 0; i < 6; i++) {
            seedRun(gcs, {
                runId: `runner-${i}`,
                stages: [0, 1],
                withJson: i === 0,
                withConfig: i !== 5, // Exercises 404 body cancellation on missing plan/config.yaml
            });
        }
        gcs.setPageSize(2);
        gcs.setDelayMs(10);

        const store = createRegressionsStore({
            getAccessToken: async () => 'test-token',
            parseReport: stubParseReport,
            fetchImpl: gcs.fetchImpl,
            concurrency: 2,
        });

        const reports = await store.getRegressions();
        expect(reports).toHaveLength(12);
        expect(reports[0].duration).toBe(100);
        expect(reports[11].config).toBeNull();

        // Paginated listing exercised pageToken and skipped setup/logs subtrees.
        expect(gcs.listCalls.some((c) => c.pageToken !== '')).toBe(true);
        expect(gcs.listCalls.some((c) => c.prefix.includes('/setup/') || c.prefix.includes('/logs/'))).toBe(false);
        expect(gcs.listCalls.every((c) => c.fields.includes('items(name,generation,updated)'))).toBe(true);
        expect(gcs.authHeaders.every((h) => h === 'Bearer test-token')).toBe(true);

        // Zero 404s for missing companion JSONs; only runner-5's missing config.yaml returned 404 and canceled body.
        expect(gcs.notFoundCalls.every((p) => p.endsWith('config.yaml'))).toBe(true);
        expect(gcs.getCanceledBodies()).toBe(1);

        // Shared files per run fetched once across 2 stages.
        expect(gcs.getCalls.filter((p) => p.includes('runner-0') && p.endsWith('run_metadata.yaml'))).toHaveLength(1);
        expect(gcs.getCalls.filter((p) => p.includes('runner-0') && p.endsWith('config.yaml'))).toHaveLength(1);

        // Concurrency genuinely bounded below the 6-run / 12-report unbounded fan-out.
        expect(gcs.getMaxActiveLists()).toBeLessThanOrEqual(2);
        expect(gcs.getMaxActive()).toBeLessThanOrEqual(2 * 4);
    });

    it('reuses generation-keyed cached reports on refresh, fetches only changed/new objects, and prunes deleted reports', async () => {
        const gcs = createFakeGcs();
        seedRun(gcs, { runId: 'runner-1', stages: [0], generation: '1', config: 'h100' });
        seedRun(gcs, { runId: 'runner-2', stages: [0], generation: '1', config: 'h100' });

        const store = createRegressionsStore({
            getAccessToken: async () => 'token',
            parseReport: stubParseReport,
            fetchImpl: gcs.fetchImpl,
        });

        expect(await store.getRegressions()).toHaveLength(2);
        gcs.resetCounters();

        expect(await store.getRegressions({ refresh: true })).toHaveLength(2);
        expect(gcs.getCalls).toEqual([]);

        gcs.resetCounters();
        seedRun(gcs, { runId: 'runner-2', stages: [0], generation: '2', config: 'a100' });
        seedRun(gcs, { runId: 'runner-3', stages: [0], generation: '1', config: 'tpu' });
        gcs.del('regressions/optimized-baseline/gke/kustomize/2026-11-20/runner-1/results/inference-perf-1/benchmark_report_v0.2,_stage_0_lifecycle_metrics.json.yaml');

        const updated = await store.getRegressions({ refresh: true });
        expect(updated.map((r) => `${r.metadata}:${r.config}`)).toEqual(['run: runner-2:a100', 'run: runner-3:tpu']);
        expect(gcs.getCalls.some((p) => p.includes('runner-1'))).toBe(false);
    });

    it('coalesces concurrent cold starts, serves SWR after TTL, and backs off failing background refreshes', async () => {
        const gcs = createFakeGcs();
        seedRun(gcs, { runId: 'runner-1', stages: [0] });
        gcs.setDelayMs(10);

        let clock = 1_000_000;
        const store = createRegressionsStore({
            getAccessToken: async () => 'token',
            parseReport: stubParseReport,
            fetchImpl: gcs.fetchImpl,
            now: () => clock,
            cacheTtlMs: 60_000,
            failureBackoffMs: 30_000,
        });

        const results = await Promise.all([store.getRegressions(), store.getRegressions(), store.getRegressions()]);
        for (const r of results) expect(r).toHaveLength(1);
        expect(gcs.getCalls.filter((p) => p.includes('benchmark_report_v0.2'))).toHaveLength(1);

        // Fresh hit: zero GCS calls.
        gcs.resetCounters();
        clock += 30_000;
        expect(await store.getRegressions()).toHaveLength(1);
        expect(gcs.listCalls).toHaveLength(0);

        // Past TTL: returns stale immediately while refreshing in background.
        seedRun(gcs, { runId: 'runner-2', stages: [0] });
        clock += 60_000;
        expect(await store.getRegressions()).toHaveLength(1);

        await vi.waitFor(async () => {
            expect(await store.getRegressions()).toHaveLength(2);
        });

        // Failing background refresh backs off subsequent background calls until failureBackoffMs elapses.
        gcs.resetCounters();
        gcs.setFailListsWith(503);
        clock += 120_000;
        expect(await store.getRegressions()).toHaveLength(2);
        await vi.waitFor(() => {
            expect(gcs.listCalls.length).toBeGreaterThan(0);
        });
        const callsAfterFailure = gcs.listCalls.length;
        expect(await store.getRegressions()).toHaveLength(2);
        expect(gcs.listCalls.length).toBe(callsAfterFailure);
    });

    it('cancels error bodies, aborts sibling workers on list/auth errors, prevents cold-start cache poisoning, and recovers from refresh timeout', async () => {
        const gcs = createFakeGcs();
        for (let i = 0; i < 6; i++) {
            seedRun(gcs, { runId: `runner-${i}`, stages: [0], config: 'h100' });
        }
        gcs.setDelayMs(10);

        let clock = 1_000_000;
        const store = createRegressionsStore({
            getAccessToken: async () => 'token',
            parseReport: stubParseReport,
            fetchImpl: gcs.fetchImpl,
            now: () => clock,
            concurrency: 2,
            failureBackoffMs: 30_000,
        });

        // One failing run list aborts sibling workers instead of draining all remaining runs.
        gcs.setFailListPrefix('regressions/optimized-baseline/gke/kustomize/2026-11-20/runner-0/results/', 503);
        await expect(store.getRegressions()).rejects.toThrow(/Failed to list GCS bucket/);
        expect(gcs.listCalls.filter((c) => c.prefix.endsWith('/results/')).length).toBeLessThan(6);
        expect(gcs.getCanceledBodies()).toBeGreaterThan(0);
        gcs.setFailListPrefix('regressions/optimized-baseline/gke/kustomize/2026-11-20/runner-0/results/', null);

        // 401 on object GET fails fast and aborts sibling workers instead of looping through all reports.
        gcs.resetCounters();
        const r0Report = 'regressions/optimized-baseline/gke/kustomize/2026-11-20/runner-0/results/inference-perf-1/benchmark_report_v0.2,_stage_0_lifecycle_metrics.json.yaml';
        gcs.setFailGet(r0Report, 401);
        await expect(store.getRegressions()).rejects.toThrow(/GCS authorization failed \(401\)/);
        expect(gcs.getCalls.filter((p) => p.includes('benchmark_report_v0.2')).length).toBeLessThan(6);
        gcs.setFailGet(r0Report, null);

        // Total report GET 503 outage on cold start rejects rather than poisoning cache with [].
        const singleGcs = createFakeGcs();
        seedRun(singleGcs, { runId: 'runner-0', stages: [0], withJson: true });
        singleGcs.setFailGet(r0Report, 503);
        const singleStore = createRegressionsStore({
            getAccessToken: async () => 'token',
            parseReport: stubParseReport,
            fetchImpl: singleGcs.fetchImpl,
        });
        await expect(singleStore.getRegressions()).rejects.toThrow(/Failed to fetch all 1 regression report/);

        // Corrupt companion JSON degrades cleanly to duration=0 without dropping the report.
        singleGcs.setFailGet(r0Report, null);
        singleGcs.put(
            'regressions/optimized-baseline/gke/kustomize/2026-11-20/runner-0/results/inference-perf-1/stage_0_lifecycle_metrics.json',
            '{not-json'
        );
        expect((await singleStore.getRegressions())[0].duration).toBe(0);

        // Partial report failure does not lock in a fresh 5-minute TTL (retries after backoff).
        gcs.setFailGet(r0Report, 'throw');
        const partial = await store.getRegressions();
        expect(partial).toHaveLength(5);
        gcs.setFailGet(r0Report, null);

        // Explicit ?refresh=true bypasses backoff and recovers all 6 reports.
        const full = await store.getRegressions({ refresh: true });
        expect(full).toHaveLength(6);

        // Subsequent ?refresh=true failure falls back to the last good cached snapshot.
        gcs.setFailListsWith(500);
        expect(await store.getRegressions({ refresh: true })).toHaveLength(6);

        // Overall refreshTimeoutMs clears inFlightRefresh so stalled refreshes do not wedge callers.
        let attempts = 0;
        const timeoutStore = createRegressionsStore({
            getAccessToken: async () => {
                attempts++;
                if (attempts === 1) await new Promise(() => {});
                return 'token';
            },
            parseReport: stubParseReport,
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ prefixes: [], items: [] }) }),
            refreshTimeoutMs: 40,
        });
        await expect(timeoutStore.getRegressions()).rejects.toThrow(/timed out/);
        expect(await timeoutStore.getRegressions()).toEqual([]);
        expect(attempts).toBe(2);
    });
});
