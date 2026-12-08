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

import React, { useId, useMemo, useState } from 'react';
import { Database, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button, Input, Label, Panel, Spinner, StatusChip, Switch, ToggleGroup } from '../ui';
import { cn } from '../../utils/cn';
import { getCanonicalBucketName } from '../../utils/bucketUtils';
import { LOADED_AT, fmtDay, sourceOf } from './catalog';
import { CopyButton } from './parts';
import { sourceHealth } from './sourceHealth';

const BUILT_IN = new Set(['llm-d-benchmarks', 'llm-d-benchmarks-staging']);

// Admins register each pipeline source once and check its health here. Sync
// now lives only on this page; everyone else just sees Source as a filter.
// `runs` must include hidden sources too, so a hidden one keeps its row (and
// its switch) and can be shown again. `uniqueRuns` (source key → count) is
// how many runs only that source provides.
export function SourcesTab({ runs, uniqueRuns, dashboardData, onSyncAll, syncing }) {
    const {
        gcsProfiles = [],
        selectedSources,
        setSelectedSources,
        hiddenSources,
        setHiddenSources,
        gcsLoading,
        gcsError,
        setGcsError,
        gcsSuccess,
        setGcsSuccess,
        connectionType,
        setConnectionType,
        newBucketName,
        setNewBucketName,
        newBucketAlias,
        setNewBucketAlias,
        handleAddGCSBucket,
        handleAddAWSBucket,
        removeGCSBucket,
        removeAWSBucket,
    } = dashboardData;
    // Names the GCS / S3 toggle group after its visible "Storage" label.
    const storageLabelId = useId();

    const sources = useMemo(() => {
        const map = new Map();
        runs.forEach((r) => {
            if (r.isLocalOnly) return;
            const s = map.get(r.sourceRaw) || { key: r.sourceRaw, label: r.source, labels: new Map(), runs: 0, newest: 0, harnesses: new Set(), profile: null };
            s.runs += 1;
            s.newest = Math.max(s.newest, r.ts || 0);
            s.harnesses.add(r.harness);
            s.labels.set(r.source, (s.labels.get(r.source) || 0) + 1);
            map.set(r.sourceRaw, s);
        });
        // One pipeline can carry several archives (the Drive source holds both
        // the benchmarks and the results archive): name them all, biggest first.
        map.forEach((s) => {
            if (s.labels.size > 1) s.label = [...s.labels.entries()].sort((a, b) => b[1] - a[1]).map(([label]) => label).join(' + ');
        });
        gcsProfiles
            .filter((p) => p.type === 'gcs' || p.type === 'aws')
            .forEach((p) => {
                const key = `${p.type}:${p.bucketName}`;
                const s = map.get(key) || { key, label: p.alias || sourceOf({ source: key }).label, runs: 0, newest: 0, harnesses: new Set(), profile: null };
                s.profile = p;
                if (p.alias) s.label = p.alias;
                map.set(key, s);
            });
        // API sources sync too, so their health comes from their profile.
        gcsProfiles
            .filter((p) => p.type === 'giq')
            .forEach((p) => {
                const s = map.get(`giq:${p.bucketName}`);
                if (s) s.profile = p;
            });
        return [...map.values()].sort((a, b) => b.runs - a.runs);
    }, [runs, gcsProfiles]);

    // Show in Browse writes hiddenSources, which is saved with the registered
    // sources. It used to edit selectedSources, but sync adds every source it
    // loads back into that set (so a hide didn't survive a reload), and the
    // main dashboard filters on it too.
    const isShown = (key) => (!selectedSources || selectedSources.has(key)) && !hiddenSources?.has(key);
    const setShown = (key, show) => {
        setHiddenSources((prev) => {
            const next = new Set(prev);
            if (show) next.delete(key);
            else next.add(key);
            return next;
        });
        // Turning a source on also undoes it being unticked elsewhere (e.g. the
        // dashboard's source filter), so the switch never says Shown when it isn't.
        if (show && selectedSources && !selectedSources.has(key)) setSelectedSources(new Set([...selectedSources, key]));
    };
    // The hook shares one error/success slot between sync and register. Sync
    // problems already show in each source's Health, so the form only reports
    // once someone has used Register on this visit, and each attempt starts
    // clean (an old error used to sit next to a new success).
    const [registerTried, setRegisterTried] = useState(false);
    // The source the last Register added: the hook says "Added bucket" even
    // when nothing in it could be read, so the page checks for itself.
    const [registered, setRegistered] = useState(null);
    const [editingSource, setEditingSource] = useState(null);

    const startEdit = (s) => {
        const p = s.profile;
        if (!p) return;
        setEditingSource({ type: p.type, bucketName: p.bucketName, label: s.label });
        setConnectionType?.(p.type === 'aws' ? 'aws' : 'gcs');
        setNewBucketAlias?.(p.alias || s.label || '');
        setNewBucketName?.(p.bucketName || '');
        setGcsError?.(null);
        setGcsSuccess?.(null);
        document.getElementById('rs-source-name')?.focus();
    };

    const add = async () => {
        setRegisterTried(true);
        setGcsError?.(null);
        setGcsSuccess?.(null);
        const nextType = connectionType === 'aws' ? 'aws' : 'gcs';
        const nextBucket = getCanonicalBucketName(newBucketName);
        if (editingSource && (editingSource.type !== nextType || editingSource.bucketName !== nextBucket)) {
            if (editingSource.type === 'gcs') removeGCSBucket?.(editingSource.bucketName);
            else removeAWSBucket?.(editingSource.bucketName);
        }
        setEditingSource(null);
        setRegistered(`${nextType}:${nextBucket}`);
        return nextType === 'aws' ? handleAddAWSBucket(newBucketAlias) : handleAddGCSBucket(newBucketAlias);
    };
    const addedEmpty = registered ? sources.find((s) => s.key === registered && s.profile && !s.profile.loading && !s.profile.error && s.runs === 0) : null;
    const sampleBucket = getCanonicalBucketName(newBucketName) || 'my-benchmark-bucket';
    const gcloudCmd = `gcloud storage buckets add-iam-policy-binding gs://${sampleBucket} --member=allUsers --role=roles/storage.objectViewer`;

    return (
        <div className="space-y-6">
            <Panel
                variant="editorial"
                padding="none"
                title="External sources"
                titleAs="h2"
                subtitle="Each pipeline is registered once. Its runs show up in Browse, labelled by source. Runs counts only what no other source has, so hiding a source removes exactly that many. Show in Browse choices are saved in this browser."
                actions={
                    <Button size="xs" variant="secondary" onClick={onSyncAll} disabled={syncing}>
                        {syncing ? <Spinner size="xs" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                        Sync now
                    </Button>
                }
            >
                <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                        <thead className="border-b border-zinc-200 bg-zinc-50/70">
                            <tr className="label-caps text-zinc-500">
                                <th className="px-5 py-3 font-semibold">Source</th>
                                <th className="px-4 py-3 font-semibold">Harness</th>
                                <th className="px-4 py-3 text-right font-semibold">Runs</th>
                                <th className="px-4 py-3 font-semibold">Newest run</th>
                                <th className="px-4 py-3 font-semibold">Health</th>
                                <th className="px-4 py-3 font-semibold">Show in Browse</th>
                                <th className="px-4 py-3 text-right font-semibold">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-100">
                            {sources.map((s) => {
                                const p = s.profile;
                                const removable = p && (p.type === 'gcs' || p.type === 'aws') && !BUILT_IN.has(p.bucketName);
                                const shown = isShown(s.key);
                                const only = Math.min(s.runs, uniqueRuns?.get(s.key) ?? s.runs);
                                const health = sourceHealth(s, LOADED_AT);
                                const accessDenied = health.status === 'failed' && /access denied/i.test(health.note || '');
                                return (
                                    <tr key={s.key} className={cn(!shown && 'bg-zinc-50/70')}>
                                        <td className="px-5 py-3">
                                            <div className="flex items-center gap-2">
                                                <Database className={cn('h-3.5 w-3.5 shrink-0', shown ? 'text-accent-600' : 'text-zinc-400')} aria-hidden="true" />
                                                <span className={cn('font-medium', shown ? 'text-zinc-900' : 'text-zinc-500')}>{s.label}</span>
                                            </div>
                                            <div className="mt-0.5 pl-5 font-mono text-tiny text-zinc-500">
                                                {p && p.type !== 'giq' ? `${p.type === 'gcs' ? 'gs://' : 's3://'}${p.bucketName}` : s.key}
                                            </div>
                                        </td>
                                        <td className="px-4 py-3 text-zinc-700">{[...s.harnesses].join(', ') || '—'}</td>
                                        <td className="px-4 py-3 text-right font-mono tabular-nums text-zinc-900">
                                            {only}
                                            {only < s.runs && <div className="whitespace-nowrap font-sans text-tiny text-zinc-500">+{s.runs - only} also in another source</div>}
                                        </td>
                                        <td className="px-4 py-3 text-zinc-700">{s.newest ? fmtDay(s.newest) : '—'}</td>
                                        <td className="px-4 py-3">
                                            <StatusChip status={health.status} size="xs" label={health.label} />
                                            {health.note && <div className="mt-1 max-w-[240px] text-tiny text-zinc-500">{health.note}</div>}
                                            {accessDenied && p?.type === 'gcs' && (
                                                <div className="mt-1 max-w-[260px] text-tiny text-amber-800">
                                                    Grant <span className="font-mono">roles/storage.objectViewer</span> (<span className="font-mono">storage.objects.list</span> &amp;{' '}
                                                    <span className="font-mono">storage.objects.get</span>) on <span className="font-mono">gs://{p.bucketName}</span>.
                                                </div>
                                            )}
                                        </td>
                                        <td className="px-4 py-3">
                                            <Switch
                                                checked={shown}
                                                onChange={(on) => setShown(s.key, on)}
                                                label={shown ? 'Shown' : 'Hidden'}
                                                aria-label={`Show ${s.label} (${s.key}) in Browse`}
                                            />
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <div className="inline-flex flex-wrap items-center justify-end gap-1">
                                                {p && (
                                                    <Button
                                                        size="xs"
                                                        variant={health.status === 'failed' ? 'secondary' : 'ghost'}
                                                        disabled={syncing || p.loading}
                                                        aria-label={`Retry sync for ${s.label}`}
                                                        onClick={onSyncAll}
                                                    >
                                                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                                                        Retry
                                                    </Button>
                                                )}
                                                {removable && (
                                                    <>
                                                        <Button
                                                            size="xs"
                                                            variant="ghost"
                                                            aria-label={`Edit ${s.label}`}
                                                            onClick={() => startEdit(s)}
                                                        >
                                                            <Pencil className="h-3 w-3" aria-hidden="true" />
                                                            Edit
                                                        </Button>
                                                        <Button
                                                            size="xs"
                                                            variant="ghost"
                                                            aria-label={`Remove ${s.label}`}
                                                            onClick={() => (p.type === 'gcs' ? removeGCSBucket(p.bucketName) : removeAWSBucket(p.bucketName))}
                                                        >
                                                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                                            Remove
                                                        </Button>
                                                    </>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            </Panel>

            <Panel
                variant="editorial"
                title={editingSource ? `Edit source: ${editingSource.label}` : 'Register a source'}
                titleAs="h2"
                subtitle="Point Prism at a GCS or S3 bucket once. New runs sync automatically and are saved in this browser."
            >
                <div className="grid gap-4 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
                    <div>
                        <Label surface="light" id={storageLabelId}>
                            Storage
                        </Label>
                        <ToggleGroup
                            size="xs"
                            aria-labelledby={storageLabelId}
                            value={connectionType}
                            onChange={setConnectionType}
                            options={[
                                { value: 'gcs', label: 'GCS' },
                                { value: 'aws', label: 'S3' },
                            ]}
                        />
                    </div>
                    <div>
                        <Label surface="light" htmlFor="rs-source-name">
                            Name
                        </Label>
                        <Input surface="light" id="rs-source-name" value={newBucketAlias} placeholder="e.g. Nightly pipeline" onChange={(e) => setNewBucketAlias(e.target.value)} />
                    </div>
                    <div>
                        <Label surface="light" htmlFor="rs-source-bucket">
                            Bucket
                        </Label>
                        <Input
                            surface="light"
                            id="rs-source-bucket"
                            value={newBucketName}
                            placeholder={connectionType === 'aws' ? 's3-bucket-name' : 'gs://bucket-name'}
                            onChange={(e) => setNewBucketName(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && newBucketName && add()}
                        />
                    </div>
                    <div className="flex items-center gap-2">
                        {editingSource && (
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                    setEditingSource(null);
                                    setNewBucketAlias?.('');
                                    setNewBucketName?.('');
                                }}
                            >
                                Cancel
                            </Button>
                        )}
                        <Button size="sm" onClick={add} disabled={gcsLoading || !newBucketName} isLoading={gcsLoading}>
                            {!gcsLoading && <Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                            {editingSource ? 'Save source' : 'Register'}
                        </Button>
                    </div>
                </div>
                {/* Always in the page, so what Register reports is read out when it appears. */}
                <div aria-live="polite">
                    {registerTried && gcsError && <p className="mt-3 text-xs text-red-700">{gcsError}</p>}
                    {addedEmpty ? (
                        <p className="mt-3 text-xs text-amber-800">
                            Registered {addedEmpty.label}, but Prism found no benchmark reports in it. Check the bucket name and that it holds report files; remove it if it’s the wrong one.
                        </p>
                    ) : (
                        registerTried && gcsSuccess && <p className="mt-3 text-xs text-emerald-700">{gcsSuccess}</p>
                    )}
                </div>
                <div className="mt-4 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-3.5 text-xs text-zinc-700">
                    <div className="label-caps text-zinc-500">Required bucket permissions</div>
                    {connectionType === 'aws' ? (
                        <p className="mt-1">
                            Grant read access (<span className="font-mono">s3:ListBucket</span> on the bucket and <span className="font-mono">s3:GetObject</span> on{' '}
                            <span className="font-mono">arn:aws:s3:::{sampleBucket}/*</span>) so Prism can discover and fetch benchmark reports.
                        </p>
                    ) : (
                        <div className="mt-1 space-y-2">
                            <p>
                                Grant <span className="font-mono font-medium text-zinc-900">roles/storage.objectViewer</span> (requires both{' '}
                                <span className="font-mono">storage.objects.list</span> to discover reports and <span className="font-mono">storage.objects.get</span> to read them) to the Prism
                                server service account or <span className="font-mono">allUsers</span> for public buckets:
                            </p>
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white px-3 py-2 font-mono text-tiny text-zinc-800">
                                <span className="truncate">{gcloudCmd}</span>
                                <CopyButton text={gcloudCmd} label="Copy gcloud command" size="xs" />
                            </div>
                        </div>
                    )}
                </div>
            </Panel>
        </div>
    );
}
