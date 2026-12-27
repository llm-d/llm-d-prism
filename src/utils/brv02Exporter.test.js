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

/* @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import yaml from 'js-yaml';
import { unzipSync, strFromU8 } from 'fflate';
import {
    getRawPrismCloudPayload,
    syncMetadataToStageRawReport,
    serializeRawReportToYaml,
    downloadRunBRV02,
    getBRV02StageFilename,
    resolveSafeAttachmentName,
} from './brv02Exporter.js';

describe('brv02Exporter', () => {
    describe('getRawPrismCloudPayload', () => {
        it('properly extracts hardware.hardware_name as a string and hardware.accelerator_count as a number when hardware is an object', () => {
            const stat = {
                runId: '11111111-1111-4111-8111-111111111111',
                runLabel: 'Test Object Hardware Run',
                model: 'qwen3-32b',
                hardware: { hardware_name: 'TPU v7x', accelerator_count: 4 },
                data: [{
                    prism_stage_index: 0,
                    raw_report: {
                        version: '0.2',
                        scenario: {
                            stack: [{
                                standardized: {
                                    model: { name: 'qwen3-32b' },
                                    accelerator: { model: 'Unknown' },
                                },
                            }],
                        },
                    },
                }],
            };

            const payload = getRawPrismCloudPayload(stat);
            expect(payload.hardware).toEqual({
                hardware_name: 'TPU v7x',
                accelerator_count: 4,
            });
            expect(typeof payload.hardware.hardware_name).toBe('string');
            expect(typeof payload.hardware.accelerator_count).toBe('number');
        });
    });

    describe('syncMetadataToStageRawReport and export serialization', () => {
        it('exports a payload where hardware: { hardware_name: "TPU v7x", accelerator_count: 4 } and raw_report has no accelerator.count, producing YAML with accelerator.count: 4 and accelerator.model: "TPU v7x"', () => {
            const payload = {
                runId: '22222222-2222-4222-8222-222222222222',
                runLabel: 'Sync Explicit Count',
                model_name: 'qwen3-32b',
                hardware: { hardware_name: 'TPU v7x', accelerator_count: 4 },
            };

            const rawReport = {
                version: '0.2',
                scenario: {
                    stack: [{
                        standardized: {
                            role: 'aggregate',
                            model: { name: 'qwen3-32b' },
                            accelerator: { model: 'Unknown' },
                        },
                    }],
                },
            };

            const synced = syncMetadataToStageRawReport(rawReport, payload);
            const yamlStr = serializeRawReportToYaml(synced);
            const parsedBack = yaml.load(yamlStr);

            expect(parsedBack.scenario.stack[0].standardized.accelerator.model).toBe('TPU v7x');
            expect(parsedBack.scenario.stack[0].standardized.accelerator.count).toBe(4);
        });

        it('exports a payload where hardware: { hardware_name: "TPU v7x" } (no accelerator_count) and raw_report has accelerator: { model: "tpu7x-2x2x1" }, preserving/setting accelerator.count: 4 in exported YAML', () => {
            const payload = {
                runId: '33333333-3333-4333-8333-333333333333',
                runLabel: 'Sync Topology Count',
                model_name: 'qwen3-32b',
                hardware: { hardware_name: 'TPU v7x' },
            };

            const rawReport = {
                version: '0.2',
                scenario: {
                    stack: [{
                        standardized: {
                            role: 'aggregate',
                            model: { name: 'qwen3-32b' },
                            accelerator: { model: 'tpu7x-2x2x1' },
                        },
                    }],
                },
            };

            const synced = syncMetadataToStageRawReport(rawReport, payload);
            const yamlStr = serializeRawReportToYaml(synced);
            const parsedBack = yaml.load(yamlStr);

            expect(parsedBack.scenario.stack[0].standardized.accelerator.model).toBe('TPU v7x');
            expect(parsedBack.scenario.stack[0].standardized.accelerator.count).toBe(4);
        });
    });
});

function dataUriFor(text) {
    return `data:text/plain;base64,${btoa(text)}`;
}

function makePayload(overrides = {}) {
    return {
        runId: '66666666-6666-4666-8666-666666666666',
        runLabel: 'BRV02 Safety',
        entries: [{
            run_id: '66666666-6666-4666-8666-666666666667',
            prism_stage_index: 0,
            raw_report: {
                version: '0.2',
                scenario: {
                    stack: [{
                        standardized: {
                            role: 'aggregate',
                            model: { name: 'qwen3-32b' },
                            accelerator: { model: 'H100', count: 8 },
                        },
                    }],
                },
                metadata: { marker: 'BRV02_STAGE_ZERO_UNIQUE' },
            },
        }],
        ...overrides,
    };
}

async function captureZip(payload) {
    let capturedBlob = null;
    let capturedFilename = '';
    const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
        capturedBlob = blob;
        return 'blob:test';
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
        capturedFilename = this.download;
    });
    const anchorAppendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
    const anchorRemoveSpy = vi.spyOn(document.body, 'removeChild').mockImplementation((node) => node);
    try {
        downloadRunBRV02(payload);
    } finally {
        createObjectURLSpy.mockRestore();
        revokeSpy.mockRestore();
        clickSpy.mockRestore();
        anchorAppendSpy.mockRestore();
        anchorRemoveSpy.mockRestore();
    }
    const bytes = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new Uint8Array(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(capturedBlob);
    });
    const entries = {};
    Object.entries(unzipSync(bytes)).forEach(([name, content]) => {
        entries[name] = strFromU8(content);
    });
    return { filename: capturedFilename, entries };
}

describe('brv02Exporter ZIP entry safety', () => {
    const archivePrefix = 'BRV02_Safety-66666666/';

    it('keeps a dotted fallback extension when resolving a dot-only attachment key', () => {
        expect(resolveSafeAttachmentName('..', 'report.yaml', new Set(['report.yaml']))).toBe('report_1.yaml');
    });

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('flattens traversal and free-text keys for manifests, attachedEvidence and evidence', async () => {
        const payload = makePayload({
            manifests: {
                '../../outside.txt': dataUriFor('brv-manifest-0'),
                '..\\win.txt': dataUriFor('brv-manifest-1'),
                'Log.txt': dataUriFor('brv-manifest-2'),
                'log.txt': dataUriFor('brv-manifest-3'),
            },
            attachedEvidence: [
                { name: '../../attached.txt', content: 'brv-attached-0' },
                { name: 'Grafana: Stage 1', content: 'brv-attached-1' },
            ],
            evidence: {
                'CI/CD Run #42': dataUriFor('brv-evidence-0'),
                '../../escape.txt': dataUriFor('brv-evidence-1'),
                'Log.txt': dataUriFor('brv-evidence-2'),
                'log.txt': dataUriFor('brv-evidence-3'),
            },
        });

        const { filename, entries } = await captureZip(payload);
        expect(filename).toBe('BRV02_Safety-66666666.zip');
        const names = Object.keys(entries);
        expect(names.length).toBe(1 + 4 + 2 + 4);
        names.forEach((name) => {
            expect(name.startsWith(archivePrefix)).toBe(true);
            expect(name).not.toContain('\\');
            expect(name.split('/')).not.toContain('..');
        });
        const rootNames = names.filter((name) => !name.startsWith(`${archivePrefix}evidence/`));
        const evidenceNames = names.filter((name) => name.startsWith(`${archivePrefix}evidence/`));
        expect(rootNames).toHaveLength(5);
        expect(evidenceNames).toHaveLength(6);
        expect(new Set(rootNames.map((name) => name.toLowerCase())).size).toBe(rootNames.length);
        expect(new Set(evidenceNames.map((name) => name.toLowerCase())).size).toBe(evidenceNames.length);
        evidenceNames.forEach((name) => {
            expect(name.slice(`${archivePrefix}evidence/`.length)).not.toContain('/');
        });
        expect(entries[`${archivePrefix}outside.txt`]).toBe('brv-manifest-0');
        expect(entries[`${archivePrefix}win.txt`]).toBe('brv-manifest-1');
        expect(entries[`${archivePrefix}Log.txt`]).toBe('brv-manifest-2');
        expect(entries[`${archivePrefix}log_1.txt`]).toBe('brv-manifest-3');
        expect(entries[`${archivePrefix}evidence/attached.txt`]).toBe('brv-attached-0');
        expect(entries[`${archivePrefix}evidence/Grafana_Stage_1`]).toBe('brv-attached-1');
        expect(entries[`${archivePrefix}evidence/CI_CD_Run_42`]).toBe('brv-evidence-0');
        expect(entries[`${archivePrefix}evidence/escape.txt`]).toBe('brv-evidence-1');
        expect(entries[`${archivePrefix}evidence/Log.txt`]).toBe('brv-evidence-2');
        expect(entries[`${archivePrefix}evidence/log_1.txt`]).toBe('brv-evidence-3');
    });

    it('protects generated stage YAML and reserves the evidence folder name', async () => {
        const stageName = getBRV02StageFilename(0);
        const { entries } = await captureZip(makePayload({
            manifests: {
                [stageName]: dataUriFor('BRV_MANIFEST_OVERWRITE'),
                evidence: dataUriFor('BRV_MANIFEST_EVIDENCE_LOWER'),
                EVIDENCE: dataUriFor('BRV_MANIFEST_EVIDENCE_UPPER'),
            },
        }));
        const names = Object.keys(entries);
        expect(entries[`${archivePrefix}${stageName}`]).toContain('BRV02_STAGE_ZERO_UNIQUE');
        expect(entries[`${archivePrefix}${stageName}`]).not.toContain('BRV_MANIFEST_OVERWRITE');
        expect(names.filter((name) => !name.startsWith(`${archivePrefix}evidence/`))).toHaveLength(4);
        expect(names.filter((name) => name.startsWith(`${archivePrefix}evidence/`))).toHaveLength(0);
        expect(entries[`${archivePrefix}evidence_1`]).toBe('BRV_MANIFEST_EVIDENCE_LOWER');
        expect(entries[`${archivePrefix}EVIDENCE_2`]).toBe('BRV_MANIFEST_EVIDENCE_UPPER');
        expect(entries[`${archivePrefix}${stageName.replace('.yaml', '_1.yaml')}`]).toBe('BRV_MANIFEST_OVERWRITE');

        const upper = await captureZip(makePayload({
            manifests: { EVIDENCE: dataUriFor('BRV_ONLY_UPPER_EVIDENCE') },
        }));
        expect(upper.entries[`${archivePrefix}EVIDENCE_1`]).toBe('BRV_ONLY_UPPER_EVIDENCE');
    });

    it('keeps raw text inline manifests and evidence through safe names', async () => {
        const { entries } = await captureZip(makePayload({
            manifests: { 'raw/note.txt': 'RAW_MANIFEST' },
            evidence: { 'raw:run.log': 'RAW_EVIDENCE' },
        }));
        expect(entries[`${archivePrefix}raw_note.txt`]).toBe('RAW_MANIFEST');
        expect(entries[`${archivePrefix}evidence/raw_run.log`]).toBe('RAW_EVIDENCE');
        expect(Object.keys(entries)).toHaveLength(3);
    });

    it('deduplicates mixed-case root and evidence collisions with exact names', async () => {
        const keys = ['Log.txt', 'log.txt', 'a.yaml', 'A.YAML'];
        const expectedNames = ['Log.txt', 'log_1.txt', 'a.yaml', 'A_1.YAML'];
        const manifests = {};
        const evidence = {};
        keys.forEach((key, idx) => {
            manifests[key] = dataUriFor(`mix-m-${idx}`);
            evidence[key] = dataUriFor(`mix-e-${idx}`);
        });

        const { entries } = await captureZip(makePayload({ manifests, evidence }));
        expect(Object.keys(entries)).toHaveLength(1 + keys.length * 2);
        expectedNames.forEach((name, idx) => {
            expect(entries[`${archivePrefix}${name}`]).toBe(`mix-m-${idx}`);
            expect(entries[`${archivePrefix}evidence/${name}`]).toBe(`mix-e-${idx}`);
        });
    });

    it('falls back to manifest and evidence names for empty or dot-only keys', async () => {
        const { entries } = await captureZip(makePayload({
            manifests: { '': dataUriFor('inline-m-0'), '..': dataUriFor('inline-m-1') },
            evidence: { '': dataUriFor('inline-e-0'), '..': dataUriFor('inline-e-1') },
        }));
        expect(entries[`${archivePrefix}manifest`]).toBe('inline-m-0');
        expect(entries[`${archivePrefix}manifest_1`]).toBe('inline-m-1');
        expect(entries[`${archivePrefix}evidence/evidence`]).toBe('inline-e-0');
        expect(entries[`${archivePrefix}evidence/evidence_1`]).toBe('inline-e-1');
        expect(Object.keys(entries)).toHaveLength(5);
    });

    it('keeps local attached files with empty, missing or dot-only names', async () => {
        const { entries } = await captureZip(makePayload({
            attachedManifests: [
                { name: '', content: 'local-m-0' },
                { name: '..', content: 'local-m-1' },
                { content: 'local-m-2' },
            ],
            attachedEvidence: [
                { name: '', content: 'local-e-0' },
                { name: '..', content: 'local-e-1' },
                { content: 'local-e-2' },
            ],
        }));
        expect(entries[`${archivePrefix}manifest`]).toBe('local-m-0');
        expect(entries[`${archivePrefix}manifest_1`]).toBe('local-m-1');
        expect(entries[`${archivePrefix}manifest_2`]).toBe('local-m-2');
        expect(entries[`${archivePrefix}evidence/evidence`]).toBe('local-e-0');
        expect(entries[`${archivePrefix}evidence/evidence_1`]).toBe('local-e-1');
        expect(entries[`${archivePrefix}evidence/evidence_2`]).toBe('local-e-2');
        expect(Object.keys(entries)).toHaveLength(7);
    });

    it('strips control characters, normalizes dots, clips long names and preserves extensions', async () => {
        const manifests = {
            'bad\u0000name\u007f.txt': dataUriFor('CTRL'),
            '.hidden.txt': dataUriFor('HIDDEN'),
            'a..b.txt': dataUriFor('DOTRUN'),
            'foo.yaml_': dataUriFor('TRAIL_0'),
            'foo.yaml__': dataUriFor('TRAIL_1'),
            'report.toolongextensionname123': dataUriFor('EXT_0'),
            'report.toolongextensionname123 ': dataUriFor('EXT_1'),
        };
        [`${'a'.repeat(260)}.yaml`, `${'a'.repeat(260)}x.yaml`].forEach((key, idx) => {
            manifests[key] = dataUriFor(`LONG_${idx}`);
        });

        const { entries } = await captureZip(makePayload({ manifests }));
        expect(entries[`${archivePrefix}badname.txt`]).toBe('CTRL');
        expect(entries[`${archivePrefix}hidden.txt`]).toBe('HIDDEN');
        expect(entries[`${archivePrefix}a.b.txt`]).toBe('DOTRUN');
        expect(entries[`${archivePrefix}foo.yaml`]).toBe('TRAIL_0');
        expect(entries[`${archivePrefix}foo_1.yaml`]).toBe('TRAIL_1');
        expect(entries[`${archivePrefix}report.toolongextensionname123`]).toBe('EXT_0');
        expect(entries[`${archivePrefix}report.toolongextensionname123_1`]).toBe('EXT_1');
        expect(entries[`${archivePrefix}${'a'.repeat(195)}.yaml`]).toBe('LONG_0');
        expect(entries[`${archivePrefix}${'a'.repeat(193)}_1.yaml`]).toBe('LONG_1');
    });

    it('deduplicates local attached manifests against inline manifests case-insensitively', async () => {
        const { entries } = await captureZip(makePayload({
            attachedManifests: [{ name: 'Log.txt', content: 'LOCAL_LOG' }],
            manifests: { 'log.txt': dataUriFor('INLINE_LOG') },
        }));
        expect(entries[`${archivePrefix}Log.txt`]).toBe('LOCAL_LOG');
        expect(entries[`${archivePrefix}log_1.txt`]).toBe('INLINE_LOG');
        expect(Object.keys(entries)).toHaveLength(3);
    });

    it('deduplicates local attached evidence against inline evidence in one namespace', async () => {
        const { entries } = await captureZip(makePayload({
            attachedEvidence: [{ name: 'Run.log', content: 'LOCAL_RUN' }],
            evidence: { 'run.log': dataUriFor('INLINE_RUN') },
        }));
        expect(entries[`${archivePrefix}evidence/Run.log`]).toBe('LOCAL_RUN');
        expect(entries[`${archivePrefix}evidence/run_1.log`]).toBe('INLINE_RUN');
        expect(Object.keys(entries)).toHaveLength(3);
    });
});
