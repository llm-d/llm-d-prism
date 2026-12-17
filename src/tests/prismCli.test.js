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

import { Buffer } from 'node:buffer';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import yaml from 'js-yaml';
import { runPrismCli, DEFAULT_API_URL } from '../../cli/prism.ts';
import { decodeShareLink } from '../utils/shareLinkEncoder.js';

function createSampleBrv02Report({
    model = 'meta-llama/Llama-3.1-70B-Instruct',
    hardware = 'H100',
    count = 8,
    tool = 'vLLM',
    toolVersion = 'v0.6.3',
    stageIndex = 0,
    outputTput = 1200,
    ttftMeanSec = 0.045,
    tpotMeanSec = 0.012,
    e2eMeanSec = 1.2,
    totalRequests = 100,
    failures = 0,
    extraNote = '',
} = {}) {
    return yaml.dump({
        version: '0.2',
        run: {
            uid: `stage-${stageIndex}`,
            eid: 'exp-123',
            description: `Run Stage ${stageIndex} ${extraNote}`.trim(),
            time: { start: '2026-11-06T12:00:00Z' },
        },
        scenario: {
            stack: [
                {
                    standardized: {
                        kind: 'inference_engine',
                        tool,
                        tool_version: toolVersion,
                        role: 'aggregate',
                        model: { name: model },
                        accelerator: {
                            model: hardware,
                            count,
                            parallelism: { tp: count },
                        },
                    },
                },
            ],
            load: {
                standardized: {
                    stage: stageIndex,
                    tool: 'inference-perf',
                    tool_version: 'v0.5.0',
                    input_seq_len: { value: 1024 },
                    output_seq_len: { value: 512 },
                    rate_qps: 10,
                    concurrency: 32,
                },
            },
        },
        results: {
            request_performance: {
                aggregate: {
                    requests: {
                        total: totalRequests,
                        failures,
                    },
                    throughput: {
                        output_token_rate: { mean: outputTput, units: 'tokens/s' },
                        input_token_rate: { mean: outputTput * 2, units: 'tokens/s' },
                        total_token_rate: { mean: outputTput * 3, units: 'tokens/s' },
                        request_rate: { mean: 10, units: 'queries/s' },
                    },
                    latency: {
                        time_to_first_token: { mean: ttftMeanSec, p50: ttftMeanSec, p99: ttftMeanSec * 1.5, units: 's' },
                        time_per_output_token: { mean: tpotMeanSec, p50: tpotMeanSec, p99: tpotMeanSec * 1.2, units: 's/token' },
                        request_latency: { mean: e2eMeanSec, p50: e2eMeanSec, p99: e2eMeanSec * 1.4, units: 's' },
                    },
                },
            },
        },
    });
}

describe('prism-results CLI (cli/prism.ts)', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-cli-test-'));
    });

    afterEach(() => {
        if (tmpDir && fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('initializes experiment.yaml from a multi-arm directory and scrubs PII', async () => {
        const arm1Dir = path.join(tmpDir, 'arm_01_baseline');
        const arm2Dir = path.join(tmpDir, 'arm_02_offload');
        fs.mkdirSync(arm1Dir, { recursive: true });
        fs.mkdirSync(arm2Dir, { recursive: true });

        fs.writeFileSync(
            path.join(arm1Dir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({
                outputTput: 1000,
                extraNote: 'HF_TOKEN=hf_abcdefghijklmnopqrstuvwxyz123456 on /Users/alice/work',
            }),
            'utf8'
        );
        fs.writeFileSync(
            path.join(arm2Dir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ outputTput: 1450 }),
            'utf8'
        );

        const stdoutLines = [];
        const res = await runPrismCli(
            [
                'init',
                tmpDir,
                '--experiment-label',
                'KV Offload Campaign',
                '--baseline',
                'arm_01_baseline',
                '--json',
            ],
            { stdout: (m) => stdoutLines.push(m) }
        );

        expect(res.exitCode).toBe(0);
        expect(res.payload.ok).toBe(true);
        expect(res.payload.discoveredArms).toHaveLength(2);
        expect(res.payload.piiReport.total_redactions).toBeGreaterThanOrEqual(2);
        expect(fs.existsSync(path.join(tmpDir, 'experiment.yaml'))).toBe(true);

        const writtenYaml = yaml.load(fs.readFileSync(path.join(tmpDir, 'experiment.yaml'), 'utf8'));
        expect(writtenYaml.experiment.label).toBe('KV Offload Campaign');
        expect(writtenYaml.arms).toHaveLength(2);
        expect(writtenYaml.arms[0].is_baseline).toBe(true);
    });

    it('returns exitCode 2 (NO_BRV02_STAGES_FOUND) in prism init when only raw inference-perf lifecycle metrics exist without BR v0.2 conversion', async () => {
        const rawDir = path.join(tmpDir, 'raw_inference_perf');
        fs.mkdirSync(rawDir, { recursive: true });
        fs.writeFileSync(
            path.join(rawDir, 'stage_0_lifecycle_metrics.json'),
            JSON.stringify({ load_summary: { count: 50, achieved_rate: 5.0 } }, null, 2),
            'utf8'
        );
        fs.writeFileSync(
            path.join(rawDir, 'config.yaml'),
            yaml.dump({ model: 'Qwen/Qwen3-32B' }),
            'utf8'
        );

        const res = await runPrismCli(['init', rawDir, '--json'], {
            stdout: () => {},
        });

        expect(res.exitCode).toBe(2);
        expect(res.payload.ok).toBe(false);
        expect(res.payload.error).toBe('NO_BRV02_STAGES_FOUND');
        expect(res.payload.message).toContain('stage_0_lifecycle_metrics.json');
        expect(res.payload.message).toContain('benchmark-report');
        expect(res.payload.message).toContain('-w inference-perf -b 0.2');
        expect(res.payload.remediation.detectedRawFiles).toContain('stage_0_lifecycle_metrics.json');
        expect(res.payload.remediation.installCommand).toBe('pip install llmd-benchmark-report');
        expect(res.payload.remediation.pythonModuleCommand).toContain(
            'python -m llmd_benchmark_report.cli'
        );
        // Should not write a broken experiment.yaml with 0 stages
        expect(fs.existsSync(path.join(rawDir, 'experiment.yaml'))).toBe(false);
    });

    it('supports single-shot prism init flags (--target-state unlisted, --label, --dco-signoff, --reviewers, --tags) and subcommand --help', async () => {
        const singleDir = path.join(tmpDir, 'single_run');
        fs.mkdirSync(singleDir, { recursive: true });
        fs.writeFileSync(
            path.join(singleDir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ model: 'google/gemma-4-E2B-it', hardware: 'nvidia-rtx-pro-6000', count: 1 }),
            'utf8'
        );

        const initRes = await runPrismCli(
            [
                'init',
                singleDir,
                '--target-state',
                'unlisted',
                '--experiment-label',
                'Gemma-4 Sweep',
                '--label',
                'Gemma-4 vLLM on RTX PRO 6000',
                '--dco-signoff',
                'Jane Doe <jane@example.com>',
                '--reviewers',
                'alice,bob',
                '--tags',
                'gke,sweep',
                '--json',
            ],
            { stdout: () => {} }
        );

        expect(initRes.exitCode).toBe(0);
        const writtenYaml = yaml.load(fs.readFileSync(path.join(singleDir, 'experiment.yaml'), 'utf8'));
        expect(writtenYaml.experiment.target_state).toBe('unlisted');
        expect(writtenYaml.experiment.dco_signoff).toBe('Jane Doe <jane@example.com>');
        expect(writtenYaml.experiment.requested_reviewers).toEqual(['alice', 'bob']);
        expect(writtenYaml.arms[0].run_label).toBe('Gemma-4 vLLM on RTX PRO 6000');
        expect(writtenYaml.arms[0].tags).toEqual(expect.arrayContaining(['gke', 'sweep']));

        // Rejects invalid --target-state locally with exitCode 2
        const badStateRes = await runPrismCli(['init', singleDir, '--target-state', 'private_draft', '--json'], {
            stdout: () => {},
        });
        expect(badStateRes.exitCode).toBe(2);
        expect(badStateRes.payload.error).toBe('INVALID_TARGET_STATE');

        // Subcommand --help prints subcommand usage, options, and examples
        const helpLines = [];
        const subHelpRes = await runPrismCli(['validate', '--help'], {
            stdout: (m) => helpLines.push(m),
        });
        expect(subHelpRes.exitCode).toBe(0);
        expect(subHelpRes.payload.subcommand).toBe('validate');
        expect(helpLines.join('\n')).toContain('Usage: prism validate [dir] [options]');
        expect(helpLines.join('\n')).toContain('--drop-failed-stages');

        const topHelpLines = [];
        const topHelpRes = await runPrismCli(['--help'], {
            stdout: (m) => topHelpLines.push(m),
        });
        expect(topHelpRes.exitCode).toBe(0);
        expect(topHelpRes.payload.subcommand).toBeNull();
        expect(topHelpLines.join('\n')).toContain('prism <command> --help');
    });

    it('scrubs PII across files and enforces --strict exit code 2 when redactions occur', async () => {
        const manifestPath = path.join(tmpDir, 'deployment.yaml');
        fs.writeFileSync(
            manifestPath,
            yaml.dump({
                apiVersion: 'apps/v1',
                kind: 'Deployment',
                metadata: { name: 'vllm-server' },
                spec: {
                    host: 'worker-01.corp.google.com',
                    nodeIp: '10.128.15.42',
                    contact: 'engineer@example.com',
                    hf_token: 'hf_1234567890abcdefghijklmnopqrstuv',
                    mountPath: '/home/johndoe/models/llama',
                },
            }),
            'utf8'
        );

        // 1. Strict mode exits with 2 when PII is detected
        const strictRes = await runPrismCli(['scrub', tmpDir, '--strict', '--json'], {
            stdout: () => {},
        });
        expect(strictRes.exitCode).toBe(2);
        expect(strictRes.payload.error).toBe('PII_DETECTED_STRICT');
        expect(strictRes.payload.piiReport.total_redactions).toBeGreaterThanOrEqual(4);
        expect(strictRes.payload.issueReport.newIssueUrl).toContain('https://github.com/llm-d/llm-d-prism/issues/new');

        // 2. Non-strict --in-place mode scrubs the file and exits with 0
        const inplaceRes = await runPrismCli(['scrub', tmpDir, '--in-place', '--json'], {
            stdout: () => {},
        });
        expect(inplaceRes.exitCode).toBe(0);
        expect(inplaceRes.payload.ok).toBe(true);

        const scrubbedText = fs.readFileSync(manifestPath, 'utf8');
        expect(scrubbedText).not.toContain('hf_1234567890abcdefghijklmnopqrstuv');
        expect(scrubbedText).not.toContain('worker-01.corp.google.com');
        expect(scrubbedText).not.toContain('10.128.15.42');
        expect(scrubbedText).not.toContain('/home/johndoe/');
        expect(scrubbedText).toContain('[REDACTED_SECRET]');

        // 3. Re-running --strict after --in-place scrubbing passes with exitCode 0
        const recheckRes = await runPrismCli(['scrub', tmpDir, '--strict', '--json'], {
            stdout: () => {},
        });
        expect(recheckRes.exitCode).toBe(0);
        expect(recheckRes.payload.piiReport.total_redactions).toBe(0);
    });

    it('validates offline and returns exit code 2 with self-repair remediation on missing hardware or 100% failed stages', async () => {
        const armDir = path.join(tmpDir, 'arm_invalid');
        fs.mkdirSync(armDir, { recursive: true });

        // Stage 0 has Unknown hardware; Stage 1 has 100% failed requests
        fs.writeFileSync(
            path.join(armDir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ hardware: 'Unknown', count: 0, stageIndex: 0 }),
            'utf8'
        );
        fs.writeFileSync(
            path.join(armDir, 'benchmark_report_stage_1.yaml'),
            createSampleBrv02Report({
                hardware: 'Unknown',
                count: 0,
                stageIndex: 1,
                totalRequests: 50,
                failures: 50,
            }),
            'utf8'
        );

        const failRes = await runPrismCli(['validate', armDir, '--json'], {
            stdout: () => {},
        });
        expect(failRes.exitCode).toBe(2);
        expect(failRes.payload.ok).toBe(false);
        expect(failRes.payload.error).toBe('PREFLIGHT_VALIDATION_FAILED');
        expect(failRes.payload.arms[0].isValid).toBe(false);
        expect(failRes.payload.arms[0].remediation).toBeTruthy();
        expect(failRes.payload.arms[0].remediation.cliFlags).toContain('--hardware');
        expect(failRes.payload.arms[0].remediation.cliFlags).toContain('--drop-failed-stages');
        expect(failRes.payload.issueReport.newIssueUrl).toContain('https://github.com/llm-d/llm-d-prism/issues/new');

        // Self-repair using the suggested CLI flags!
        const repairedRes = await runPrismCli(
            [
                'validate',
                armDir,
                '--hardware',
                'H100',
                '--chips',
                '8',
                '--drop-failed-stages',
                '--json',
            ],
            { stdout: () => {} }
        );
        expect(repairedRes.exitCode).toBe(0);
        expect(repairedRes.payload.ok).toBe(true);
        expect(repairedRes.payload.arms[0].isValid).toBe(true);
        expect(repairedRes.payload.arms[0].stageCount).toBe(1);
    });

    it('blocks submit when --dco-signoff or --yes-user-approved is missing (exit code 2, zero fetch calls)', async () => {
        const armDir = path.join(tmpDir, 'arm_valid');
        fs.mkdirSync(armDir, { recursive: true });
        fs.writeFileSync(
            path.join(armDir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report(),
            'utf8'
        );

        const fetchMock = vi.fn();

        // Missing both --dco-signoff and --yes-user-approved
        const noSignoffRes = await runPrismCli(['submit', armDir, '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
        });
        expect(noSignoffRes.exitCode).toBe(2);
        expect(noSignoffRes.payload.error).toBe('USER_SIGNOFF_REQUIRED');
        expect(noSignoffRes.payload.preflightSummary).toBeTruthy();
        expect(noSignoffRes.payload.piiReport).toBeTruthy();
        expect(fetchMock).not.toHaveBeenCalled();

        // Has --dco-signoff, but missing --yes-user-approved
        const noApprovalRes = await runPrismCli(
            ['submit', armDir, '--dco-signoff', 'Jane Doe <jane@example.com>', '--json'],
            {
                stdout: () => {},
                fetchImpl: fetchMock,
            }
        );
        expect(noApprovalRes.exitCode).toBe(2);
        expect(noApprovalRes.payload.error).toBe('USER_SIGNOFF_REQUIRED');
        expect(fetchMock).not.toHaveBeenCalled();

        // Has --yes-user-approved, but missing --dco-signoff
        const noDcoRes = await runPrismCli(['submit', armDir, '--yes-user-approved', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
        });
        expect(noDcoRes.exitCode).toBe(2);
        expect(noDcoRes.payload.error).toBe('DCO_SIGNOFF_REQUIRED');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('executes two-pass baseline upload, propagates baseline_run_id, chains /review fallback, and generates shareUrl', async () => {
        const arm1Dir = path.join(tmpDir, 'arm_01_baseline');
        const arm2Dir = path.join(tmpDir, 'arm_02_candidate');
        fs.mkdirSync(arm1Dir, { recursive: true });
        fs.mkdirSync(arm2Dir, { recursive: true });

        fs.writeFileSync(
            path.join(arm1Dir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ outputTput: 1000 }),
            'utf8'
        );
        fs.writeFileSync(
            path.join(arm2Dir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ outputTput: 1500 }),
            'utf8'
        );

        await runPrismCli(
            [
                'init',
                tmpDir,
                '--experiment-id',
                '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
                '--experiment-label',
                'Two-Pass Test Campaign',
                '--baseline',
                'arm_01_baseline',
                '--json',
            ],
            { stdout: () => {} }
        );

        const assignedUuids = [
            '11111111-2222-4333-8444-555555555555',
            '66666666-7777-4888-9999-aaaaaaaaaaaa',
        ];
        let submitCount = 0;
        const postedPayloads = [];
        const reviewCalls = [];

        const fetchMock = vi.fn(async (url, init) => {
            const urlStr = String(url);
            if (urlStr.includes('/review')) {
                reviewCalls.push({ url: urlStr, body: JSON.parse(init.body) });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ success: true, state: 'public' }),
                };
            }
            const parsedBody = JSON.parse(init.body);
            postedPayloads.push({
                url: urlStr,
                headers: init.headers,
                body: parsedBody,
            });
            const assignedId = assignedUuids[submitCount++];
            // Simulate an older server that returns state: 'submitted_pending_review' even when targetState=public
            return {
                ok: true,
                status: 201,
                json: async () => ({
                    success: true,
                    runId: assignedId,
                    state: 'submitted_pending_review',
                }),
            };
        });

        const submitRes = await runPrismCli(
            [
                'submit',
                '-f',
                path.join(tmpDir, 'experiment.yaml'),
                '--publish',
                '--dco-signoff',
                'Jane Doe <jane@example.com>',
                '--yes-user-approved',
                '--json',
            ],
            {
                stdout: () => {},
                stderr: () => {},
                fetchImpl: fetchMock,
                authFilePath: path.join(tmpDir, 'empty-auth.json'),
                env: { PRISM_GITHUB_TOKEN: 'ghp_testtoken1234567890abcdefghij' },
            }
        );

        expect(submitRes.exitCode).toBe(0);
        expect(submitRes.payload.ok).toBe(true);
        expect(submitRes.payload.baselineRunId).toBe(assignedUuids[0]);
        expect(submitRes.payload.uploadedRunIds).toEqual(assignedUuids);

        // Verify two-pass baseline propagation
        expect(postedPayloads).toHaveLength(2);
        expect(postedPayloads[0].headers['X-Prism-Github-Token']).toBe('ghp_testtoken1234567890abcdefghij');
        expect(postedPayloads[0].body.dco_signoff.signed_off_by).toBe('Jane Doe <jane@example.com>');
        expect(postedPayloads[0].body.baseline_run_id).toBeUndefined();
        expect(postedPayloads[1].body.baseline_run_id).toBe(assignedUuids[0]);

        // Verify /review fallback was automatically chained for both runs
        expect(reviewCalls).toHaveLength(2);
        expect(reviewCalls[0].body.status).toBe('public');

        // Verify shareUrl uses ?view=results-store&benchmarks= and decodes back to the 2 server runIds
        expect(DEFAULT_API_URL).toBe('https://prism.llm-d.ai');
        expect(postedPayloads[0].url).toContain('https://prism.llm-d.ai/api/results');
        const parsedShareUrl = new URL(submitRes.payload.shareUrl);
        expect(parsedShareUrl.searchParams.get('view')).toBe('results-store');
        const benchmarksParam = parsedShareUrl.searchParams.get('benchmarks');
        expect(decodeShareLink(benchmarksParam)).toEqual(assignedUuids);
        expect(parsedShareUrl.searchParams.get('experimentId')).toBe('9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d');
    });

    it('compares runs, computes relative % deltas, evaluates SLOs, and outputs Markdown + shareUrl', async () => {
        const baseId = '11111111-2222-4333-8444-555555555555';
        const candId = '66666666-7777-4888-9999-aaaaaaaaaaaa';

        const mockRuns = {
            [baseId]: {
                runId: baseId,
                runLabel: 'vLLM Baseline',
                model_name: 'meta-llama/Llama-3.1-70B-Instruct',
                hardware: { hardware_name: 'H100', accelerator_count: 8 },
                entries: [
                    {
                        run_id: baseId,
                        filename: 'stage_0.yaml',
                        raw_report: yaml.load(
                            createSampleBrv02Report({
                                outputTput: 1000,
                                ttftMeanSec: 0.08, // 80 ms
                                tpotMeanSec: 0.02, // 20 ms
                            })
                        ),
                    },
                ],
            },
            [candId]: {
                runId: candId,
                runLabel: 'vLLM Prefix Cache Offload',
                model_name: 'meta-llama/Llama-3.1-70B-Instruct',
                hardware: { hardware_name: 'H100', accelerator_count: 8 },
                baseline_run_id: baseId,
                entries: [
                    {
                        run_id: candId,
                        filename: 'stage_0.yaml',
                        raw_report: yaml.load(
                            createSampleBrv02Report({
                                outputTput: 1500, // +50.0%
                                ttftMeanSec: 0.04, // 40 ms (-50.0%)
                                tpotMeanSec: 0.015, // 15 ms (-25.0%)
                            })
                        ),
                    },
                ],
            },
        };

        const fetchMock = vi.fn(async (url) => {
            const urlStr = String(url);
            const id = urlStr.split('/').pop();
            if (mockRuns[id]) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => mockRuns[id],
                };
            }
            return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
        });

        const compareRes = await runPrismCli(
            [
                'compare',
                baseId,
                candId,
                '--baseline',
                baseId,
                '--slo-ttft-ms',
                '100',
                '--slo-tpot-ms',
                '25',
                '--markdown',
                '--json',
            ],
            {
                stdout: () => {},
                fetchImpl: fetchMock,
            }
        );

        expect(compareRes.exitCode).toBe(0);
        expect(compareRes.payload.ok).toBe(true);
        expect(compareRes.payload.runs).toHaveLength(2);

        const candidateRow = compareRes.payload.runs[1];
        expect(candidateRow.deltas.throughputPct).toBeCloseTo(50, 1);
        expect(candidateRow.deltas.throughputFormatted).toBe('+50.0%');
        expect(candidateRow.deltas.ttftPct).toBeCloseTo(-50, 1);
        expect(candidateRow.deltas.tpotPct).toBeCloseTo(-25, 1);
        expect(candidateRow.sloPass).toBe(true);

        expect(compareRes.payload.markdown).toContain('| vLLM Baseline (Baseline) |');
        expect(compareRes.payload.markdown).toContain('+50.0%');
        expect(compareRes.payload.shareUrl).toContain('https://prism.llm-d.ai/?view=results-store&benchmarks=');
        const parsedCompareShare = new URL(compareRes.payload.shareUrl);
        expect(decodeShareLink(parsedCompareShare.searchParams.get('benchmarks'))).toEqual([baseId, candId]);
    });

    it('prints actionable arm errors, remediation hints, and dry-run preflight summary in human mode (without --json)', async () => {
        const armInvalidDir = path.join(tmpDir, 'arm_human_invalid');
        fs.mkdirSync(armInvalidDir, { recursive: true });
        fs.writeFileSync(
            path.join(armInvalidDir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ hardware: 'Unknown', count: 0 }),
            'utf8'
        );

        const stderrLines = [];
        const stdoutLines = [];
        const valFailRes = await runPrismCli(['validate', armInvalidDir], {
            stdout: (m) => stdoutLines.push(m),
            stderr: (m) => stderrLines.push(m),
        });
        expect(valFailRes.exitCode).toBe(2);
        const combinedErr = stderrLines.join('\n');
        expect(combinedErr).toContain("Arm 'arm_human_invalid'");
        expect(combinedErr).toContain('hardware');
        expect(combinedErr).toContain('Suggested CLI Flags:');
        expect(combinedErr).toContain('--hardware');

        // Human-mode submit --dry-run on a valid arm
        const armValidDir = path.join(tmpDir, 'arm_human_valid');
        fs.mkdirSync(armValidDir, { recursive: true });
        fs.writeFileSync(
            path.join(armValidDir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report({ extraNote: 'HF_TOKEN=hf_1234567890abcdefghijklmnop' }),
            'utf8'
        );

        const dryStdout = [];
        const dryRes = await runPrismCli(['submit', armValidDir, '--dry-run', '--publish'], {
            stdout: (m) => dryStdout.push(m),
        });
        expect(dryRes.exitCode).toBe(0);
        const combinedDryOut = dryStdout.join('\n');
        expect(combinedDryOut).toContain('Dry-run validation succeeded');
        expect(combinedDryOut).toContain('Target State: public');
        expect(combinedDryOut).toContain('Arms Ready: 1 arm(s), 1 stage(s)');
        expect(combinedDryOut).toMatch(/PII Redactions:\s+[1-9]\d*\s+item\(s\)\s+scrubbed/);
    });

    it('supports list, get, promote, review, and fork commands and scrubs diagnostics on API error', async () => {
        const sampleRunId = '11111111-2222-4333-8444-555555555555';
        const samplePayload = {
            runId: sampleRunId,
            runLabel: 'Original Run',
            model_name: 'meta-llama/Llama-3.1-70B-Instruct',
            hardware: { hardware_name: 'H100', accelerator_count: 8 },
            format: 'brv02',
            entries: [
                {
                    run_id: sampleRunId,
                    filename: 'stage_0.yaml',
                    raw_report: yaml.load(createSampleBrv02Report()),
                },
            ],
        };

        const fetchMock = vi.fn(async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/promote') || urlStr.endsWith('/review')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        success: true,
                        state: init?.body ? JSON.parse(init.body).status || 'submitted_pending_review' : 'submitted_pending_review',
                    }),
                };
            }
            if (urlStr.includes(`/api/results/${sampleRunId}`)) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => samplePayload,
                };
            }
            if (urlStr.includes('/api/results')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ results: [samplePayload] }),
                };
            }
            return { ok: false, status: 500, json: async () => ({ error: 'Server failure' }) };
        });

        // list
        const listRes = await runPrismCli(['list', '--model', 'Llama-3.1', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
        });
        expect(listRes.exitCode).toBe(0);
        expect(listRes.payload.count).toBe(1);

        // fork
        const forkedOut = path.join(tmpDir, 'forked.json');
        const forkRes = await runPrismCli(
            ['fork', sampleRunId, '--label', 'Forked Variant', '--tags', 'fork-test,v2', '-o', forkedOut, '--json'],
            {
                stdout: () => {},
                fetchImpl: fetchMock,
            }
        );
        expect(forkRes.exitCode).toBe(0);
        expect(forkRes.payload.payload.runLabel).toBe('Forked Variant');
        expect(forkRes.payload.payload.tags).toContain('fork-test');
        expect(forkRes.payload.payload.forked_from.original_run_id).toBe(sampleRunId);
        expect(fs.existsSync(forkedOut)).toBe(true);

        // Error reporting with scrubbed diagnostics
        const errorFetchMock = vi.fn(async () => {
            throw new Error('Auth failed with token hf_secret1234567890abcdefghij on host node1.corp.google.com');
        });
        const errRes = await runPrismCli(['get', sampleRunId, '--json'], {
            stdout: () => {},
            fetchImpl: errorFetchMock,
        });
        expect(errRes.exitCode).toBe(1);
        expect(errRes.payload.issueReport).toBeTruthy();
        expect(errRes.payload.issueReport.newIssueUrl).toContain('https://github.com/llm-d/llm-d-prism/issues/new');
        expect(JSON.stringify(errRes.payload.issueReport)).not.toContain('hf_secret1234567890abcdefghij');
        expect(JSON.stringify(errRes.payload.issueReport)).not.toContain('node1.corp.google.com');
        expect(JSON.stringify(errRes.payload.issueReport)).toContain('[REDACTED_SECRET]');
    });

    it('authenticates via prism login device flow (handling authorization_pending + slow_down), saves 0600 auth.json, and never echoes raw tokens', async () => {
        const authFile = path.join(tmpDir, 'config', 'prism', 'auth.json');
        const prismCliToken = 'prism_cli_v1.eyJ2IjoxLCJzdWIiOiJvY3RvY2F0In0.sig_happy_path_0123456789';
        const rawGithubToken = 'ghu_1234567890abcdefghijklmnopqrstuvwx';
        const sleepCalls = [];
        const stdoutLines = [];
        const stderrLines = [];
        let pollAttempt = 0;

        const fetchMock = vi.fn(async (url, init) => {
            const urlStr = String(url);
            if (urlStr === `${DEFAULT_API_URL}/api/auth/cli/config`) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        configured: true,
                        deviceFlowEnabled: true,
                        githubClientId: 'Iv23liTestClientId',
                        playgroundMode: false,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/device/code') {
                const body = JSON.parse(init.body);
                expect(body.client_id).toBe('Iv23liTestClientId');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        device_code: 'dev_code_abc123',
                        user_code: 'WDJB-MJHT',
                        verification_uri: 'https://github.com/login/device',
                        expires_in: 900,
                        interval: 5,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/oauth/access_token') {
                pollAttempt += 1;
                if (pollAttempt === 1) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({ error: 'authorization_pending' }),
                    };
                }
                if (pollAttempt === 2) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({ error: 'slow_down' }),
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ access_token: rawGithubToken, token_type: 'bearer' }),
                };
            }
            if (urlStr === `${DEFAULT_API_URL}/api/auth/cli/exchange`) {
                const body = JSON.parse(init.body);
                expect(body.github_token).toBe(rawGithubToken);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        token: prismCliToken,
                        token_type: 'Bearer',
                        expires_in: 28800,
                        expires_at: '2099-01-01T00:00:00.000Z',
                        audience: DEFAULT_API_URL,
                        user: { username: 'octocat', permission: 'user' },
                    }),
                };
            }
            return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
        });

        const res = await runPrismCli(['login', '--json'], {
            stdout: (m) => stdoutLines.push(m),
            stderr: (m) => stderrLines.push(m),
            fetchImpl: fetchMock,
            sleepFn: async (ms) => {
                sleepCalls.push(ms);
            },
            authFilePath: authFile,
            env: {},
        });

        expect(res.exitCode).toBe(0);
        expect(res.payload.ok).toBe(true);
        expect(res.payload.username).toBe('octocat');
        expect(res.payload.permission).toBe('user');
        expect(res.payload.expiresAt).toBe('2099-01-01T00:00:00.000Z');
        expect(res.payload.expiresIn).toBe(28800);
        expect(res.payload.authFile).toBe(authFile);

        // Verified authorization_pending (5s) then slow_down (+5s -> 10s)
        expect(sleepCalls).toEqual([5000, 10000]);

        // Instructions emitted to stderr in --json mode so stdout stays valid JSON
        expect(stderrLines.join('\n')).toContain('WDJB-MJHT');
        const parsedStdout = JSON.parse(stdoutLines.join('\n'));
        expect(parsedStdout.ok).toBe(true);

        // Raw tokens must NEVER appear in stdout, stderr, or JSON payload
        const allOutput = `${stdoutLines.join('\n')}\n${stderrLines.join('\n')}\n${JSON.stringify(res.payload)}`;
        expect(allOutput).not.toContain(prismCliToken);
        expect(allOutput).not.toContain(rawGithubToken);

        // auth.json exists, has 0600 perms, stores only Prism token keyed by origin (never GitHub token)
        expect(fs.existsSync(authFile)).toBe(true);
        const mode = fs.statSync(authFile).mode & 0o777;
        expect(mode).toBe(0o600);
        const storedRaw = fs.readFileSync(authFile, 'utf8');
        expect(storedRaw).not.toContain(rawGithubToken);
        const stored = JSON.parse(storedRaw);
        expect(stored.version).toBe(1);
        expect(stored.origins[DEFAULT_API_URL].token).toBe(prismCliToken);
        expect(stored.origins[DEFAULT_API_URL].username).toBe('octocat');
        expect(stored.origins[DEFAULT_API_URL].permission).toBe('user');
    });

    it('handles prism login error paths (access_denied, expired_token, timeout, deviceFlowEnabled=false, OVERSCOPED_GITHUB_TOKEN, 501, and playground mode)', async () => {
        const authFile = path.join(tmpDir, 'auth-errors.json');
        const fastSleep = async () => {};

        const makeBaseFetch = ({
            configBody = { configured: true, deviceFlowEnabled: true, githubClientId: 'Iv23liTest', playgroundMode: false },
            pollBody = { access_token: 'ghu_validtoken1234567890abcdef' },
            exchangeRes = { ok: true, status: 200, json: async () => ({ token: 'prism_cli_v1.a.b', user: { username: 'octo', permission: 'user' } }) },
        }) =>
            vi.fn(async (url) => {
                const urlStr = String(url);
                if (urlStr.endsWith('/api/auth/cli/config')) {
                    return { ok: true, status: 200, json: async () => configBody };
                }
                if (urlStr === 'https://github.com/login/device/code') {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            device_code: 'dc_err_1',
                            user_code: 'AAAA-BBBB',
                            verification_uri: 'https://github.com/login/device',
                            expires_in: 600,
                            interval: 5,
                        }),
                    };
                }
                if (urlStr === 'https://github.com/login/oauth/access_token') {
                    return { ok: true, status: 200, json: async () => pollBody };
                }
                if (urlStr.endsWith('/api/auth/cli/exchange')) {
                    return exchangeRes;
                }
                return { ok: false, status: 404, json: async () => ({}) };
            });

        // 1. access_denied
        const deniedRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({ pollBody: { error: 'access_denied' } }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(deniedRes.exitCode).toBe(1);
        expect(deniedRes.payload.error).toBe('DEVICE_FLOW_DENIED');

        // 2. expired_token
        const expiredRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({ pollBody: { error: 'expired_token' } }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(expiredRes.exitCode).toBe(1);
        expect(expiredRes.payload.error).toBe('DEVICE_FLOW_EXPIRED');

        // 3. timeout
        const timeoutRes = await runPrismCli(['login', '--timeout', '8', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({ pollBody: { error: 'authorization_pending' } }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(timeoutRes.exitCode).toBe(1);
        expect(timeoutRes.payload.error).toBe('DEVICE_FLOW_TIMEOUT');

        // 4. deviceFlowEnabled: false
        const disabledRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({
                configBody: { configured: true, deviceFlowEnabled: false, githubClientId: null, playgroundMode: false },
            }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(disabledRes.exitCode).toBe(1);
        expect(disabledRes.payload.error).toBe('DEVICE_FLOW_UNAVAILABLE');

        // 5. OVERSCOPED_GITHUB_TOKEN (HTTP 400)
        const overscopedRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({
                exchangeRes: {
                    ok: false,
                    status: 400,
                    json: async () => ({
                        error: 'OVERSCOPED_GITHUB_TOKEN',
                        message: 'Refusing to exchange an over-scoped GitHub token',
                        disallowedScopes: ['repo', 'workflow'],
                    }),
                },
            }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(overscopedRes.exitCode).toBe(1);
        expect(overscopedRes.payload.error).toBe('OVERSCOPED_GITHUB_TOKEN');
        expect(overscopedRes.payload.disallowedScopes).toEqual(['repo', 'workflow']);

        // 6. HTTP 501 unconfigured
        const unconfiguredRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({
                exchangeRes: {
                    ok: false,
                    status: 501,
                    json: async () => ({ message: 'CLI token signing is not configured.' }),
                },
            }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(unconfiguredRes.exitCode).toBe(1);
        expect(unconfiguredRes.payload.error).toBe('AUTH_NOT_CONFIGURED');
        expect(fs.existsSync(authFile)).toBe(false);

        // 7. Playground Mode returns exitCode 0 cleanly even when configured: true & deviceFlowEnabled: false
        const playgroundRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: makeBaseFetch({
                configBody: { configured: true, deviceFlowEnabled: false, playgroundMode: true },
            }),
            sleepFn: fastSleep,
            authFilePath: authFile,
            env: {},
        });
        expect(playgroundRes.exitCode).toBe(0);
        expect(playgroundRes.payload.playgroundMode).toBe(true);
    });

    it('supports non-blocking two-step agent login (--start writes 0600 pending-login.json without leaking deviceCode; --complete consumes & deletes it)', async () => {
        const authFile = path.join(tmpDir, 'agent-auth.json');
        const pendingFile = path.join(tmpDir, 'pending-login.json');
        const prismCliToken = 'prism_cli_v1.eyJ2IjoxLCJzdWIiOiJhZ2VudCJ9.sig_two_step_987654321';
        const calledUrls = [];
        const pollBodies = [];

        const fetchMock = vi.fn(async (url, init) => {
            const urlStr = String(url);
            calledUrls.push(urlStr);
            if (urlStr.endsWith('/api/auth/cli/config')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        configured: true,
                        deviceFlowEnabled: true,
                        githubClientId: 'Iv23liAgentClient',
                        playgroundMode: false,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/device/code') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        device_code: 'opaque_dc_42',
                        user_code: 'AGENT-4242',
                        verification_uri: 'https://github.com/login/device',
                        expires_in: 900,
                        interval: 5,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/oauth/access_token') {
                pollBodies.push(JSON.parse(init.body));
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ access_token: 'ghu_agent_ephemeral_1234567890' }),
                };
            }
            if (urlStr.endsWith('/api/auth/cli/exchange')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        token: prismCliToken,
                        token_type: 'Bearer',
                        expires_in: 28800,
                        expires_at: '2099-06-01T00:00:00.000Z',
                        user: { username: 'agent-user', permission: 'admin' },
                    }),
                };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        });

        // Step 1: --start writes pending-login.json (0600) and does NOT expose raw deviceCode
        const startStdout = [];
        const startRes = await runPrismCli(['login', '--start', '--json'], {
            stdout: (m) => startStdout.push(m),
            stderr: () => {},
            fetchImpl: fetchMock,
            authFilePath: authFile,
            env: {},
        });
        expect(startRes.exitCode).toBe(0);
        expect(startRes.payload.stage).toBe('awaiting_user_verification');
        expect(startRes.payload.userCode).toBe('AGENT-4242');
        expect(startRes.payload.verificationUri).toBe('https://github.com/login/device');
        expect(startRes.payload.deviceCode).toBeUndefined();
        expect(startRes.payload.pendingFile).toBe(pendingFile);
        expect(startRes.payload.nextCommand).toBe('prism login --complete --json');
        expect(startStdout.join('\n')).not.toContain('opaque_dc_42');
        expect(JSON.stringify(startRes.payload)).not.toContain('opaque_dc_42');
        expect(calledUrls).not.toContain('https://github.com/login/oauth/access_token');

        expect(fs.existsSync(pendingFile)).toBe(true);
        expect(fs.statSync(pendingFile).mode & 0o777).toBe(0o600);
        const pendingData = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
        expect(pendingData.origins[DEFAULT_API_URL].deviceCode).toBe('opaque_dc_42');
        expect(pendingData.origins[DEFAULT_API_URL].clientId).toBe('Iv23liAgentClient');

        // Step 2: --complete --json (no argv secret!) reads pending-login.json, completes, and deletes pending entry
        const completeRes = await runPrismCli(['login', '--complete', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: fetchMock,
            sleepFn: async () => {},
            authFilePath: authFile,
            env: {},
        });
        expect(completeRes.exitCode).toBe(0);
        expect(completeRes.payload.username).toBe('agent-user');
        expect(completeRes.payload.permission).toBe('admin');
        expect(pollBodies[0].device_code).toBe('opaque_dc_42');
        expect(pollBodies[0].client_id).toBe('Iv23liAgentClient');

        // Pending entry is deleted after completion
        expect(fs.existsSync(pendingFile)).toBe(false);

        const stored = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        expect(stored.origins[DEFAULT_API_URL].token).toBe(prismCliToken);

        // Step 3: Calling --complete again without pending login fails with exitCode 2 (MISSING_PENDING_LOGIN) and zero network calls
        const zeroFetch = vi.fn();
        const missingRes = await runPrismCli(['login', '--complete', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: zeroFetch,
            authFilePath: authFile,
            env: {},
        });
        expect(missingRes.exitCode).toBe(2);
        expect(missingRes.payload.error).toBe('MISSING_PENDING_LOGIN');
        expect(zeroFetch).not.toHaveBeenCalled();

        // Step 4: Expired pending entry is deleted and fails with exitCode 2 (MISSING_PENDING_LOGIN) and zero network calls
        fs.writeFileSync(
            pendingFile,
            JSON.stringify({
                version: 1,
                origins: {
                    [DEFAULT_API_URL]: {
                        deviceCode: 'expired_dc_99',
                        clientId: 'Iv23liAgentClient',
                        userCode: 'EXPD-9999',
                        verificationUri: 'https://github.com/login/device',
                        expiresAt: '2020-01-01T00:00:00.000Z',
                        interval: 5,
                        savedAt: '2020-01-01T00:00:00.000Z',
                    },
                },
            }),
            { encoding: 'utf8', mode: 0o600 }
        );
        const expiredPendingRes = await runPrismCli(['login', '--complete', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: zeroFetch,
            authFilePath: authFile,
            env: {},
        });
        expect(expiredPendingRes.exitCode).toBe(2);
        expect(expiredPendingRes.payload.error).toBe('MISSING_PENDING_LOGIN');
        expect(fs.existsSync(pendingFile)).toBe(false);
        expect(zeroFetch).not.toHaveBeenCalled();

        // Step 5: Pending entry is also deleted when GitHub returns access_denied during --complete
        fs.writeFileSync(
            pendingFile,
            JSON.stringify({
                version: 1,
                origins: {
                    [DEFAULT_API_URL]: {
                        deviceCode: 'denied_dc_77',
                        clientId: 'Iv23liAgentClient',
                        userCode: 'DENY-7777',
                        verificationUri: 'https://github.com/login/device',
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        interval: 5,
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                },
            }),
            { encoding: 'utf8', mode: 0o600 }
        );
        const deniedFetch = vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ error: 'access_denied' }),
        }));
        const deniedCompleteRes = await runPrismCli(['login', '--complete', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: deniedFetch,
            sleepFn: async () => {},
            authFilePath: authFile,
            env: {},
        });
        expect(deniedCompleteRes.exitCode).toBe(1);
        expect(deniedCompleteRes.payload.error).toBe('DEVICE_FLOW_DENIED');
        expect(fs.existsSync(pendingFile)).toBe(false);
    });

    it('supports prism whoami and prism logout (revoking server token and preserving other origins)', async () => {
        const authFile = path.join(tmpDir, 'multi-origin-auth.json');
        const prodToken = 'prism_cli_v1.eyJwcm9kIjoxfQ.sig_prod_token_12345';
        const stagingOrigin = 'https://staging.prism.example.com';
        const stagingToken = 'prism_cli_v1.eyJzdGFnaW5nIjoxfQ.sig_staging_token_67890';

        fs.writeFileSync(
            authFile,
            JSON.stringify({
                version: 1,
                origins: {
                    [DEFAULT_API_URL]: {
                        token: prodToken,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        username: 'octocat',
                        permission: 'user',
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                    [stagingOrigin]: {
                        token: stagingToken,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        username: 'staging-admin',
                        permission: 'admin',
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                },
            }),
            { encoding: 'utf8', mode: 0o600 }
        );

        const revokeAuthHeaders = [];
        const meAuthHeaders = [];

        const fetchMock = vi.fn(async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/api/auth/cli/me')) {
                meAuthHeaders.push(init?.headers?.Authorization || null);
                if (init?.headers?.Authorization === `Bearer ${prodToken}`) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            authenticated: true,
                            authType: 'prism-cli',
                            username: 'octocat',
                            permission: 'user',
                            expires_at: '2099-01-01T00:00:00.000Z',
                        }),
                    };
                }
                return { ok: false, status: 401, json: async () => ({ authenticated: false }) };
            }
            if (urlStr.endsWith('/api/auth/cli/revoke')) {
                revokeAuthHeaders.push(init?.headers?.Authorization || null);
                return { ok: true, status: 200, json: async () => ({ revoked: true }) };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        });

        // 1. whoami when logged in
        const whoamiRes = await runPrismCli(['whoami', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
            authFilePath: authFile,
            env: {},
        });
        expect(whoamiRes.exitCode).toBe(0);
        expect(whoamiRes.payload.authenticated).toBe(true);
        expect(whoamiRes.payload.authSource).toBe('auth-store');
        expect(whoamiRes.payload.username).toBe('octocat');
        expect(whoamiRes.payload.permission).toBe('user');
        expect(meAuthHeaders[0]).toBe(`Bearer ${prodToken}`);

        // 2. logout revokes prod token and preserves staging origin
        const logoutRes = await runPrismCli(['logout', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
            authFilePath: authFile,
            env: {},
        });
        expect(logoutRes.exitCode).toBe(0);
        expect(logoutRes.payload.removedLocal).toBe(true);
        expect(logoutRes.payload.serverRevoked).toBe(true);
        expect(logoutRes.payload.message).toContain('server instance');
        expect(logoutRes.payload.message).toContain('PRISM_CLI_TOKEN_MIN_IAT');
        expect(revokeAuthHeaders).toEqual([`Bearer ${prodToken}`]);

        const remainingStore = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        expect(remainingStore.origins[DEFAULT_API_URL]).toBeUndefined();
        expect(remainingStore.origins[stagingOrigin].token).toBe(stagingToken);

        // 3. whoami after logout returns AUTH_REQUIRED
        const unauthRes = await runPrismCli(['whoami', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
            authFilePath: authFile,
            env: {},
        });
        expect(unauthRes.exitCode).toBe(1);
        expect(unauthRes.payload.error).toBe('AUTH_REQUIRED');
        expect(unauthRes.payload.message).toContain("prism login");

        // 4. whoami against Playground Mode succeeds even without local credentials
        const playgroundFetch = vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                authenticated: true,
                playgroundMode: true,
                username: 'playground-admin',
                permission: 'admin',
            }),
        }));
        const pgWhoami = await runPrismCli(['whoami', '--json'], {
            stdout: () => {},
            fetchImpl: playgroundFetch,
            authFilePath: authFile,
            env: {},
        });
        expect(pgWhoami.exitCode).toBe(0);
        expect(pgWhoami.payload.authenticated).toBe(true);
        expect(pgWhoami.payload.playgroundMode).toBe(true);
    });

    it('enforces origin isolation and HTTPS credential guardrails (blocking http://evil.example.com while allowing http://localhost:3000)', async () => {
        const authFile = path.join(tmpDir, 'origin-auth.json');
        const prodToken = 'prism_cli_v1.eyJvcmlnaW4iOiJwcm9kIn0.sig_origin_iso_12345';
        const localToken = 'prism_cli_v1.eyJvcmlnaW4iOiJsb2NhbCJ9.sig_local_12345';

        fs.writeFileSync(
            authFile,
            JSON.stringify({
                version: 1,
                origins: {
                    [DEFAULT_API_URL]: {
                        token: prodToken,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                    'http://localhost:3000': {
                        token: localToken,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                },
            }),
            { encoding: 'utf8', mode: 0o600 }
        );

        const capturedHeaders = [];
        const fetchMock = vi.fn(async (_url, init) => {
            capturedHeaders.push(init?.headers || {});
            return { ok: true, status: 200, json: async () => ({ results: [] }) };
        });

        // 1. Token stored for prism.llm-d.ai is NOT sent to https://other.example.com
        const otherRes = await runPrismCli(['list', '--api-url', 'https://other.example.com', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
            authFilePath: authFile,
            env: {},
        });
        expect(otherRes.exitCode).toBe(0);
        expect(capturedHeaders[0].Authorization).toBeUndefined();
        expect(capturedHeaders[0]['X-Prism-Github-Token']).toBeUndefined();

        // 2. http://localhost:3000 IS allowed to send stored credentials
        const localRes = await runPrismCli(['list', '--api-url', 'http://localhost:3000', '--json'], {
            stdout: () => {},
            fetchImpl: fetchMock,
            authFilePath: authFile,
            env: {},
        });
        expect(localRes.exitCode).toBe(0);
        expect(capturedHeaders[1].Authorization).toBe(`Bearer ${localToken}`);

        // 3. Plaintext http://evil.example.com is blocked with exitCode 2 and zero fetch calls
        const zeroFetch = vi.fn();
        const evilLoginRes = await runPrismCli(['login', '--api-url', 'http://evil.example.com', '--json'], {
            stdout: () => {},
            fetchImpl: zeroFetch,
            authFilePath: authFile,
            env: {},
        });
        expect(evilLoginRes.exitCode).toBe(2);
        expect(evilLoginRes.payload.error).toBe('INSECURE_API_URL');
        expect(zeroFetch).not.toHaveBeenCalled();

        const evilHttpToken = `prism_cli_v1.${Buffer.from(JSON.stringify({ v: 1, aud: 'http://evil.example.com' })).toString('base64url')}.sig_evil_http`;
        const evilListWithToken = await runPrismCli(['list', '--api-url', 'http://evil.example.com', '--json'], {
            stdout: () => {},
            fetchImpl: zeroFetch,
            authFilePath: authFile,
            env: { PRISM_TOKEN: evilHttpToken },
        });
        expect(evilListWithToken.exitCode).toBe(2);
        expect(evilListWithToken.payload.error).toBe('INSECURE_API_URL');
        expect(zeroFetch).not.toHaveBeenCalled();

        // 4. --allow-insecure-http explicitly overrides the guardrail
        const overrideRes = await runPrismCli(
            ['list', '--api-url', 'http://evil.example.com', '--allow-insecure-http', '--json'],
            {
                stdout: () => {},
                fetchImpl: fetchMock,
                authFilePath: authFile,
                env: { PRISM_TOKEN: evilHttpToken },
            }
        );
        expect(overrideRes.exitCode).toBe(0);
        expect(capturedHeaders[2].Authorization).toBe(`Bearer ${evilHttpToken}`);
    });

    it('never reads GITHUB_TOKEN or invokes gh auth token, respects PRISM_TOKEN precedence, sends Bearer on submit, warns on PRISM_GITHUB_TOKEN, and scrubs prism_cli_v1 in issueReport', async () => {
        const authFile = path.join(tmpDir, 'precedence-auth.json');
        const storedToken = `prism_cli_v1.${Buffer.from(JSON.stringify({ stored: 1, aud: DEFAULT_API_URL })).toString('base64url')}.sig_stored_11111111`;
        const envPrismToken = `prism_cli_v1.${Buffer.from(JSON.stringify({ env: 1, aud: DEFAULT_API_URL })).toString('base64url')}.sig_env_22222222`;

        const armDir = path.join(tmpDir, 'arm_submit_auth');
        fs.mkdirSync(armDir, { recursive: true });
        fs.writeFileSync(
            path.join(armDir, 'benchmark_report_stage_0.yaml'),
            createSampleBrv02Report(),
            'utf8'
        );

        // 1. GITHUB_TOKEN env var is ignored and execTokenFn is never called
        const execTokenSpy = vi.fn(() => 'ghp_should_never_be_called_1234567890');
        const seenHeaders = [];
        const listFetch = vi.fn(async (_url, init) => {
            seenHeaders.push(init?.headers || {});
            return { ok: true, status: 200, json: async () => ({ results: [] }) };
        });

        await runPrismCli(['list', '--json'], {
            stdout: () => {},
            fetchImpl: listFetch,
            execTokenFn: execTokenSpy,
            authFilePath: authFile,
            env: { GITHUB_TOKEN: 'ghp_ambient_github_token_1234567890abcdef' },
        });
        expect(execTokenSpy).not.toHaveBeenCalled();
        expect(seenHeaders[0].Authorization).toBeUndefined();
        expect(seenHeaders[0]['X-Prism-Github-Token']).toBeUndefined();

        // 2. Stored auth.json token is sent as Authorization: Bearer prism_cli_v1... on submit
        fs.writeFileSync(
            authFile,
            JSON.stringify({
                version: 1,
                origins: {
                    [DEFAULT_API_URL]: {
                        token: storedToken,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                },
            }),
            { encoding: 'utf8', mode: 0o600 }
        );

        const submitHeaders = [];
        const submitFetch = vi.fn(async (_url, init) => {
            submitHeaders.push(init?.headers || {});
            return {
                ok: true,
                status: 201,
                json: async () => ({
                    success: true,
                    runId: '11111111-2222-4333-8444-555555555555',
                    state: 'submitted_pending_review',
                }),
            };
        });

        const submitRes = await runPrismCli(
            [
                'submit',
                armDir,
                '--dco-signoff',
                'Jane Doe <jane@example.com>',
                '--yes-user-approved',
                '--json',
            ],
            {
                stdout: () => {},
                fetchImpl: submitFetch,
                authFilePath: authFile,
                env: {},
            }
        );
        expect(submitRes.exitCode).toBe(0);
        expect(submitHeaders[0].Authorization).toBe(`Bearer ${storedToken}`);
        expect(submitHeaders[0]['X-Prism-Github-Token']).toBeUndefined();

        // 3. PRISM_TOKEN overrides stored auth.json token
        await runPrismCli(['list', '--json'], {
            stdout: () => {},
            fetchImpl: listFetch,
            authFilePath: authFile,
            env: { PRISM_TOKEN: envPrismToken },
        });
        expect(seenHeaders[1].Authorization).toBe(`Bearer ${envPrismToken}`);

        // 4. Legacy PRISM_GITHUB_TOKEN still works when no PRISM_TOKEN / auth.json entry exists, and emits deprecation warning to stderr
        const emptyAuthFile = path.join(tmpDir, 'no-auth.json');
        const warnStderr = [];
        await runPrismCli(['list', '--json'], {
            stdout: () => {},
            stderr: (m) => warnStderr.push(m),
            fetchImpl: listFetch,
            authFilePath: emptyAuthFile,
            env: { PRISM_GITHUB_TOKEN: 'ghp_legacy_compat_token_1234567890' },
        });
        expect(seenHeaders[2]['X-Prism-Github-Token']).toBe('ghp_legacy_compat_token_1234567890');
        expect(warnStderr.join('\n')).toContain('PRISM_GITHUB_TOKEN is deprecated');

        // 5. HTTP 401 on submit includes prism login remediation hint
        const unauthSubmitRes = await runPrismCli(
            [
                'submit',
                armDir,
                '--dco-signoff',
                'Jane Doe <jane@example.com>',
                '--yes-user-approved',
                '--json',
            ],
            {
                stdout: () => {},
                fetchImpl: vi.fn(async () => ({
                    ok: false,
                    status: 401,
                    json: async () => ({ error: 'Unauthorized' }),
                })),
                authFilePath: emptyAuthFile,
                env: {},
            }
        );
        expect(unauthSubmitRes.exitCode).toBe(1);
        expect(unauthSubmitRes.payload.message).toContain("Run 'prism login' to authenticate.");

        // 6. CLI issueReport diagnostics scrub leaked prism_cli_v1 tokens
        const leakFetch = vi.fn(async () => {
            throw new Error(`Unexpected failure with token ${storedToken}`);
        });
        const leakRes = await runPrismCli(['get', '11111111-2222-4333-8444-555555555555', '--json'], {
            stdout: () => {},
            fetchImpl: leakFetch,
            authFilePath: emptyAuthFile,
            env: {},
        });
        expect(leakRes.exitCode).toBe(1);
        expect(JSON.stringify(leakRes.payload.issueReport)).not.toContain(storedToken);
        expect(JSON.stringify(leakRes.payload.issueReport)).toContain('[REDACTED_SECRET]');

        // 7. login --help shows device flow options
        const helpOut = [];
        const loginHelpRes = await runPrismCli(['login', '--help'], {
            stdout: (m) => helpOut.push(m),
        });
        expect(loginHelpRes.exitCode).toBe(0);
        expect(loginHelpRes.payload.subcommand).toBe('login');
        expect(helpOut.join('\n')).toContain('--start');
        expect(helpOut.join('\n')).toContain('--complete');
    });

    it('enforces redirect: error on all CLI fetch calls and rejects PRISM_TOKEN audience mismatch with exitCode 2 and zero network calls', async () => {
        const authFile = path.join(tmpDir, 'sec04-auth.json');
        const prodPayloadB64 = Buffer.from(
            JSON.stringify({ v: 1, aud: 'https://prism.llm-d.ai', sub: 'octocat' }),
            'utf8'
        ).toString('base64url');
        const prodBoundToken = `prism_cli_v1.${prodPayloadB64}.sig_aud_bound_123456`;

        // 1. Mismatched --api-url is rejected before any network call
        const zeroFetch = vi.fn();
        const mismatchRes = await runPrismCli(
            ['list', '--api-url', 'https://other.example.com', '--json'],
            {
                stdout: () => {},
                fetchImpl: zeroFetch,
                authFilePath: authFile,
                env: { PRISM_TOKEN: prodBoundToken },
            }
        );
        expect(mismatchRes.exitCode).toBe(2);
        expect(mismatchRes.payload.error).toBe('TOKEN_AUDIENCE_MISMATCH');
        expect(zeroFetch).not.toHaveBeenCalled();

        // 2. Matching --api-url succeeds and passes redirect: 'error'
        const capturedInits = [];
        const apiFetch = vi.fn(async (url, init) => {
            const urlStr = String(url);
            capturedInits.push({ url: urlStr, redirect: init?.redirect });
            if (urlStr.endsWith('/api/auth/cli/config')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        configured: true,
                        deviceFlowEnabled: true,
                        githubClientId: 'Iv23liSec04',
                        playgroundMode: false,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/device/code') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        device_code: 'dc_sec04',
                        user_code: 'SEC4-1234',
                        verification_uri: 'https://github.com/login/device',
                        expires_in: 600,
                        interval: 5,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/oauth/access_token') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ access_token: 'ghu_sec04_ephemeral_token_12345' }),
                };
            }
            if (urlStr.endsWith('/api/auth/cli/exchange')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        token: prodBoundToken,
                        token_type: 'Bearer',
                        expires_in: 28800,
                        expires_at: '2099-01-01T00:00:00.000Z',
                        user: { username: 'octocat', permission: 'user' },
                    }),
                };
            }
            return { ok: true, status: 200, json: async () => ({ results: [] }) };
        });

        const matchedRes = await runPrismCli(
            ['list', '--api-url', 'https://prism.llm-d.ai', '--json'],
            {
                stdout: () => {},
                fetchImpl: apiFetch,
                authFilePath: authFile,
                env: { PRISM_TOKEN: prodBoundToken },
            }
        );
        expect(matchedRes.exitCode).toBe(0);

        const loginRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: apiFetch,
            sleepFn: async () => {},
            authFilePath: authFile,
            env: {},
        });
        expect(loginRes.exitCode).toBe(0);

        // Every single fetch call (list, config, device/code, access_token, exchange) must pass redirect: 'error'
        expect(capturedInits.length).toBe(5);
        for (const call of capturedInits) {
            expect(call.redirect).toBe('error');
        }
    });

    it('rejects symlinked and world-readable (0644) auth.json on load and save (SEC-07)', async () => {
        // 1. Symlinked auth.json rejected on load (zero network calls)
        const targetFile = path.join(tmpDir, 'real-target.json');
        fs.writeFileSync(targetFile, JSON.stringify({ version: 1, origins: {} }), {
            encoding: 'utf8',
            mode: 0o600,
        });
        const symlinkAuthFile = path.join(tmpDir, 'symlink-auth.json');
        fs.symlinkSync(targetFile, symlinkAuthFile);

        const zeroFetch = vi.fn();
        const symlinkLoadRes = await runPrismCli(['list', '--json'], {
            stdout: () => {},
            fetchImpl: zeroFetch,
            authFilePath: symlinkAuthFile,
            env: {},
        });
        expect(symlinkLoadRes.exitCode).toBe(2);
        expect(symlinkLoadRes.payload.error).toBe('UNSAFE_AUTH_FILE');
        expect(symlinkLoadRes.payload.message).toContain('symlink');
        expect(zeroFetch).not.toHaveBeenCalled();

        // 2. Symlinked auth.json rejected on save during login
        const loginFetch = vi.fn(async (url) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/api/auth/cli/config')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        configured: true,
                        deviceFlowEnabled: true,
                        githubClientId: 'Iv23liSec07',
                        playgroundMode: false,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/device/code') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        device_code: 'dc_sec07',
                        user_code: 'SEC7-1234',
                        verification_uri: 'https://github.com/login/device',
                        expires_in: 600,
                        interval: 5,
                    }),
                };
            }
            if (urlStr === 'https://github.com/login/oauth/access_token') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ access_token: 'ghu_sec07_ephemeral_token_12345' }),
                };
            }
            if (urlStr.endsWith('/api/auth/cli/exchange')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        token: 'prism_cli_v1.eyJ2IjoxfQ.sig_sec07_12345',
                        token_type: 'Bearer',
                        expires_in: 28800,
                        expires_at: '2099-01-01T00:00:00.000Z',
                        user: { username: 'octocat', permission: 'user' },
                    }),
                };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        });

        const symlinkSaveRes = await runPrismCli(['login', '--json'], {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: loginFetch,
            sleepFn: async () => {},
            authFilePath: symlinkAuthFile,
            env: {},
        });
        expect(symlinkSaveRes.exitCode).toBe(2);
        expect(symlinkSaveRes.payload.error).toBe('UNSAFE_AUTH_FILE');
        expect(symlinkSaveRes.payload.message).toContain('symlink');

        // 3. World-readable 0644 auth.json rejected on load with actionable chmod 600 error
        const worldReadableAuth = path.join(tmpDir, 'world-readable-auth.json');
        fs.writeFileSync(
            worldReadableAuth,
            JSON.stringify({
                version: 1,
                origins: {
                    [DEFAULT_API_URL]: {
                        token: 'prism_cli_v1.eyJ2IjoxfQ.sig_world_readable',
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        savedAt: '2026-12-17T00:00:00.000Z',
                    },
                },
            }),
            { encoding: 'utf8', mode: 0o644 }
        );
        fs.chmodSync(worldReadableAuth, 0o644);

        const permRes = await runPrismCli(['list', '--json'], {
            stdout: () => {},
            fetchImpl: zeroFetch,
            authFilePath: worldReadableAuth,
            env: {},
        });
        expect(permRes.exitCode).toBe(2);
        expect(permRes.payload.error).toBe('UNSAFE_AUTH_FILE');
        expect(permRes.payload.message).toContain('chmod 600');
        expect(zeroFetch).not.toHaveBeenCalled();

        // 4. Malformed prism_cli_v1 PRISM_TOKEN without aud claim fails closed (NEW-07)
        const malformedTok = `prism_cli_v1.${Buffer.from(JSON.stringify({ v: 1, sub: 'octocat' })).toString('base64url')}.sig_no_aud`;
        const malformedRes = await runPrismCli(['list', '--json'], {
            stdout: () => {},
            fetchImpl: zeroFetch,
            authFilePath: path.join(tmpDir, 'unused-auth.json'),
            env: { PRISM_TOKEN: malformedTok },
        });
        expect(malformedRes.exitCode).toBe(2);
        expect(malformedRes.payload.error).toBe('TOKEN_AUDIENCE_MISMATCH');
        expect(zeroFetch).not.toHaveBeenCalled();
    });
});
