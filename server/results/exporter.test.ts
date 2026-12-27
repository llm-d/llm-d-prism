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

import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import { unzipSync, strFromU8 } from 'fflate';
import {
    syncPayloadMetadataToRawReport,
    serializeRawReportToYaml,
    createRunZipBuffer,
    getBRV02StageFilename,
    resolveSafeAttachmentName,
} from './exporter.ts';
import { PrismResultPayload } from './api.ts';

interface ParsedExportReport {
    scenario: {
        stack: Array<{
            standardized: {
                accelerator: {
                    model: string;
                    count: number;
                };
            };
        }>;
    };
}

describe('server exporter syncPayloadMetadataToRawReport', () => {
    it('exports a .v1.json payload where hardware: { hardware_name: "TPU v7x", accelerator_count: 4 } and raw_report has no accelerator.count, producing YAML with accelerator.count: 4 and accelerator.model: "TPU v7x"', () => {
        const payload: PrismResultPayload = {
            runId: '11111111-1111-4111-8111-111111111111',
            runLabel: 'Run TPU v7x Explicit Count',
            model_name: 'qwen3-32b',
            format: 'brv02',
            hardware: { hardware_name: 'TPU v7x', accelerator_count: 4 },
            entries: [{
                run_id: '11111111-1111-4111-8111-111111111112',
                filename: 'stage_0.yaml',
                raw_report: {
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
                },
            }],
        };

        const synced = syncPayloadMetadataToRawReport(payload.entries[0].raw_report, payload);
        const yamlStr = serializeRawReportToYaml(synced);
        const parsedBack = yaml.load(yamlStr) as ParsedExportReport;

        expect(parsedBack.scenario.stack[0].standardized.accelerator.model).toBe('TPU v7x');
        expect(parsedBack.scenario.stack[0].standardized.accelerator.count).toBe(4);
    });

    it('exports a payload where hardware: { hardware_name: "TPU v7x" } (no accelerator_count) and raw_report has accelerator: { model: "tpu7x-2x2x1" }, preserving/setting accelerator.count: 4 in exported YAML', () => {
        const payload = {
            runId: '22222222-2222-4222-8222-222222222222',
            runLabel: 'Run TPU v7x Topology Count',
            model_name: 'qwen3-32b',
            format: 'brv02' as const,
            hardware: { hardware_name: 'TPU v7x' },
            entries: [{
                run_id: '22222222-2222-4222-8222-222222222223',
                filename: 'stage_0.yaml',
                raw_report: {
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
                },
            }],
        } as unknown as PrismResultPayload;

        const synced = syncPayloadMetadataToRawReport(payload.entries[0].raw_report, payload);
        const yamlStr = serializeRawReportToYaml(synced);
        const parsedBack = yaml.load(yamlStr) as ParsedExportReport;

        expect(parsedBack.scenario.stack[0].standardized.accelerator.model).toBe('TPU v7x');
        expect(parsedBack.scenario.stack[0].standardized.accelerator.count).toBe(4);
    });

    it('createRunZipBuffer syncs payload metadata into constituent entries', () => {
        const payload: PrismResultPayload = {
            runId: '33333333-3333-4333-8333-333333333333',
            runLabel: 'Run TPU Zip',
            model_name: 'qwen3-32b',
            format: 'brv02',
            hardware: { hardware_name: 'TPU v7x', accelerator_count: 4 },
            entries: [{
                run_id: '33333333-3333-4333-8333-333333333334',
                filename: 'stage_0.yaml',
                prism_stage_index: 0,
                raw_report: {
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
                },
            }],
        };

        const { buffer, filename } = createRunZipBuffer(payload);
        expect(filename).toContain('.zip');
        expect(buffer.length).toBeGreaterThan(0);
    });
    it('keeps per-replica counts when exporting a multi-replica P/D run whose total matches the payload', () => {
        const engine = (role: string, replicas: number, count: number) => ({
            standardized: {
                kind: 'inference_engine',
                role,
                replicas,
                model: { name: 'qwen3-32b' },
                accelerator: { model: 'H100', count },
            },
        });
        const payload = {
            runId: '33333333-3333-4333-8333-333333333331',
            runLabel: 'Run P/D',
            model_name: 'qwen3-32b',
            format: 'brv02',
            hardware: { hardware_name: 'H100', accelerator_count: 6 },
            entries: [{
                run_id: '33333333-3333-4333-8333-333333333332',
                filename: 'stage_0.yaml',
                raw_report: { version: '0.2', scenario: { stack: [engine('prefill', 2, 1), engine('decode', 1, 4)] } },
            }],
        } as unknown as PrismResultPayload;

        const synced = syncPayloadMetadataToRawReport(payload.entries[0].raw_report, payload);
        const parsedBack = yaml.load(serializeRawReportToYaml(synced)) as ParsedExportReport;
        expect(parsedBack.scenario.stack.map(c => c.standardized.accelerator.count)).toEqual([1, 4]);
    });

    it('does not shrink a multi-replica stack when the payload has no explicit count', () => {
        const payload = {
            runId: '44444444-4444-4444-8444-444444444441',
            runLabel: 'Run replicas',
            model_name: 'qwen3-32b',
            format: 'brv02',
            hardware: { hardware_name: 'H100' },
            entries: [{
                run_id: '44444444-4444-4444-8444-444444444442',
                filename: 'stage_0.yaml',
                raw_report: {
                    version: '0.2',
                    scenario: { stack: [{ standardized: { kind: 'inference_engine', role: 'replica', replicas: 2, accelerator: { model: 'H100', count: 4 } } }] },
                },
            }],
        } as unknown as PrismResultPayload;

        const synced = syncPayloadMetadataToRawReport(payload.entries[0].raw_report, payload);
        const parsedBack = yaml.load(serializeRawReportToYaml(synced)) as ParsedExportReport;
        expect(parsedBack.scenario.stack[0].standardized.accelerator.count).toBe(4);
    });
});

function dataUriFor(text: string): string {
    return `data:text/plain;base64,${Buffer.from(text, 'utf-8').toString('base64')}`;
}

function makeZipSafetyPayload(overrides: Record<string, unknown>): PrismResultPayload {
    return {
        runId: '55555555-5555-4555-8555-555555555555',
        runLabel: 'Export Safety',
        model_name: 'qwen3-32b',
        format: 'brv02',
        hardware: { hardware_name: 'H100', accelerator_count: 8 },
        entries: [{
            run_id: '55555555-5555-4555-8555-555555555556',
            filename: 'stage_0.yaml',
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
                metadata: { marker: 'STAGE_ZERO_UNIQUE' },
            },
        }],
        ...overrides,
    } as unknown as PrismResultPayload;
}

function unzipEntries(buffer: Buffer): Record<string, string> {
    const raw = unzipSync(new Uint8Array(buffer));
    const decoded: Record<string, string> = {};
    Object.entries(raw).forEach(([name, bytes]) => {
        decoded[name] = strFromU8(bytes);
    });
    return decoded;
}

describe('createRunZipBuffer attachment entry safety', () => {
    const archivePrefix = 'Export_Safety-55555555/';

    it('keeps a dotted fallback extension when resolving a dot-only attachment key', () => {
        expect(resolveSafeAttachmentName('..', 'report.yaml', new Set(['report.yaml']))).toBe('report_1.yaml');
    });

    it('flattens path traversal manifest keys under the archive root and preserves content', () => {
        const traversalKeys = ['../../outside.txt', 'sub/../../escape.yaml', '..\\win.txt', '/abs/file.txt', '.hidden.txt', 'a..b.txt', '.', '..', '', 'bad\u0000\u001f\u007fname.txt'];
        const manifests: Record<string, string> = {};
        traversalKeys.forEach((key, idx) => {
            manifests[key] = dataUriFor(`manifest-content-${idx}`);
        });

        const { buffer, filename } = createRunZipBuffer(makeZipSafetyPayload({ manifests }));
        expect(filename).toBe('Export_Safety-55555555.zip');
        const entries = unzipEntries(buffer);
        const names = Object.keys(entries);

        expect(names).toHaveLength(traversalKeys.length + 1);
        names.forEach((name) => {
            expect(name.startsWith(archivePrefix)).toBe(true);
            expect(name).not.toContain('\\');
            expect(name.split('/')).not.toContain('..');
            expect(name.split('/')).not.toContain('.');
            const base = name.slice(archivePrefix.length);
            expect(base.length).toBeGreaterThan(0);
            expect(base.startsWith('.')).toBe(false);
            expect(base).not.toContain('..');
            expect(name.split('/').length).toBe(2);
        });
        expect(entries[`${archivePrefix}outside.txt`]).toBe('manifest-content-0');
        expect(entries[`${archivePrefix}sub_._._escape.yaml`]).toBe('manifest-content-1');
        expect(entries[`${archivePrefix}win.txt`]).toBe('manifest-content-2');
        expect(entries[`${archivePrefix}abs_file.txt`]).toBe('manifest-content-3');
        expect(entries[`${archivePrefix}hidden.txt`]).toBe('manifest-content-4');
        expect(entries[`${archivePrefix}a.b.txt`]).toBe('manifest-content-5');
        expect(entries[`${archivePrefix}manifest`]).toBe('manifest-content-6');
        expect(entries[`${archivePrefix}manifest_1`]).toBe('manifest-content-7');
        expect(entries[`${archivePrefix}manifest_2`]).toBe('manifest-content-8');
        expect(entries[`${archivePrefix}badname.txt`]).toBe('manifest-content-9');
    });

    it('exports free-text UI evidence labels and traversal evidence keys flat under evidence/', () => {
        const evidenceKeys = ['Grafana: Stage 1', 'CI/CD Run #42', '../../outside.txt', '..\\win.txt', '/abs/ev.txt', '.', '..', ''];
        const evidence: Record<string, string> = {};
        evidenceKeys.forEach((key, idx) => {
            evidence[key] = dataUriFor(`evidence-content-${idx}`);
        });

        const { buffer } = createRunZipBuffer(makeZipSafetyPayload({ evidence }));
        const entries = unzipEntries(buffer);
        const names = Object.keys(entries);
        const evidenceNames = names.filter((name) => name.startsWith(`${archivePrefix}evidence/`));

        expect(evidenceNames).toHaveLength(evidenceKeys.length);
        names.forEach((name) => {
            expect(name.startsWith(archivePrefix)).toBe(true);
            expect(name).not.toContain('\\');
            expect(name.split('/')).not.toContain('..');
        });
        evidenceNames.forEach((name) => {
            expect(name.slice(`${archivePrefix}evidence/`.length)).not.toContain('/');
        });
        const contents = Object.values(entries);
        evidenceKeys.forEach((_, idx) => {
            expect(contents).toContain(`evidence-content-${idx}`);
        });
        expect(entries[`${archivePrefix}evidence/Grafana_Stage_1`]).toBe('evidence-content-0');
        expect(entries[`${archivePrefix}evidence/CI_CD_Run_42`]).toBe('evidence-content-1');
        expect(entries[`${archivePrefix}evidence/outside.txt`]).toBe('evidence-content-2');
        expect(entries[`${archivePrefix}evidence/evidence`]).toBe('evidence-content-5');
        expect(entries[`${archivePrefix}evidence/evidence_1`]).toBe('evidence-content-6');
        expect(entries[`${archivePrefix}evidence/evidence_2`]).toBe('evidence-content-7');
    });

    it('protects generated stage YAML and the evidence folder name from manifest collisions', () => {
        const stageName = getBRV02StageFilename(0);
        const { buffer } = createRunZipBuffer(makeZipSafetyPayload({
            manifests: {
                [stageName]: dataUriFor('MANIFEST_OVERWRITE_ATTEMPT'),
                evidence: dataUriFor('MANIFEST_EVIDENCE_LOWER'),
                EVIDENCE: dataUriFor('MANIFEST_EVIDENCE_UPPER'),
            },
        }));
        const entries = unzipEntries(buffer);
        const names = Object.keys(entries);

        expect(entries[`${archivePrefix}${stageName}`]).toContain('STAGE_ZERO_UNIQUE');
        expect(entries[`${archivePrefix}${stageName}`]).not.toContain('MANIFEST_OVERWRITE_ATTEMPT');
        expect(names.filter((name) => name.startsWith(archivePrefix) && !name.startsWith(`${archivePrefix}evidence/`))).toHaveLength(4);
        expect(names.filter((name) => name.startsWith(`${archivePrefix}evidence/`))).toHaveLength(0);
        expect(entries[`${archivePrefix}evidence_1`]).toBe('MANIFEST_EVIDENCE_LOWER');
        expect(entries[`${archivePrefix}EVIDENCE_2`]).toBe('MANIFEST_EVIDENCE_UPPER');
        expect(entries[`${archivePrefix}${stageName.replace('.yaml', '_1.yaml')}`]).toBe('MANIFEST_OVERWRITE_ATTEMPT');

        const upperEntries = unzipEntries(createRunZipBuffer(makeZipSafetyPayload({
            manifests: { EVIDENCE: dataUriFor('ONLY_UPPER_EVIDENCE') },
        })).buffer);
        expect(upperEntries[`${archivePrefix}EVIDENCE_1`]).toBe('ONLY_UPPER_EVIDENCE');
    });

    it('deduplicates manifest and evidence keys case-insensitively after sanitization', () => {
        const collisionKeys = ['a/b.txt', 'a\\b.txt', 'Log.txt', 'log.txt', 'a.yaml', 'A.YAML'];
        const expectedNames = ['a_b.txt', 'a_b_1.txt', 'Log.txt', 'log_1.txt', 'a.yaml', 'A_1.YAML'];
        const manifests: Record<string, string> = {};
        const evidence: Record<string, string> = {};
        collisionKeys.forEach((key, idx) => {
            manifests[key] = dataUriFor(`manifest-dup-${idx}`);
            evidence[key] = dataUriFor(`evidence-dup-${idx}`);
        });

        const { buffer } = createRunZipBuffer(makeZipSafetyPayload({ manifests, evidence }));
        const entries = unzipEntries(buffer);
        const names = Object.keys(entries);
        const rootNames = names.filter((name) => name.startsWith(archivePrefix) && !name.startsWith(`${archivePrefix}evidence/`));
        const evidenceNames = names.filter((name) => name.startsWith(`${archivePrefix}evidence/`));

        expect(rootNames).toHaveLength(collisionKeys.length + 1);
        expect(evidenceNames).toHaveLength(collisionKeys.length);
        expect(new Set(rootNames.map((name) => name.toLowerCase())).size).toBe(rootNames.length);
        expect(new Set(evidenceNames.map((name) => name.toLowerCase())).size).toBe(evidenceNames.length);
        expectedNames.forEach((name, idx) => {
            expect(entries[`${archivePrefix}${name}`]).toBe(`manifest-dup-${idx}`);
            expect(entries[`${archivePrefix}evidence/${name}`]).toBe(`evidence-dup-${idx}`);
        });
    });

    it('keeps safe extensions and caps long deduplicated attachment names at 200 characters', () => {
        const rawKeys = [`${'a'.repeat(260)}.yaml`, `${'a'.repeat(260)}x.yaml`];
        const manifests: Record<string, string> = {};
        rawKeys.forEach((key, idx) => {
            manifests[key] = dataUriFor(`LONG_MANIFEST_${idx}`);
        });

        const { buffer } = createRunZipBuffer(makeZipSafetyPayload({ manifests }));
        const entries = unzipEntries(buffer);
        const rootNames = Object.keys(entries)
            .filter((name) => name.startsWith(archivePrefix) && !name.startsWith(`${archivePrefix}evidence/`))
            .filter((name) => name !== `${archivePrefix}${getBRV02StageFilename(0)}`);

        expect(rootNames).toHaveLength(2);
        rootNames.forEach((name) => {
            const base = name.slice(archivePrefix.length);
            expect(base.length).toBeLessThanOrEqual(200);
            expect(base.endsWith('.yaml')).toBe(true);
        });
        expect(entries[`${archivePrefix}${'a'.repeat(195)}.yaml`]).toBe('LONG_MANIFEST_0');
        expect(entries[`${archivePrefix}${'a'.repeat(193)}_1.yaml`]).toBe('LONG_MANIFEST_1');
    });

    it('clips trailing-dot extensions and unsafe extensions before deduplicating', () => {
        const manifests = {
            'foo.yaml_': dataUriFor('TRAILING_0'),
            'foo.yaml__': dataUriFor('TRAILING_1'),
            'report.toolongextensionname123': dataUriFor('EXT_0'),
            'report.toolongextensionname123 ': dataUriFor('EXT_1'),
        };

        const { buffer } = createRunZipBuffer(makeZipSafetyPayload({ manifests }));
        const entries = unzipEntries(buffer);
        expect(entries[`${archivePrefix}foo.yaml`]).toBe('TRAILING_0');
        expect(entries[`${archivePrefix}foo_1.yaml`]).toBe('TRAILING_1');
        expect(entries[`${archivePrefix}report.toolongextensionname123`]).toBe('EXT_0');
        expect(entries[`${archivePrefix}report.toolongextensionname123_1`]).toBe('EXT_1');
    });
});
