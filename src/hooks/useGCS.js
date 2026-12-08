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

import { useCallback } from 'react';
import { CacheManager } from '../utils/cacheManager';
import { parseJsonEntry, parseLogFile } from '../utils/dataParser';
import { parseReportV02, stageToEntry, forwardBundleMetadata } from '../utils/benchmarkReportV02Parser';

const limitConcurrency = async (tasks, limit, onProgressUpdate) => {
    let activeCount = 0;
    let nextIndex = 0;
    let loadedCount = 0;
    const totalCount = tasks.length;

    return new Promise((resolve) => {
        if (totalCount === 0) {
            resolve();
            return;
        }

        const runNext = () => {
            if (nextIndex >= totalCount && activeCount === 0) {
                resolve();
                return;
            }

            while (activeCount < limit && nextIndex < totalCount) {
                const index = nextIndex++;
                activeCount++;
                const task = tasks[index];

                (async () => {
                    try {
                        await task();
                    } finally {
                        activeCount--;
                        loadedCount++;
                        if (onProgressUpdate) {
                            onProgressUpdate(loadedCount, totalCount);
                        }
                        runNext();
                    }
                })();
            }
        };

        runNext();
    });
};

// Buckets this tab couldn't read, by cache key, with when it was tried, so
// each page load doesn't send the same failing listings again and fill the
// console with the same error. The failed profile still carries the error, so
// Sources keeps saying "access denied". A forced refresh (Sync) always retries,
// and so does any load once the note is older than DENIED_TTL_MS.
const DENIED_KEY = 'prism_gcs_denied';
const DENIED_TTL_MS = 10 * 60 * 1000;
// Buckets whose public listing needs the server's proxy: go there first.
const PROXY_KEY = 'prism_gcs_proxy_first';
const readSession = (key) => {
    try {
        return JSON.parse(sessionStorage.getItem(key) || '{}') || {};
    } catch {
        return {};
    }
};
const writeSession = (key, value) => {
    try {
        sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
        // sessionStorage unavailable: every load just asks again.
    }
};
const ACCESS_DENIED = 'Access denied. Bucket must be public or accessible by server service account.';
const isExpectedFailure = (message) => message === ACCESS_DENIED || message === 'Bucket not found.' || /^Failed to access bucket \(\d+\)\.$/.test(String(message));

export const useGCS = ({ pendingRequests, addToast, accessToken }) => {
    const fetchBucketData = useCallback(async (bucket, forceRefresh = false, prefix = '', onProgress = null) => {
        // A bucket may be scoped to a subdirectory via a "bucket/path" name.
        // The scoped name stays the source identity; only the base name is a
        // valid GCS bucket for API URLs, with the path applied as list prefix.
        const scopedBucketName = bucket.replace(/^gs:\/\//, '').replace(/\/+$/, '');
        const slashIdx = scopedBucketName.indexOf('/');
        const cleanBucketName = slashIdx === -1 ? scopedBucketName : scopedBucketName.slice(0, slashIdx);
        const pathParts = slashIdx === -1 ? [] : scopedBucketName.slice(slashIdx + 1).split('/').filter(Boolean);
        const pathPrefix = pathParts.length ? `${pathParts.join('/')}/` : '';
        const effectivePrefix = prefix || pathPrefix;
        const cacheKey = effectivePrefix ? `${cleanBucketName}:${effectivePrefix}` : cleanBucketName;

        if (pendingRequests.current.has(`gcs:${cacheKey}`) && !forceRefresh) {
             console.log(`[Dedupe] Already fetching ${cacheKey}, returning shared promise.`);
             return pendingRequests.current.get(`gcs:${cacheKey}`);
        }

        if (!forceRefresh) {
            const cached = await CacheManager.get('gcs', cacheKey);
            if (cached) {
                // No toast: loading is routine, and a toast on every visit
                // covered filters, wizards and tables. Only failures get one.
                console.log(`[Cache Hit] Loading GCS bucket ${cacheKey} from cache.`);
                return cached;
            }
            // Denied a moment ago in this tab: say so again without asking.
            const deniedAt = readSession(DENIED_KEY)[cacheKey];
            if (deniedAt && Date.now() - deniedAt < DENIED_TTL_MS) {
                return {
                    bucketName: cleanBucketName,
                    entries: [],
                    profile: { bucketName: cleanBucketName, files: [], entryCount: 0, loadedAt: new Date().toISOString(), error: ACCESS_DENIED },
                };
            }
        }

        let usingProxy = false;
        
        const fetchPromise = (async () => {
            try {
                const queryParams = new URLSearchParams();
                if (effectivePrefix) {
                    queryParams.set('prefix', effectivePrefix);
                }
                const queryString = queryParams.toString();
                const suffix = queryString ? `?${queryString}` : '';
                const fetchOpts = forceRefresh ? { cache: 'no-cache' } : {};
                const proxyFirst = Boolean(readSession(PROXY_KEY)[cleanBucketName]);
                let response = proxyFirst ? null : await fetch(`https://storage.googleapis.com/storage/v1/b/${cleanBucketName}/o${suffix}`, fetchOpts);
                
                if (!response || response.status === 401 || response.status === 403) {
                    if (response) writeSession(PROXY_KEY, { ...readSession(PROXY_KEY), [cleanBucketName]: true });
                    const headers = {};
                    if (accessToken) {
                        headers['X-Prism-Github-Token'] = accessToken;
                    }
                    response = await fetch(`/api/gcs/storage/v1/b/${cleanBucketName}/o${suffix}`, {
                        headers,
                        ...fetchOpts
                    });
                    if (response.ok) usingProxy = true;
                }

                if (response.status === 404) throw new Error('Bucket not found.');
                if (response.status === 401 || response.status === 403) throw new Error(ACCESS_DENIED);
                if (!response.ok) {
                    // Servers that predate 403 for permission errors send 500
                    // with "does not have storage.objects.list access".
                    const body = await response.text().catch(() => '');
                    if (/permission|access|denied|forbidden/i.test(body)) throw new Error(ACCESS_DENIED);
                    throw new Error(`Failed to access bucket (${response.status}).`);
                }
                
                const json = await response.json();
                if (!json.items) throw new Error('No files found in bucket.');

                const filesToProcess = json.items.filter(item => !item.name.endsWith('/'));
                if (filesToProcess.length === 0) throw new Error('No valid files found in bucket.');

                const newEntries = [];
                const fileMetadata = [];

                const tasks = filesToProcess.map((file) => async () => {
                    try {
                        let fileUrl = file.mediaLink;
                        if (usingProxy && fileUrl.startsWith('https://storage.googleapis.com/')) {
                            const path = fileUrl.replace('https://storage.googleapis.com/', '');
                            fileUrl = `/api/gcs/${path}`;
                        }

                        const fileHeaders = {};
                        if (accessToken && fileUrl.startsWith('/api/gcs/')) {
                            fileHeaders['X-Prism-Github-Token'] = accessToken;
                        }
                        const fileRes = await fetch(fileUrl, {
                            headers: fileHeaders,
                            ...fetchOpts
                        });
                        if (!fileRes.ok) throw new Error(`Fetch failed: ${fileRes.status}`);
                        
                        const content = await fileRes.text();
                        let entries = [];

                        try {
                            const jsonContent = JSON.parse(content);
                            if (jsonContent.metrics || jsonContent.load_summary) {
                                const entry = parseJsonEntry({ ...jsonContent, source: `gcs:${scopedBucketName}` }, file.name);
                                entries = [entry];
                            } else if (jsonContent.format === 'brv02' && Array.isArray(jsonContent.entries)) {
                                for (const stageEntry of jsonContent.entries) {
                                    if (stageEntry.raw_report) {
                                        const parsedStage = parseReportV02(stageEntry.raw_report, file.name);
                                        if (parsedStage) {
                                            forwardBundleMetadata(parsedStage, jsonContent);
                                            
                                            // Extract submission details from GCS contexts.custom
                                            const customMeta = {};
                                            if (file.contexts?.custom) {
                                                Object.keys(file.contexts.custom).forEach(k => {
                                                    customMeta[k] = file.contexts.custom[k]?.value;
                                                });
                                            }
                                            parsedStage.submission_state = customMeta.submission_state || customMeta.state || 'submitted_pending_processing';
                                            parsedStage.submitted_at = jsonContent.submitted_at || file.timeCreated || file.updated || null;
                                            parsedStage.approved_at = customMeta.approved_at || null;
                                            if (customMeta.accelerator_count && Number(customMeta.accelerator_count) > 0) {
                                                parsedStage.accelerator_count = Number(customMeta.accelerator_count);
                                            }

                                            const entry = stageToEntry(parsedStage);
                                            // Files attached at upload and the harness arguments,
                                            // for the Results store's Configs & logs and review screens.
                                            entry.manifests = jsonContent.manifests || null;
                                            entry.evidence = jsonContent.evidence || null;
                                            entry.run_metadata = jsonContent.run_metadata || null;
                                            entries.push(entry);
                                        }
                                    }
                                }
                                console.log(`[useGCS] Successfully parsed results-store file ${file.name} with ${entries.length} stages.`);
                            }
                        } catch (err) {
                            console.warn(`[useGCS] Failed to parse JSON for file ${file.name}:`, err);
                        }
                        
                        if (entries.length === 0) {
                            entries = parseLogFile(content, file.name);
                        }
                        
                        if (entries.length > 0) {
                            entries.forEach(e => {
                                e.source = `gcs:${scopedBucketName}`; 
                                let type = 'storage';

                                if (e.source_info) {
                                    e.source_info.origin = `gcs:${scopedBucketName}`;
                                    if (e.source_info.type !== 'benchmark_report_v02') {
                                        e.source_info.type = type;
                                    }
                                } else {
                                    e.source_info = {
                                        type,
                                        origin: `gcs:${scopedBucketName}`,
                                        file_identifier: file.name,
                                        raw_url: file.mediaLink
                                    };
                                }
                                e.raw_url = `https://storage.googleapis.com/${cleanBucketName}/${file.name}`;
                                
                                if (e.latency?.mean && e.latency.mean < 100) {
                                    e.latency.mean *= 1000;
                                    if (e.latency.p50) e.latency.p50 *= 1000;
                                    if (e.latency.p99) e.latency.p99 *= 1000;
                                    if (e.latency.min) e.latency.min *= 1000;
                                    if (e.latency.max) e.latency.max *= 1000;
                                }
                                if (e.ttft?.mean && e.ttft.mean < 100) {
                                    e.ttft.mean *= 1000;
                                    if (e.ttft.p50) e.ttft.p50 *= 1000;
                                    if (e.ttft.p99) e.ttft.p99 *= 1000;
                                    if (e.ttft.min) e.ttft.min *= 1000;
                                    if (e.ttft.max) e.ttft.max *= 1000;
                                }
                                newEntries.push(e);
                            });
                            fileMetadata.push({ name: file.name, entryCount: entries.length });
                        }
                    } catch (e) {
                        console.warn(`Failed to process ${file.name}:`, e);
                        fileMetadata.push({ name: file.name, entryCount: 0, error: e.message });
                    }
                });

                if (onProgress) {
                    onProgress({ loaded: 0, total: tasks.length, bucketName: scopedBucketName });
                }

                await limitConcurrency(tasks, 6, (loaded, total) => {
                    if (onProgress) {
                        onProgress({ loaded, total, bucketName: scopedBucketName });
                    }
                });

                const result = {
                    bucketName: scopedBucketName,
                    entries: newEntries,
                    profile: {
                        bucketName: scopedBucketName,
                        prefix: effectivePrefix || null,
                        files: fileMetadata,
                        entryCount: fileMetadata.filter(f => f.entryCount > 0).length, 
                        loadedAt: new Date().toISOString(),
                        error: null
                    }
                };
                
                const saved = await CacheManager.set('gcs', cacheKey, result);
                // A successful fetch stays quiet, like a cache hit. The data still
                // loaded when saving fails; it just downloads again next time.
                if (!saved) {
                    addToast(`Browser storage is full, so ${cleanBucketName}${effectivePrefix ? ` (${effectivePrefix})` : ''} will download again next time.`, 'error');
                }
                const denied = readSession(DENIED_KEY);
                if (denied[cacheKey]) {
                    delete denied[cacheKey];
                    writeSession(DENIED_KEY, denied);
                }
                return result;

            } catch (err) {
                // A bucket this browser can't read is a known state, not a crash:
                // one warning, and the profile's error says it where it matters.
                if (isExpectedFailure(err.message)) {
                    console.warn(`[Bucket] ${cleanBucketName}: ${err.message}`);
                    if (err.message === ACCESS_DENIED) writeSession(DENIED_KEY, { ...readSession(DENIED_KEY), [cacheKey]: Date.now() });
                } else {
                    console.error(`Error fetching bucket ${bucket}:`, err);
                }
                return {
                    bucketName: scopedBucketName,
                    entries: [],
                    profile: {
                        bucketName: scopedBucketName,
                        files: [],
                        entryCount: 0,
                        loadedAt: new Date().toISOString(),
                        error: err.message
                    }
                };
            }
        })();

        if (!forceRefresh) pendingRequests.current.set(`gcs:${cacheKey}`, fetchPromise);
        
        try {
            return await fetchPromise;
        } finally {
            pendingRequests.current.delete(`gcs:${cacheKey}`);
        }
    }, [addToast, pendingRequests, accessToken]);

    return { fetchBucketData };
};
