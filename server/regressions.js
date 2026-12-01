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

import { mapLimit } from '../src/utils/mapLimit.js';

export const REGRESSIONS_BUCKET = 'llm-d-benchmarks';
export const REGRESSIONS_PREFIX = 'regressions/optimized-baseline/';
export const DEFAULT_REGRESSIONS_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_REGRESSIONS_CONCURRENCY = 16;
export const DEFAULT_FETCH_TIMEOUT_MS = 15 * 1000;
export const DEFAULT_REFRESH_TIMEOUT_MS = 45 * 1000;
export const DEFAULT_FAILURE_BACKOFF_MS = 30 * 1000;

function isReportObjectName(name) {
    return typeof name === 'string' && name.endsWith('.yaml') && name.includes('benchmark_report_v0.2');
}

function getCompanionPaths(reportPath) {
    const lastSlash = reportPath.lastIndexOf('/');
    const parentPath = lastSlash >= 0 ? reportPath.substring(0, lastSlash) : '';
    const filename = lastSlash >= 0 ? reportPath.substring(lastSlash + 1) : reportPath;
    const metadataPath = parentPath ? `${parentPath}/run_metadata.yaml` : 'run_metadata.yaml';
    const jsonFilename = filename.replace('benchmark_report_v0.2,_', '').replace('.yaml', '');
    const jsonPath = parentPath ? `${parentPath}/${jsonFilename}` : jsonFilename;

    const parts = reportPath.split('/');
    const configPath = parts.length >= 6
        ? `${parts.slice(0, 6).join('/')}/plan/${parts[1]}/config.yaml`
        : '';

    return { metadataPath, jsonPath, configPath };
}

function buildRequestSignal(refreshSignal, fetchTimeoutMs) {
    const signals = [];
    if (refreshSignal) signals.push(refreshSignal);
    if (fetchTimeoutMs > 0) signals.push(AbortSignal.timeout(fetchTimeoutMs));
    if (signals.length === 0) return undefined;
    if (signals.length === 1) return signals[0];
    return AbortSignal.any(signals);
}

async function cancelResponseBody(response) {
    try {
        await response?.body?.cancel?.();
    } catch {
        // Ignore body cancellation errors on failed responses
    }
}

/**
 * Creates a cached, single-flight regressions loader backed by GCS.
 *
 * Uses hierarchical `delimiter=/` discovery down to `<run>/results/` so non-result
 * subtrees (`setup/`, `plan/`, `logs/`) are never listed, skips missing companion
 * files, deduplicates shared per-run reads, caches parsed reports by GCS object
 * revision, bounds concurrent GCS calls with `mapLimit`, and serves stale data
 * while refreshing in the background.
 */
export function createRegressionsStore({
    getAccessToken,
    parseReport,
    fetchImpl = fetch,
    now = () => Date.now(),
    cacheTtlMs = DEFAULT_REGRESSIONS_CACHE_TTL_MS,
    concurrency = DEFAULT_REGRESSIONS_CONCURRENCY,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
    failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS,
    bucket = REGRESSIONS_BUCKET,
    prefix = REGRESSIONS_PREFIX,
    gcsApiBaseUrl = 'https://storage.googleapis.com',
} = {}) {
    if (typeof getAccessToken !== 'function') {
        throw new Error('createRegressionsStore requires a getAccessToken function');
    }
    if (typeof parseReport !== 'function') {
        throw new Error('createRegressionsStore requires a parseReport function');
    }

    const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
    const normalizedBaseUrl = gcsApiBaseUrl.replace(/\/$/, '');
    const effectiveConcurrency = Math.max(1, concurrency);

    let cachedReports = null;
    let lastSuccessAt = 0;
    let lastFailureAt = 0;
    let inFlightRefresh = null;

    /** reportPath -> { revision: string, report: object | null } */
    const parsedReportCache = new Map();

    async function listGcsPrefix(listPrefix, accessToken, controller, { delimiter } = {}) {
        const items = [];
        const prefixes = [];
        let pageToken = '';

        do {
            if (controller.signal.aborted) {
                throw controller.signal.reason ?? new Error('Regressions refresh aborted');
            }
            const params = new URLSearchParams({
                prefix: listPrefix,
                fields: delimiter
                    ? 'nextPageToken,prefixes,items(name,generation,updated)'
                    : 'nextPageToken,items(name,generation,updated)',
            });
            if (delimiter) params.set('delimiter', delimiter);
            if (pageToken) params.set('pageToken', pageToken);

            const listUrl = `${normalizedBaseUrl}/storage/v1/b/${encodeURIComponent(bucket)}/o?${params.toString()}`;
            let response;
            try {
                response = await fetchImpl(listUrl, {
                    headers: { 'Authorization': `Bearer ${accessToken}` },
                    signal: buildRequestSignal(controller.signal, fetchTimeoutMs),
                });
            } catch (err) {
                controller.abort(err);
                throw err;
            }
            if (!response.ok) {
                await cancelResponseBody(response);
                const err = new Error(`Failed to list GCS bucket (${listPrefix}): ${response.status}`);
                controller.abort(err);
                throw err;
            }
            const data = await response.json();
            if (Array.isArray(data.items)) items.push(...data.items);
            if (Array.isArray(data.prefixes)) prefixes.push(...data.prefixes);
            pageToken = data.nextPageToken || '';
        } while (pageToken);

        return { items, prefixes };
    }

    async function fetchObjectText(objectName, accessToken, controller) {
        if (controller.signal.aborted) {
            throw controller.signal.reason ?? new Error('Regressions refresh aborted');
        }
        const url = `${normalizedBaseUrl}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}?alt=media`;
        try {
            const response = await fetchImpl(url, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
                signal: buildRequestSignal(controller.signal, fetchTimeoutMs),
            });
            if (response.ok) return { ok: true, text: await response.text() };
            await cancelResponseBody(response);
            if (response.status === 404) return { ok: true, text: null };
            if (response.status === 401 || response.status === 403) {
                const err = new Error(`GCS authorization failed (${response.status}) while fetching ${objectName}`);
                controller.abort(err);
                throw err;
            }
            console.warn(`[Regressions API] Failed to fetch ${objectName}: status ${response.status}`);
            return { ok: false, text: null };
        } catch (err) {
            if (controller.signal.aborted) throw err;
            console.warn(`[Regressions API] Error fetching ${objectName}:`, err);
            return { ok: false, text: null };
        }
    }

    async function fetchFreshReports(controller) {
        const accessToken = await getAccessToken();
        if (controller.signal.aborted) {
            throw controller.signal.reason ?? new Error('Regressions refresh aborted');
        }

        // Traverse infra -> method -> date -> runId with delimiter='/' so large non-result
        // subtrees (setup/commands logs, plan artifacts) are skipped completely.
        const strayItems = [];
        const collectLevel = async (parentPrefixes) => {
            const pages = await mapLimit(parentPrefixes, effectiveConcurrency, (p) => {
                if (controller.signal.aborted) {
                    throw controller.signal.reason ?? new Error('Regressions refresh aborted');
                }
                return listGcsPrefix(p, accessToken, controller, { delimiter: '/' });
            });
            const nextPrefixes = [];
            for (const page of pages) {
                if (page.items.length > 0) strayItems.push(...page.items);
                if (page.prefixes.length > 0) nextPrefixes.push(...page.prefixes);
            }
            return nextPrefixes;
        };

        const infras = await collectLevel([normalizedPrefix]);
        const methods = infras.length > 0 ? await collectLevel(infras) : [];
        const dates = methods.length > 0 ? await collectLevel(methods) : [];
        const runs = dates.length > 0 ? await collectLevel(dates) : [];
        const resultPages = runs.length > 0
            ? await mapLimit(runs, effectiveConcurrency, (r) => {
                if (controller.signal.aborted) {
                    throw controller.signal.reason ?? new Error('Regressions refresh aborted');
                }
                return listGcsPrefix(`${r}results/`, accessToken, controller);
            })
            : [];

        const itemRevisionByName = new Map();
        const reportItems = [];
        const indexItem = (item) => {
            if (!item || typeof item.name !== 'string') return;
            itemRevisionByName.set(item.name, String(item.generation || item.updated || ''));
            if (isReportObjectName(item.name)) reportItems.push(item);
        };

        for (const item of strayItems) indexItem(item);
        for (const page of resultPages) {
            for (const item of page.items) indexItem(item);
        }

        // Deduplicate shared run_metadata.yaml and plan/.../config.yaml reads within this refresh,
        // and parse each report as its fetches complete so YAML parsing overlaps network I/O and
        // raw report strings are eligible for GC immediately.
        const sharedTextCache = new Map();
        const getSharedText = (objectPath) => {
            let pending = sharedTextCache.get(objectPath);
            if (!pending) {
                pending = fetchObjectText(objectPath, accessToken, controller);
                sharedTextCache.set(objectPath, pending);
            }
            return pending;
        };

        let reportFetchFailures = 0;
        const resolvedReports = await mapLimit(reportItems, effectiveConcurrency, async (item) => {
            if (controller.signal.aborted) {
                throw controller.signal.reason ?? new Error('Regressions refresh aborted');
            }
            const { metadataPath, jsonPath, configPath } = getCompanionPaths(item.name);
            const hasMetadata = itemRevisionByName.has(metadataPath);
            const hasJson = itemRevisionByName.has(jsonPath);
            // Nightly CI run folders are immutable once uploaded; plan/config.yaml lives outside
            // results/ and is not listed, so revision tracking covers the results/ objects.
            const compositeRevision = [
                itemRevisionByName.get(item.name) ?? '',
                hasMetadata ? (itemRevisionByName.get(metadataPath) ?? '') : '',
                hasJson ? (itemRevisionByName.get(jsonPath) ?? '') : '',
            ].join('|');

            const cached = parsedReportCache.get(item.name);
            if (cached && cached.revision === compositeRevision) {
                return cached.report;
            }

            const [reportRes, metaRes, jsonRes, configRes] = await Promise.all([
                fetchObjectText(item.name, accessToken, controller),
                hasMetadata ? getSharedText(metadataPath) : Promise.resolve({ ok: true, text: null }),
                hasJson ? fetchObjectText(jsonPath, accessToken, controller) : Promise.resolve({ ok: true, text: null }),
                configPath ? getSharedText(configPath) : Promise.resolve({ ok: true, text: null }),
            ]);

            if (!reportRes.ok || reportRes.text === null) {
                if (!reportRes.ok) reportFetchFailures++;
                return cached ? cached.report : null;
            }

            let jsonContent = null;
            if (jsonRes.text !== null) {
                try {
                    jsonContent = JSON.parse(jsonRes.text);
                } catch (err) {
                    console.warn('Failed to parse JSON content:', jsonPath, err);
                }
            }

            const parsed = parseReport(
                reportRes.text,
                item.name,
                metaRes.text,
                jsonContent,
                configRes.text
            );

            // Only cache when every fetch succeeded cleanly so transient errors retry on next refresh.
            if (metaRes.ok && jsonRes.ok && configRes.ok) {
                parsedReportCache.set(item.name, { revision: compositeRevision, report: parsed });
            }

            return parsed;
        });

        const reports = resolvedReports.filter(Boolean);
        if (reportItems.length > 0 && reports.length === 0 && reportFetchFailures > 0) {
            throw new Error(`Failed to fetch all ${reportFetchFailures} regression report(s) from GCS`);
        }

        const activeReportSet = new Set(reportItems.map((i) => i.name));
        for (const cachedPath of [...parsedReportCache.keys()]) {
            if (!activeReportSet.has(cachedPath)) parsedReportCache.delete(cachedPath);
        }

        return { reports, complete: reportFetchFailures === 0 };
    }

    function startRefresh() {
        if (inFlightRefresh) return inFlightRefresh;

        const controller = new AbortController();
        let timer;
        const timeoutPromise = refreshTimeoutMs > 0
            ? new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const err = new Error(`Regressions refresh timed out after ${refreshTimeoutMs}ms`);
                    controller.abort(err);
                    reject(err);
                }, refreshTimeoutMs);
                timer.unref?.();
            })
            : null;

        const workPromise = (async () => {
            const { reports, complete } = await fetchFreshReports(controller);
            if (!controller.signal.aborted) {
                cachedReports = reports;
                // Only mark the snapshot fresh for the full TTL if no report fetches failed.
                if (complete) {
                    lastSuccessAt = now();
                    lastFailureAt = 0;
                } else {
                    lastSuccessAt = 0;
                    lastFailureAt = now();
                }
            }
            return reports;
        })();

        // Prevent unhandled rejection if timeoutPromise wins the race before workPromise settles.
        workPromise.catch(() => {});

        const refreshPromise = timeoutPromise
            ? Promise.race([workPromise, timeoutPromise])
            : workPromise;

        inFlightRefresh = refreshPromise;
        const onSuccess = () => {
            if (timer !== undefined) clearTimeout(timer);
            if (inFlightRefresh === refreshPromise) inFlightRefresh = null;
        };
        const onFailure = () => {
            if (timer !== undefined) clearTimeout(timer);
            lastFailureAt = now();
            if (inFlightRefresh === refreshPromise) inFlightRefresh = null;
        };
        refreshPromise.then(onSuccess, onFailure);

        return refreshPromise;
    }

    async function getRegressions({ refresh = false } = {}) {
        if (!refresh && cachedReports !== null) {
            const current = now();
            if (current - lastSuccessAt < cacheTtlMs) {
                return cachedReports;
            }
            if (current - lastFailureAt >= failureBackoffMs) {
                startRefresh().catch((err) => {
                    console.error('[Regressions API] Background refresh failed:', err);
                });
            }
            return cachedReports;
        }

        try {
            return await startRefresh();
        } catch (err) {
            if (cachedReports !== null) {
                console.warn('[Regressions API] Foreground refresh failed; serving stale cache:', err);
                return cachedReports;
            }
            throw err;
        }
    }

    return { getRegressions };
}
