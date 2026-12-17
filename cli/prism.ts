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

/* eslint-disable no-unused-vars */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';

import {
    scrubTextPii,
    scrubObjectPii,
    scrubBundlePii,
} from '../src/utils/piiScrubber.js';
import {
    discoverAndAssembleArms,
    generateExperimentYamlConfig,
    buildRemediationRecipe,
    buildGithubIssueReport,
} from '../src/utils/bundleAssembler.js';
import { encodeShareLink, isValidUuid } from '../src/utils/shareLinkEncoder.js';
import { forkBenchmarkPayload, buildForkedBundle } from '../src/utils/benchmarkForker.js';
import { validatePrismUploadStructure } from '../src/utils/benchmarkValidator.js';
import { parseReportV02, stageToEntry } from '../src/utils/benchmarkReportV02Parser.js';

export const PRISM_CLI_VERSION = 'prism-cli/0.1.0';
export const DEFAULT_API_URL = 'https://prism.llm-d.ai';
export const DEFAULT_UI_URL = 'https://prism.llm-d.ai';
const GITHUB_ISSUES_NEW_URL = 'https://github.com/llm-d/llm-d-prism/issues/new';
const DCO_REGEX = /^[^<>]+\s+<[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+>$/;

export interface PrismCliIo {
    stdout?: (msg: string) => void;
    stderr?: (msg: string) => void;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    isTTY?: boolean;
    /** @deprecated No longer invoked; retained only for TS backward compatibility. */
    execTokenFn?: () => string | null;
    sleepFn?: (ms: number) => Promise<void>;
    authFilePath?: string;
}

export interface StoredAuthEntry {
    token: string;
    expiresAt: string | null;
    username?: string | null;
    permission?: string | null;
    savedAt: string;
}

export interface AuthStoreData {
    version: 1;
    origins: Record<string, StoredAuthEntry>;
}

export interface ResolvedAuthCredential {
    headerName: 'Authorization' | 'X-Prism-Github-Token';
    headerValue: string;
    token: string;
    source: 'env:PRISM_TOKEN' | 'auth-store' | 'env:PRISM_GITHUB_TOKEN';
    authType: 'prism-cli' | 'github';
    expiresAt?: string | null;
    username?: string | null;
    permission?: string | null;
    deprecated?: boolean;
}

export interface PiiReportNormalized {
    scrubbed: boolean;
    scrubbed_at: string;
    scrubbedAt: string;
    total_redactions: number;
    totalRedactions: number;
    categories: Record<string, number>;
    findings: Array<{ category: string; path?: string; count: number; matchPreview?: string }>;
    filesScanned?: number;
}

export interface IssueReport {
    message: string;
    newIssueUrl: string;
    issueReportUrl: string;
    scrubbedDiagnostics: Record<string, unknown>;
}

export interface PrismCliResult {
    exitCode: number;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    payload: Record<string, any>;
}

interface ParsedCliArgs {
    command: string;
    positionals: string[];
    flags: {
        output?: string;
        file?: string;
        experimentId?: string;
        experimentLabel?: string;
        baseline?: string;
        targetState?: string;
        publish?: boolean;
        dcoSignoff?: string;
        yesUserApproved?: boolean;
        reviewers?: string;
        model?: string;
        hardware?: string;
        chips?: number;
        tool?: string;
        toolVersion?: string;
        harness?: string;
        harnessVersion?: string;
        wellLitPath?: string;
        dropFailedStages?: boolean;
        inPlace?: boolean;
        strict?: boolean;
        dryRun?: boolean;
        concurrency?: number;
        apiUrl?: string;
        uiUrl?: string;
        status?: string;
        own?: boolean;
        limit?: number;
        exportDir?: string;
        stage?: number;
        sloTtftMs?: number;
        sloTpotMs?: number;
        markdown?: boolean;
        feedback?: string;
        label?: string;
        tags?: string;
        start?: boolean;
        complete?: string | boolean;
        clientId?: string;
        timeout?: number;
        allowInsecureHttp?: boolean;
        json?: boolean;
        help?: boolean;
    };
}

const BOOLEAN_FLAGS = new Set([
    '--json',
    '--in-place',
    '--strict',
    '--drop-failed-stages',
    '--publish',
    '--yes-user-approved',
    '--dry-run',
    '--own',
    '--markdown',
    '--start',
    '--allow-insecure-http',
    '--help',
    '-h',
]);

const SHORT_FLAG_ALIASES: Record<string, string> = {
    '-o': '--output',
    '-f': '--file',
    '-h': '--help',
};

function flagToCamelCase(flag: string): string {
    return flag
        .replace(/^--/, '')
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
    const positionals: string[] = [];
    const rawFlags: Record<string, string | boolean> = {};

    let i = 0;
    while (i < argv.length) {
        const token = argv[i];
        if (!token.startsWith('-')) {
            positionals.push(token);
            i += 1;
            continue;
        }

        let flagName = token;
        let inlineVal: string | undefined;
        const eqIdx = token.indexOf('=');
        if (eqIdx !== -1) {
            flagName = token.slice(0, eqIdx);
            inlineVal = token.slice(eqIdx + 1);
        }

        if (SHORT_FLAG_ALIASES[flagName]) {
            flagName = SHORT_FLAG_ALIASES[flagName];
        }

        const camelKey = flagToCamelCase(flagName);

        if (BOOLEAN_FLAGS.has(flagName)) {
            if (inlineVal !== undefined) {
                rawFlags[camelKey] = inlineVal !== 'false' && inlineVal !== '0';
            } else {
                rawFlags[camelKey] = true;
            }
            i += 1;
            continue;
        }

        if (inlineVal !== undefined) {
            rawFlags[camelKey] = inlineVal;
            i += 1;
            continue;
        }

        const nextToken = argv[i + 1];
        if (nextToken !== undefined && !nextToken.startsWith('-')) {
            rawFlags[camelKey] = nextToken;
            i += 2;
        } else {
            rawFlags[camelKey] = true;
            i += 1;
        }
    }

    const toNum = (v: string | boolean | undefined): number | undefined => {
        if (typeof v !== 'string') return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    };

    const toStr = (v: string | boolean | undefined): string | undefined =>
        typeof v === 'string' ? v : undefined;

    return {
        command: positionals[0] || 'help',
        positionals: positionals.slice(1),
        flags: {
            output: toStr(rawFlags.output),
            file: toStr(rawFlags.file),
            experimentId: toStr(rawFlags.experimentId),
            experimentLabel: toStr(rawFlags.experimentLabel),
            baseline: toStr(rawFlags.baseline),
            targetState: toStr(rawFlags.targetState),
            publish: Boolean(rawFlags.publish),
            dcoSignoff: toStr(rawFlags.dcoSignoff),
            yesUserApproved: Boolean(rawFlags.yesUserApproved),
            reviewers: toStr(rawFlags.reviewers),
            model: toStr(rawFlags.model),
            hardware: toStr(rawFlags.hardware),
            chips: toNum(rawFlags.chips),
            tool: toStr(rawFlags.tool),
            toolVersion: toStr(rawFlags.toolVersion),
            harness: toStr(rawFlags.harness),
            harnessVersion: toStr(rawFlags.harnessVersion),
            wellLitPath: toStr(rawFlags.wellLitPath),
            dropFailedStages: Boolean(rawFlags.dropFailedStages),
            inPlace: Boolean(rawFlags.inPlace),
            strict: Boolean(rawFlags.strict),
            dryRun: Boolean(rawFlags.dryRun),
            concurrency: toNum(rawFlags.concurrency),
            apiUrl: toStr(rawFlags.apiUrl),
            uiUrl: toStr(rawFlags.uiUrl),
            status: toStr(rawFlags.status),
            own: Boolean(rawFlags.own),
            limit: toNum(rawFlags.limit),
            exportDir: toStr(rawFlags.exportDir),
            stage: toNum(rawFlags.stage),
            sloTtftMs: toNum(rawFlags.sloTtftMs),
            sloTpotMs: toNum(rawFlags.sloTpotMs),
            markdown: Boolean(rawFlags.markdown),
            feedback: toStr(rawFlags.feedback),
            label: toStr(rawFlags.label),
            tags: toStr(rawFlags.tags),
            start: Boolean(rawFlags.start),
            complete: rawFlags.complete === true ? true : toStr(rawFlags.complete),
            clientId: toStr(rawFlags.clientId),
            timeout: toNum(rawFlags.timeout),
            allowInsecureHttp: Boolean(rawFlags.allowInsecureHttp),
            json: Boolean(rawFlags.json),
            help: Boolean(rawFlags.help),
        },
    };
}

function normalizePiiReport(raw?: Record<string, unknown> | null): PiiReportNormalized {
    const now = new Date().toISOString();
    if (!raw || typeof raw !== 'object') {
        return {
            scrubbed: true,
            scrubbed_at: now,
            scrubbedAt: now,
            total_redactions: 0,
            totalRedactions: 0,
            categories: {},
            findings: [],
        };
    }
    const scrubbedAt = String(raw.scrubbed_at || raw.scrubbedAt || now);
    const total = Number(raw.total_redactions ?? raw.totalRedactions ?? 0) || 0;
    const categories = (raw.categories && typeof raw.categories === 'object')
        ? (raw.categories as Record<string, number>)
        : {};
    const findings = Array.isArray(raw.findings)
        ? (raw.findings as Array<{ category: string; path?: string; count: number; matchPreview?: string }>)
        : [];
    return {
        scrubbed: true,
        scrubbed_at: scrubbedAt,
        scrubbedAt,
        total_redactions: total,
        totalRedactions: total,
        categories,
        findings,
        ...(typeof raw.filesScanned === 'number' ? { filesScanned: raw.filesScanned } : {}),
    };
}

function mergePiiReports(reports: Array<Record<string, unknown> | null | undefined>): PiiReportNormalized {
    const now = new Date().toISOString();
    let totalRedactions = 0;
    const categories: Record<string, number> = {};
    const findings: Array<{ category: string; path?: string; count: number; matchPreview?: string }> = [];

    for (const r of reports) {
        const norm = normalizePiiReport(r);
        totalRedactions += norm.total_redactions;
        for (const [cat, cnt] of Object.entries(norm.categories)) {
            categories[cat] = (categories[cat] || 0) + cnt;
        }
        findings.push(...norm.findings);
    }

    return {
        scrubbed: true,
        scrubbed_at: now,
        scrubbedAt: now,
        total_redactions: totalRedactions,
        totalRedactions,
        categories,
        findings,
    };
}

function makeIssueReport(params: {
    command: string;
    errorCode: string;
    message: string;
    exitCode: number;
    details?: unknown;
}): IssueReport {
    try {
        if (typeof buildGithubIssueReport === 'function') {
            const built = buildGithubIssueReport(params) as Record<string, unknown>;
            if (built && typeof built === 'object') {
                const url = String(built.newIssueUrl || built.issueReportUrl || GITHUB_ISSUES_NEW_URL);
                return {
                    message: String(
                        built.message ||
                            'Encountered an error with Prism Results Store tooling? Recommend posting a GitHub issue with the scrubbed diagnostic block below.'
                    ),
                    newIssueUrl: url,
                    issueReportUrl: url,
                    scrubbedDiagnostics: (built.scrubbedDiagnostics as Record<string, unknown>) || {
                        command: `prism ${params.command}`,
                        exitCode: params.exitCode,
                        errorCode: params.errorCode,
                    },
                };
            }
        }
    } catch {
        // Fallback below
    }

    const scrubbedMsg = scrubTextPii(String(params.message || '')).text;
    const scrubbedDetails = params.details
        ? scrubTextPii(typeof params.details === 'string' ? params.details : JSON.stringify(params.details)).text
        : undefined;

    const diagnostics: Record<string, unknown> = {
        command: `prism ${params.command}`,
        exitCode: params.exitCode,
        errorCode: params.errorCode,
        message: scrubbedMsg,
        ...(scrubbedDetails ? { details: scrubbedDetails } : {}),
        nodeVersion: process.version,
        toolVersion: PRISM_CLI_VERSION,
    };

    const title = `[Prism CLI] ${params.errorCode} in prism ${params.command}`;
    const body = [
        '### Prism CLI Diagnostic Report (PII Scrubbed)',
        '',
        '```json',
        JSON.stringify(diagnostics, null, 2),
        '```',
    ].join('\n');

    const newIssueUrl = `${GITHUB_ISSUES_NEW_URL}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
    return {
        message: 'Encountered an error with Prism Results Store tooling? Recommend posting a GitHub issue with the scrubbed diagnostic block below.',
        newIssueUrl,
        issueReportUrl: newIssueUrl,
        scrubbedDiagnostics: diagnostics,
    };
}

const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

export class UnsafeAuthFileError extends Error {
    readonly code = 'UNSAFE_AUTH_FILE';
    constructor(message: string) {
        super(message);
        this.name = 'UnsafeAuthFileError';
    }
}

export class TokenAudienceMismatchError extends Error {
    readonly code = 'TOKEN_AUDIENCE_MISMATCH';
    readonly tokenAudience: string;
    readonly targetOrigin: string;
    constructor(message: string, tokenAudience: string, targetOrigin: string) {
        super(message);
        this.name = 'TokenAudienceMismatchError';
        this.tokenAudience = tokenAudience;
        this.targetOrigin = targetOrigin;
    }
}

export interface PendingLoginEntry {
    deviceCode: string;
    clientId: string;
    userCode: string;
    verificationUri: string;
    expiresAt: string;
    interval: number;
    savedAt: string;
}

export interface PendingLoginStoreData {
    version: 1;
    origins: Record<string, PendingLoginEntry>;
}

function safeFetch(
    fetchFn: typeof fetch,
    url: string,
    init: RequestInit = {}
): Promise<Response> {
    return fetchFn(url, {
        ...init,
        redirect: 'error',
    });
}

export function extractPrismTokenAudience(token: string): string | null {
    if (typeof token !== 'string' || !token.startsWith('prism_cli_v1.')) {
        return null;
    }
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'prism_cli_v1' || !parts[1] || !parts[2]) {
        return null;
    }
    try {
        const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
        const parsed = JSON.parse(decoded) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && typeof parsed.aud === 'string' && parsed.aud.trim()) {
            return parsed.aud.trim();
        }
    } catch {
        return null;
    }
    return null;
}

export function normalizeApiOrigin(apiUrl: string): string {
    const trimmed = String(apiUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_API_URL;
    try {
        return new URL(trimmed).origin;
    } catch {
        return trimmed;
    }
}

export function isSecureCredentialUrl(apiUrl: string, allowInsecureHttp = false): boolean {
    try {
        const parsed = new URL(String(apiUrl || '').trim());
        if (parsed.protocol === 'https:') {
            return true;
        }
        if (parsed.protocol === 'http:') {
            if (allowInsecureHttp) return true;
            const host = parsed.hostname.toLowerCase();
            return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
        }
        return false;
    } catch {
        return false;
    }
}

export function resolveAuthFilePath(env: NodeJS.ProcessEnv = process.env, io: PrismCliIo = {}): string {
    if (io.authFilePath && io.authFilePath.trim()) {
        return path.resolve(io.authFilePath.trim());
    }
    if (env.PRISM_AUTH_FILE && env.PRISM_AUTH_FILE.trim()) {
        return path.resolve(env.PRISM_AUTH_FILE.trim());
    }
    const configRoot = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
        ? env.XDG_CONFIG_HOME.trim()
        : path.join(os.homedir(), '.config');
    return path.join(configRoot, 'prism', 'auth.json');
}

export function resolvePendingLoginFilePath(
    env: NodeJS.ProcessEnv = process.env,
    io: PrismCliIo = {}
): string {
    return path.join(path.dirname(resolveAuthFilePath(env, io)), 'pending-login.json');
}

export function assertNotSymlink(targetPath: string): fs.Stats | null {
    try {
        const stat = fs.lstatSync(targetPath);
        if (stat.isSymbolicLink()) {
            throw new UnsafeAuthFileError(`Refusing to access symlinked credential path: ${targetPath}`);
        }
        return stat;
    } catch (err: unknown) {
        if (err instanceof UnsafeAuthFileError) {
            throw err;
        }
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return null;
        }
        throw err;
    }
}

function readSecureJsonFile(filePath: string): Record<string, unknown> | null {
    const parentDir = path.dirname(filePath);
    assertNotSymlink(parentDir);

    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fd: number | null = null;
    try {
        fd = fs.openSync(filePath, openFlags);
    } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return null;
        }
        if (code === 'ELOOP' || code === 'EMLINK') {
            throw new UnsafeAuthFileError(`Refusing to access symlinked credential path: ${filePath}`);
        }
        throw err;
    }

    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            throw new UnsafeAuthFileError(`Refusing to read non-regular credential file: ${filePath}`);
        }
        if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
            const modeOctal = (stat.mode & 0o777).toString(8).padStart(4, '0');
            throw new UnsafeAuthFileError(
                `Refusing to read credential file with unsafe permissions (${modeOctal}): ${filePath}. Run chmod 600 "${filePath}" to fix.`
            );
        }
        const raw = fs.readFileSync(fd, 'utf8');
        if (!raw.trim()) {
            return null;
        }
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err: unknown) {
        if (err instanceof UnsafeAuthFileError) {
            throw err;
        }
        return null;
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // Ignore close errors
            }
        }
    }
}

function writeSecureJsonFile(filePath: string, payload: unknown): void {
    const parentDir = path.dirname(filePath);
    const parentStatBefore = assertNotSymlink(parentDir);
    assertNotSymlink(filePath);

    if (!parentStatBefore) {
        fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
        assertNotSymlink(parentDir);
        try {
            fs.chmodSync(parentDir, 0o700);
        } catch {
            // Ignore chmod errors on non-POSIX filesystems
        }
    }

    assertNotSymlink(filePath);
    const tmpPath = path.join(
        parentDir,
        `.${path.basename(filePath)}.${crypto.randomBytes(8).toString('hex')}.tmp`
    );
    const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0);

    let fd: number | null = null;
    try {
        fd = fs.openSync(tmpPath, openFlags, 0o600);
        try {
            fs.fchmodSync(fd, 0o600);
        } catch {
            // Ignore fchmod errors on non-POSIX filesystems
        }
        const content = `${JSON.stringify(payload, null, 2)}\n`;
        fs.writeSync(fd, content, 0, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;

        assertNotSymlink(filePath);
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                // Ignore close errors during cleanup
            }
        }
        try {
            if (fs.existsSync(tmpPath)) {
                fs.unlinkSync(tmpPath);
            }
        } catch {
            // Ignore cleanup errors
        }
        throw err;
    }
}

export function loadAuthStore(filePath: string): AuthStoreData {
    const origins: Record<string, StoredAuthEntry> = Object.create(null);
    const empty: AuthStoreData = { version: 1, origins };
    const parsed = readSecureJsonFile(filePath);
    if (!parsed || !parsed.origins || typeof parsed.origins !== 'object') {
        return empty;
    }
    for (const [k, v] of Object.entries(parsed.origins as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v && typeof v === 'object') {
            const entry = v as Record<string, unknown>;
            if (typeof entry.token === 'string' && entry.token.trim()) {
                origins[k] = {
                    token: entry.token.trim(),
                    expiresAt: typeof entry.expiresAt === 'string' ? entry.expiresAt : null,
                    username: typeof entry.username === 'string' ? entry.username : null,
                    permission: typeof entry.permission === 'string' ? entry.permission : null,
                    savedAt: typeof entry.savedAt === 'string' ? entry.savedAt : new Date().toISOString(),
                };
            }
        }
    }
    return { version: 1, origins };
}

export function saveAuthStore(filePath: string, data: AuthStoreData): void {
    const payload: AuthStoreData = {
        version: 1,
        origins: data.origins || Object.create(null),
    };
    writeSecureJsonFile(filePath, payload);
}

export function loadPendingLoginStore(filePath: string): PendingLoginStoreData {
    const origins: Record<string, PendingLoginEntry> = Object.create(null);
    const empty: PendingLoginStoreData = { version: 1, origins };
    const parsed = readSecureJsonFile(filePath);
    if (!parsed || !parsed.origins || typeof parsed.origins !== 'object') {
        return empty;
    }
    for (const [k, v] of Object.entries(parsed.origins as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v && typeof v === 'object') {
            const entry = v as Record<string, unknown>;
            if (typeof entry.deviceCode === 'string' && entry.deviceCode.trim()) {
                origins[k] = {
                    deviceCode: entry.deviceCode.trim(),
                    clientId: typeof entry.clientId === 'string' ? entry.clientId.trim() : '',
                    userCode: typeof entry.userCode === 'string' ? entry.userCode.trim() : '',
                    verificationUri: typeof entry.verificationUri === 'string'
                        ? entry.verificationUri.trim()
                        : 'https://github.com/login/device',
                    expiresAt: typeof entry.expiresAt === 'string' ? entry.expiresAt : '',
                    interval: typeof entry.interval === 'number' && Number.isFinite(entry.interval) && entry.interval > 0
                        ? entry.interval
                        : 5,
                    savedAt: typeof entry.savedAt === 'string' ? entry.savedAt : new Date().toISOString(),
                };
            }
        }
    }
    return { version: 1, origins };
}

export function savePendingLoginStore(filePath: string, data: PendingLoginStoreData): void {
    const payload: PendingLoginStoreData = {
        version: 1,
        origins: data.origins || Object.create(null),
    };
    writeSecureJsonFile(filePath, payload);
}

function clearPendingLoginEntry(filePath: string, origin: string): void {
    const store = loadPendingLoginStore(filePath);
    if (!(origin in store.origins)) {
        return;
    }
    delete store.origins[origin];
    if (Object.keys(store.origins).length === 0) {
        assertNotSymlink(path.dirname(filePath));
        const stat = assertNotSymlink(filePath);
        if (stat) {
            try {
                fs.unlinkSync(filePath);
            } catch {
                savePendingLoginStore(filePath, store);
            }
        }
        return;
    }
    savePendingLoginStore(filePath, store);
}

export function resolveAuthCredential(
    apiUrl: string,
    env: NodeJS.ProcessEnv = process.env,
    io: PrismCliIo = {},
    flags: ParsedCliArgs['flags'] = {}
): ResolvedAuthCredential | null {
    const warnStderr = io.stderr || ((msg: string) => console.error(msg));
    const effectiveApiUrl = (apiUrl || flags.apiUrl || DEFAULT_API_URL).trim();

    if (env.PRISM_TOKEN && env.PRISM_TOKEN.trim()) {
        const token = env.PRISM_TOKEN.trim();
        if (token.startsWith('prism_cli_v1.')) {
            const tokenAud = extractPrismTokenAudience(token);
            const targetOrigin = normalizeApiOrigin(effectiveApiUrl);
            if (!tokenAud || normalizeApiOrigin(tokenAud) !== targetOrigin) {
                const actualAud = tokenAud ? normalizeApiOrigin(tokenAud) : 'unknown/malformed';
                throw new TokenAudienceMismatchError(
                    `Refusing to send PRISM_TOKEN scoped to '${actualAud}' to mismatched API origin '${targetOrigin}'.`,
                    actualAud,
                    targetOrigin
                );
            }
        }
        return {
            headerName: 'Authorization',
            headerValue: `Bearer ${token}`,
            token,
            source: 'env:PRISM_TOKEN',
            authType: 'prism-cli',
        };
    }

    const authFile = resolveAuthFilePath(env, io);
    const store = loadAuthStore(authFile);
    const origin = normalizeApiOrigin(effectiveApiUrl);
    const entry = store.origins[origin];
    if (entry && entry.token) {
        const notExpired = !entry.expiresAt || Date.parse(entry.expiresAt) > Date.now();
        if (notExpired) {
            if (entry.token.startsWith('prism_cli_v1.')) {
                const storedAud = extractPrismTokenAudience(entry.token);
                if (storedAud && normalizeApiOrigin(storedAud) !== origin) {
                    throw new TokenAudienceMismatchError(
                        `Refusing to send stored Prism CLI token scoped to '${normalizeApiOrigin(storedAud)}' to mismatched API origin '${origin}'.`,
                        normalizeApiOrigin(storedAud),
                        origin
                    );
                }
            }
            return {
                headerName: 'Authorization',
                headerValue: `Bearer ${entry.token}`,
                token: entry.token,
                source: 'auth-store',
                authType: 'prism-cli',
                expiresAt: entry.expiresAt,
                username: entry.username,
                permission: entry.permission,
            };
        }
    }

    if (env.PRISM_GITHUB_TOKEN && env.PRISM_GITHUB_TOKEN.trim()) {
        const token = env.PRISM_GITHUB_TOKEN.trim();
        warnStderr(
            "[prism] Warning: PRISM_GITHUB_TOKEN is deprecated. Run 'prism login' (GitHub OAuth Device Flow) or set PRISM_TOKEN instead."
        );
        return {
            headerName: 'X-Prism-Github-Token',
            headerValue: token,
            token,
            source: 'env:PRISM_GITHUB_TOKEN',
            authType: 'github',
            deprecated: true,
        };
    }

    return null;
}

function safeEncodeShareLink(runIds: string[]): string {
    if (!Array.isArray(runIds) || runIds.length === 0) return '';
    try {
        if (runIds.every((id) => isValidUuid(id))) {
            const encoded = encodeShareLink(runIds);
            if (encoded) return encoded;
        }
    } catch {
        // Fallback for non-UUID test IDs
    }
    return Buffer.from(runIds.join(','), 'utf8').toString('base64url');
}

function buildShareUrl(uiUrl: string, runIds: string[], experimentId?: string | null): string {
    const base = (uiUrl || DEFAULT_UI_URL).replace(/\/+$/, '');
    const encoded = safeEncodeShareLink(runIds);
    return `${base}/?view=results-store&benchmarks=${encodeURIComponent(encoded)}${experimentId ? `&experimentId=${encodeURIComponent(experimentId)}` : ''}`;
}

export function createForkedBundle(
    sourcePayload: Record<string, unknown>,
    options: { label?: string; tags?: string[] } = {}
): { payload: Record<string, unknown>; bundle: Record<string, unknown>; newRunId: string } {
    const { payload, newRunId } = forkBenchmarkPayload(sourcePayload, [], {});
    const forkedPayload = payload as Record<string, unknown>;

    if (options.label && options.label.trim()) {
        forkedPayload.runLabel = options.label.trim();
        if (Array.isArray(forkedPayload.entries)) {
            forkedPayload.entries = (forkedPayload.entries as Array<Record<string, unknown>>).map((entry) => ({
                ...entry,
                run_description: options.label!.trim(),
            }));
        }
    }

    if (Array.isArray(options.tags) && options.tags.length > 0) {
        const existingTags = Array.isArray(forkedPayload.tags) ? (forkedPayload.tags as string[]) : [];
        forkedPayload.tags = Array.from(new Set([...existingTags, ...options.tags]));
    }

    const bundle = buildForkedBundle(forkedPayload, sourcePayload) as Record<string, unknown>;
    return {
        payload: forkedPayload,
        bundle,
        newRunId,
    };
}

function collectScrubbableFiles(targetPath: string): string[] {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
        return [];
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
        return [resolved];
    }

    const files: string[] = [];
    const walk = (dir: string) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (/\.(yaml|yml|json|log|txt)$/i.test(entry.name)) {
                files.push(fullPath);
            }
        }
    };
    walk(resolved);
    return files;
}

function buildAssembleOptions(flags: ParsedCliArgs['flags']) {
    const parsedReviewers = flags.reviewers
        ? flags.reviewers.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
    const resolvedTargetState = flags.publish ? 'public' : flags.targetState;

    return {
        dropFailedStages: Boolean(flags.dropFailedStages),
        model: flags.model,
        model_name: flags.model,
        hardware: flags.hardware,
        hardware_name: flags.hardware,
        chips: flags.chips,
        accelerator_count: flags.chips,
        tool: flags.tool,
        inference_tool: flags.tool,
        toolVersion: flags.toolVersion,
        inference_tool_version: flags.toolVersion,
        harness: flags.harness,
        benchmark_harness: flags.harness,
        harnessVersion: flags.harnessVersion,
        benchmark_harness_version: flags.harnessVersion,
        wellLitPath: flags.wellLitPath,
        well_lit_path: flags.wellLitPath,
        experimentId: flags.experimentId,
        experimentLabel: flags.experimentLabel,
        baseline: flags.baseline,
        targetState: resolvedTargetState,
        dcoSignoff: flags.dcoSignoff,
        reviewers: parsedReviewers,
        overrides: {
            ...(flags.model ? { model_name: flags.model } : {}),
            ...(flags.hardware ? { hardware_name: flags.hardware } : {}),
            ...(flags.chips !== undefined ? { accelerator_count: flags.chips } : {}),
            ...(flags.tool ? { inference_tool: flags.tool } : {}),
            ...(flags.toolVersion ? { inference_tool_version: flags.toolVersion } : {}),
            ...(flags.harness ? { benchmark_harness: flags.harness } : {}),
            ...(flags.harnessVersion ? { benchmark_harness_version: flags.harnessVersion } : {}),
            ...(flags.wellLitPath ? { well_lit_path: flags.wellLitPath } : {}),
            ...(parsedReviewers ? { requested_reviewers: parsedReviewers } : {}),
            ...(flags.dcoSignoff ? { dco_signoff: flags.dcoSignoff } : {}),
        },
    };
}

interface NormalizedArm {
    armKey: string;
    path: string;
    runLabel: string;
    isBaseline: boolean;
    isValid: boolean;
    errors: string[];
    warnings: string[];
    fieldErrors: Record<string, unknown>;
    remediation: Record<string, unknown> | null;
    bundle: Record<string, unknown>;
    piiReport: PiiReportNormalized;
    droppedStages: number[];
}

function normalizeAssembledOutput(
    assembledRaw: unknown,
    flags: ParsedCliArgs['flags']
): {
    experimentId: string | null;
    experimentLabel: string | null;
    experimentConfig: Record<string, unknown>;
    arms: NormalizedArm[];
    piiReport: PiiReportNormalized;
} {
    const obj = (assembledRaw && typeof assembledRaw === 'object' && !Array.isArray(assembledRaw))
        ? (assembledRaw as Record<string, unknown>)
        : {};
    const rawArms = Array.isArray(assembledRaw)
        ? assembledRaw
        : (Array.isArray(obj.arms) ? obj.arms : []);

    const experimentObj = (obj.experiment && typeof obj.experiment === 'object')
        ? (obj.experiment as Record<string, unknown>)
        : {};

    const experimentId = String(
        flags.experimentId ||
        obj.experimentId ||
        obj.experiment_id ||
        experimentObj.id ||
        experimentObj.experiment_id ||
        ''
    ) || null;

    const experimentLabel = String(
        flags.experimentLabel ||
        obj.experimentLabel ||
        obj.experiment_label ||
        experimentObj.label ||
        experimentObj.experiment_label ||
        ''
    ) || null;

    const armPiiReports: Array<Record<string, unknown>> = [];
    if (obj.piiReport && typeof obj.piiReport === 'object') {
        armPiiReports.push(obj.piiReport as Record<string, unknown>);
    }

    const arms: NormalizedArm[] = rawArms.map((rawArm: Record<string, unknown>, idx: number) => {
        const rawBundle = ((rawArm.bundle || rawArm.payload || rawArm) as Record<string, unknown>);
        const scrubbedRes = rawArm.piiReport
            ? {
                bundle: rawBundle,
                piiReport: normalizePiiReport(rawArm.piiReport as Record<string, unknown>),
            }
            : scrubBundlePii(rawBundle);

        if (!obj.piiReport) {
            armPiiReports.push(scrubbedRes.piiReport as unknown as Record<string, unknown>);
        }

        const bundle = scrubbedRes.bundle as Record<string, unknown>;
        if (experimentId && !bundle.experiment_id) {
            bundle.experiment_id = experimentId;
        }
        if (experimentLabel && !bundle.experiment_label) {
            bundle.experiment_label = experimentLabel;
        }

        const validation = (rawArm.validation && typeof rawArm.validation === 'object')
            ? (rawArm.validation as Record<string, unknown>)
            : (validatePrismUploadStructure(bundle, { isUpload: true }) as Record<string, unknown>);

        const errors = Array.isArray(rawArm.errors)
            ? (rawArm.errors as string[])
            : (Array.isArray(validation.errors) ? (validation.errors as string[]) : []);
        const warnings = Array.isArray(rawArm.warnings)
            ? (rawArm.warnings as string[])
            : (Array.isArray(validation.warnings) ? (validation.warnings as string[]) : []);
        const fieldErrors = (rawArm.fieldErrors && typeof rawArm.fieldErrors === 'object')
            ? (rawArm.fieldErrors as Record<string, unknown>)
            : ((validation.fieldErrors as Record<string, unknown>) || {});
        const isValid = rawArm.isValid !== undefined
            ? Boolean(rawArm.isValid)
            : Boolean(validation.isValid && errors.length === 0);

        const armKey = String(rawArm.armKey || rawArm.key || bundle.runLabel || `arm-${idx + 1}`);
        const armPath = String(rawArm.path || rawArm.dirPath || '.');
        const runLabel = String(bundle.runLabel || rawArm.runLabel || rawArm.run_label || armKey);

        const isBaseline = Boolean(
            rawArm.is_baseline ||
            rawArm.isBaseline ||
            (flags.baseline && (
                armKey === flags.baseline ||
                armPath === flags.baseline ||
                path.basename(armPath) === flags.baseline
            ))
        );

        let remediation: Record<string, unknown> | null = null;
        if (!isValid) {
            if (rawArm.remediation && typeof rawArm.remediation === 'object') {
                remediation = rawArm.remediation as Record<string, unknown>;
            } else if (typeof buildRemediationRecipe === 'function') {
                remediation = buildRemediationRecipe(
                    { isValid, errors, warnings, fieldErrors },
                    { armKey, path: armPath, bundle }
                ) as Record<string, unknown>;
            }
        }

        return {
            armKey,
            path: armPath,
            runLabel,
            isBaseline,
            isValid,
            errors,
            warnings,
            fieldErrors,
            remediation,
            bundle,
            piiReport: scrubbedRes.piiReport,
            droppedStages: Array.isArray(rawArm.droppedStages) ? (rawArm.droppedStages as number[]) : [],
        };
    });

    const piiReport = armPiiReports.length > 0
        ? mergePiiReports(armPiiReports)
        : normalizePiiReport(null);

    return {
        experimentId,
        experimentLabel,
        experimentConfig: experimentObj,
        arms,
        piiReport,
    };
}

interface StageMetricPoint {
    throughput: number | null;
    ttftMs: number | null;
    tpotMs: number | null;
    latencyMs: number | null;
}

function extractRunComparisonMetrics(
    runPayload: Record<string, unknown>,
    options: { sloTtftMs?: number; sloTpotMs?: number } = {}
) {
    const entries = Array.isArray(runPayload.entries)
        ? (runPayload.entries as Array<Record<string, unknown>>)
        : [];

    const stagePoints: StageMetricPoint[] = [];

    for (const entry of entries) {
        let throughput: number | null = null;
        let ttftMs: number | null = null;
        let tpotMs: number | null = null;
        let latencyMs: number | null = null;

        const rawReport = entry.raw_report || entry.rawReport;
        if (rawReport) {
            const parsedStage = parseReportV02(rawReport, String(entry.filename || 'stage.yaml'));
            if (parsedStage) {
                parsedStage.model_name = runPayload.model_name || null;
                parsedStage.hardware = runPayload.hardware || null;
                const norm = stageToEntry(parsedStage) as Record<string, unknown>;
                if (typeof norm.throughput === 'number') throughput = norm.throughput;
                const normTtft = norm.ttft as Record<string, unknown> | number | undefined;
                if (typeof normTtft === 'number') ttftMs = normTtft;
                else if (normTtft && typeof normTtft.mean === 'number') ttftMs = normTtft.mean;
                if (typeof norm.tpot === 'number') tpotMs = norm.tpot;
                const normLat = norm.latency as Record<string, unknown> | number | undefined;
                if (typeof normLat === 'number') latencyMs = normLat;
                else if (normLat && typeof normLat.mean === 'number') latencyMs = normLat.mean;
            }
        }

        // Fallback to direct properties on entry or raw_report for lightweight test fixtures
        if (throughput === null && typeof entry.throughput === 'number') {
            throughput = entry.throughput;
        }
        if (ttftMs === null) {
            if (typeof entry.ttft_ms === 'number') ttftMs = entry.ttft_ms;
            else if (typeof entry.ttft === 'number') ttftMs = entry.ttft;
            else if (entry.ttft && typeof (entry.ttft as Record<string, unknown>).mean === 'number') {
                ttftMs = (entry.ttft as Record<string, number>).mean;
            }
        }
        if (tpotMs === null) {
            if (typeof entry.tpot_ms === 'number') tpotMs = entry.tpot_ms;
            else if (typeof entry.tpot === 'number') tpotMs = entry.tpot;
            else if (entry.tpot && typeof (entry.tpot as Record<string, unknown>).mean === 'number') {
                tpotMs = (entry.tpot as Record<string, number>).mean;
            }
        }
        if (latencyMs === null) {
            if (typeof entry.latency_ms === 'number') latencyMs = entry.latency_ms;
            else if (typeof entry.latency === 'number') latencyMs = entry.latency;
            else if (entry.latency && typeof (entry.latency as Record<string, unknown>).mean === 'number') {
                latencyMs = (entry.latency as Record<string, number>).mean;
            }
        }

        stagePoints.push({ throughput, ttftMs, tpotMs, latencyMs });
    }

    const validThroughputs = stagePoints.map((p) => p.throughput).filter((v): v is number => typeof v === 'number');
    const validTtfts = stagePoints.map((p) => p.ttftMs).filter((v): v is number => typeof v === 'number');
    const validTpots = stagePoints.map((p) => p.tpotMs).filter((v): v is number => typeof v === 'number');
    const validLatencies = stagePoints.map((p) => p.latencyMs).filter((v): v is number => typeof v === 'number');

    const maxThroughput = validThroughputs.length > 0 ? Math.max(...validThroughputs) : 0;
    const minTtftMs = validTtfts.length > 0 ? Math.min(...validTtfts) : null;
    const meanTtftMs = validTtfts.length > 0
        ? validTtfts.reduce((a, b) => a + b, 0) / validTtfts.length
        : null;
    const minTpotMs = validTpots.length > 0 ? Math.min(...validTpots) : null;
    const meanTpotMs = validTpots.length > 0
        ? validTpots.reduce((a, b) => a + b, 0) / validTpots.length
        : null;
    const minLatencyMs = validLatencies.length > 0 ? Math.min(...validLatencies) : null;
    const meanLatencyMs = validLatencies.length > 0
        ? validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length
        : null;

    const hasSlo = options.sloTtftMs !== undefined || options.sloTpotMs !== undefined;
    let sloPass: boolean | null = null;
    let passingStages = stagePoints.length;
    let maxSloThroughput: number | null = null;

    if (hasSlo) {
        const passing = stagePoints.filter((pt) => {
            if (options.sloTtftMs !== undefined && pt.ttftMs !== null && pt.ttftMs > options.sloTtftMs) {
                return false;
            }
            if (options.sloTpotMs !== undefined && pt.tpotMs !== null && pt.tpotMs > options.sloTpotMs) {
                return false;
            }
            return true;
        });
        passingStages = passing.length;
        sloPass = passing.length > 0;
        const passingTputs = passing.map((p) => p.throughput).filter((v): v is number => typeof v === 'number');
        maxSloThroughput = passingTputs.length > 0 ? Math.max(...passingTputs) : 0;
    }

    const hwObj = runPayload.hardware as Record<string, unknown> | undefined;
    const hardwareLabel = hwObj?.hardware_name
        ? `${hwObj.hardware_name}${hwObj.accelerator_count ? ` x${hwObj.accelerator_count}` : ''}`
        : String(runPayload.hardware || 'Unknown');

    return {
        runId: String(runPayload.runId || runPayload.run_id || ''),
        runLabel: String(runPayload.runLabel || runPayload.run_label || runPayload.runId || 'Run'),
        model_name: String(runPayload.model_name || runPayload.model || ''),
        hardware: hardwareLabel,
        stageCount: stagePoints.length,
        maxThroughput,
        minTtftMs,
        meanTtftMs,
        minTpotMs,
        meanTpotMs,
        minLatencyMs,
        meanLatencyMs,
        sloPass,
        passingStages,
        maxSloThroughput,
    };
}

function formatPctDelta(current: number | null, baseline: number | null): { pct: number | null; formatted: string } {
    if (current === null || baseline === null || baseline === 0) {
        return { pct: null, formatted: 'N/A' };
    }
    const pct = ((current - baseline) / baseline) * 100;
    const sign = pct > 0 ? '+' : '';
    return { pct: Number(pct.toFixed(2)), formatted: `${sign}${pct.toFixed(1)}%` };
}

const SUPPORTED_COMMANDS = [
    'login',
    'whoami',
    'logout',
    'init',
    'scrub',
    'validate',
    'submit',
    'list',
    'get',
    'compare',
    'promote',
    'review',
    'fork',
] as const;

const VALID_TARGET_STATES = new Set(['unlisted', 'submitted_pending_review', 'public', 'promoted']);

interface SubcommandHelpSpec {
    usage: string;
    description: string;
    options: string[];
    examples: string[];
}

const SUBCOMMAND_HELP: Record<string, SubcommandHelpSpec> = {
    login: {
        usage: 'prism login [options]',
        description: 'Authenticate with Prism via GitHub App OAuth Device Flow and store an origin-scoped Prism CLI token.',
        options: [
            '--start                          Start Device Flow, save pending state to pending-login.json (0600), and return verificationUri and userCode immediately (for agents)',
            '--complete [deviceCode]          Complete a previously started Device Flow by reading pending-login.json (or explicit deviceCode / PRISM_DEVICE_CODE)',
            '--client-id <clientId>           Override GitHub App client_id instead of discovering from /api/auth/cli/config',
            '--timeout <seconds>              Maximum polling duration in seconds (default: device code expires_in, or 120s in --complete mode)',
            '--api-url <url>                  Prism API base URL (default: $PRISM_API_URL or https://prism.llm-d.ai)',
            '--allow-insecure-http            Allow credential transmission over non-localhost plaintext http:// URLs',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism login',
            'prism login --start --json',
            'prism login --complete --json',
        ],
    },
    whoami: {
        usage: 'prism whoami [options]',
        description: 'Inspect active Prism CLI authentication status, identity, role, and token expiration for the target API origin.',
        options: [
            '--api-url <url>                  Prism API base URL (default: $PRISM_API_URL or https://prism.llm-d.ai)',
            '--allow-insecure-http            Allow credential transmission over non-localhost plaintext http:// URLs',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism whoami',
            'prism whoami --json',
        ],
    },
    logout: {
        usage: 'prism logout [options]',
        description: 'Revoke the stored Prism CLI token on the server (best-effort) and remove local credentials for the target API origin.',
        options: [
            '--api-url <url>                  Prism API base URL (default: $PRISM_API_URL or https://prism.llm-d.ai)',
            '--allow-insecure-http            Allow credential transmission over non-localhost plaintext http:// URLs',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism logout',
            'prism logout --json',
        ],
    },
    init: {
        usage: 'prism init [dir] [options]',
        description: 'Scan a benchmark directory, infer metadata, scrub PII, and write experiment.yaml.',
        options: [
            '-o, --output <path>              Output path for experiment.yaml (default: <dir>/experiment.yaml)',
            '--target-state <state>           Visibility state: unlisted | submitted_pending_review | public | promoted (default: submitted_pending_review)',
            '--publish                        Shorthand for --target-state public',
            '--experiment-label <label>       Human-readable campaign or experiment label',
            '--experiment-id <uuid>           Explicit campaign/experiment UUID',
            '--label <runLabel>               Explicit run_label when initializing a single-arm run',
            '--baseline <armKeyOrDir>         Designate the baseline arm in a multi-arm directory',
            '--dco-signoff "Name <email>"     Pre-populate DCO 1.1 attribution in experiment.yaml',
            '--reviewers <user1,user2>        Comma-separated GitHub handles for review',
            '--model <org/model>              Override inferred model_name',
            '--hardware <name>                Override inferred hardware_name (e.g., H100, TPU v6e)',
            '--chips <count>                  Override inferred accelerator_count',
            '--tool <vLLM|SGLang|...>         Override inferred serving engine',
            '--tool-version <ver>             Override inferred serving engine version',
            '--harness <inference-perf|...>   Override benchmark harness name',
            '--harness-version <ver>          Override benchmark harness version',
            '--well-lit-path <name>           Set llm-d Well-Lit Path classification',
            '--tags <t1,t2>                   Comma-separated tags to attach',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism init ./results --target-state unlisted --label "Gemma-4 QPS Sweep" --json',
            'prism init ./sweep --experiment-label "Llama-3.1 PD Disagg" --baseline arm_01_baseline --json',
        ],
    },
    scrub: {
        usage: 'prism scrub [dirOrFile] [options]',
        description: 'Scan YAML, JSON, and log files for secrets, private IPs, internal hosts, home paths, and emails.',
        options: [
            '-f, --file <path>                Target file or directory to scan',
            '--in-place                       Overwrite scanned files in place with redacted content',
            '--strict                         Exit with code 2 if any PII/secrets were detected',
            '--json                           Emit structured JSON piiReport',
        ],
        examples: [
            'prism scrub ./results --json',
            'prism scrub ./results --in-place --strict --json',
        ],
    },
    validate: {
        usage: 'prism validate [dir] [options]',
        description: 'Run offline 3-tier metadata resolution, PII scrubbing, and schema validation with zero network writes.',
        options: [
            '-f, --file <experiment.yaml>     Validate an explicit experiment.yaml manifest',
            '--drop-failed-stages             Exclude saturation stages with 100% failed requests',
            '--model <org/model>              Override model_name during validation',
            '--hardware <name>                Override hardware_name during validation',
            '--chips <count>                  Override accelerator_count during validation',
            '--tool <vLLM|SGLang|...>         Override inference_tool during validation',
            '--tool-version <ver>             Override inference_tool_version during validation',
            '--json                           Emit structured JSON output with remediation recipes',
        ],
        examples: [
            'prism validate -f ./results/experiment.yaml --json',
            'prism validate ./results --drop-failed-stages --json',
        ],
    },
    submit: {
        usage: 'prism submit [dir] [options]',
        description: 'Validate, enforce mandatory human DCO sign-off gate, upload benchmark arms, and emit a Prism share URL.',
        options: [
            '-f, --file <experiment.yaml>     Submit from an experiment.yaml manifest',
            '--target-state <state>           Visibility: unlisted | submitted_pending_review | public | promoted',
            '--publish                        Shorthand for --target-state public (admin direct publish)',
            '--dco-signoff "Name <email>"     Mandatory DCO 1.1 sign-off identity',
            '--yes-user-approved              Confirm explicit human user approval for upload (mandatory)',
            '--dry-run                        Run full preflight + sign-off preview with zero network calls',
            '--drop-failed-stages             Exclude stages with 100% failed requests',
            '--reviewers <user1,user2>        Comma-separated GitHub handles to request review from',
            '--concurrency <n>                Max parallel arm uploads after baseline (default: 4)',
            '--api-url <url>                  Prism API base URL (default: PRISM_API_URL or https://prism.llm-d.ai)',
            '--ui-url <url>                   Prism UI base URL for share links',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism submit -f ./results/experiment.yaml --target-state unlisted --dco-signoff "Jane Doe <jane@example.com>" --yes-user-approved --json',
            'prism submit ./results --dry-run --json',
        ],
    },
    list: {
        usage: 'prism list [options]',
        description: 'Query benchmark runs from GET /api/results with server and client filters.',
        options: [
            '--experiment-id <uuid>           Filter runs belonging to a campaign/experiment',
            '--status <state>                 Filter by status (public, promoted, unlisted, submitted_pending_review)',
            '--own                            List runs owned by the authenticated GitHub user (includes unlisted)',
            '--model <substr>                 Case-insensitive model substring filter',
            '--hardware <substr>              Case-insensitive hardware substring filter',
            '--limit <n>                      Maximum number of runs to return',
            '--api-url <url>                  Prism API base URL',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism list --own --json',
            'prism list --experiment-id <uuid> --status public --json',
        ],
    },
    get: {
        usage: 'prism get <runId> [options]',
        description: 'Fetch a full .v1.json run bundle (and optionally export stage reports to disk).',
        options: [
            '--export-dir <dir>               Write <runId>.v1.json and raw stage YAML files to <dir>',
            '--api-url <url>                  Prism API base URL',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism get <runId> --json',
            'prism get <runId> --export-dir ./exported_run --json',
        ],
    },
    compare: {
        usage: 'prism compare [runIds...] [options]',
        description: 'Compute Throughput, TTFT, and TPOT deltas vs. baseline, evaluate SLOs, and generate a Markdown table + share link.',
        options: [
            '--experiment-id <uuid>           Compare all runs in an experiment campaign',
            '--baseline <runIdOrLabel>        Explicit baseline runId or runLabel',
            '--slo-ttft-ms <ms>               Mean TTFT SLO threshold in milliseconds',
            '--slo-tpot-ms <ms>               Mean TPOT SLO threshold in milliseconds',
            '--markdown                       Print Markdown comparison table',
            '--api-url <url>                  Prism API base URL',
            '--ui-url <url>                   Prism UI base URL for share links',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism compare <runId1> <runId2> --baseline <runId1> --markdown --json',
            'prism compare --experiment-id <uuid> --slo-ttft-ms 200 --slo-tpot-ms 50 --json',
        ],
    },
    promote: {
        usage: 'prism promote [runId...] [options]',
        description: 'Promote owner unlisted/draft run(s) to submitted_pending_review.',
        options: [
            '--experiment-id <uuid>           Promote all runs in an experiment campaign',
            '--status <state>                 Target promotion state (default: submitted_pending_review)',
            '--api-url <url>                  Prism API base URL',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism promote <runId> --json',
            'prism promote --experiment-id <uuid> --json',
        ],
    },
    review: {
        usage: 'prism review [runId...] [options]',
        description: 'Submit an admin review decision (public, promoted, changes_requested, rejected).',
        options: [
            '--experiment-id <uuid>           Review all runs in an experiment campaign',
            '--status <decision>              Decision: public | promoted | changes_requested | rejected (default: public)',
            '--feedback <text>                Reviewer note or feedback message',
            '--api-url <url>                  Prism API base URL',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism review <runId> --status public --feedback "LGTM" --json',
        ],
    },
    fork: {
        usage: 'prism fork <runId> [options]',
        description: 'Clone an existing run bundle with forked_from lineage metadata.',
        options: [
            '--label <runLabel>               New runLabel for the forked bundle',
            '--tags <t1,t2>                   Comma-separated tags to add to the forked bundle',
            '-o, --output <file.json>         Write forked payload JSON to disk',
            '--api-url <url>                  Prism API base URL',
            '--json                           Emit structured JSON output',
        ],
        examples: [
            'prism fork <runId> --label "Forked Baseline" -o forked.json --json',
        ],
    },
};

function buildHelpPayload(subcommand?: string | null): Record<string, unknown> {
    const normalizedSub = subcommand && SUBCOMMAND_HELP[subcommand] ? subcommand : null;
    if (normalizedSub) {
        const spec = SUBCOMMAND_HELP[normalizedSub];
        const lines = [
            `Usage: ${spec.usage}`,
            '',
            spec.description,
            '',
            'Options:',
            ...spec.options.map((opt) => `  ${opt}`),
            '',
            'Examples:',
            ...spec.examples.map((ex) => `  ${ex}`),
        ];
        return {
            ok: true,
            exitCode: 0,
            command: 'help',
            subcommand: normalizedSub,
            version: PRISM_CLI_VERSION,
            commands: [...SUPPORTED_COMMANDS],
            usage: spec.usage,
            description: spec.description,
            options: spec.options,
            examples: spec.examples,
            message: lines.join('\n'),
        };
    }

    const topLines = [
        'Usage: prism <login|whoami|logout|init|scrub|validate|submit|list|get|compare|promote|review|fork> [options]',
        '',
        `Prism Results Store CLI (${PRISM_CLI_VERSION})`,
        '',
        'Commands:',
        '  login               Authenticate via GitHub App Device Flow (--start / --complete for agents)',
        '  whoami              Inspect active authentication status, user identity, and token expiry',
        '  logout              Revoke stored token on the server and remove local credentials for apiUrl',
        '  init [dir]          Discover BR v0.2 stages, infer metadata, scrub PII, and write experiment.yaml',
        '  scrub [path]        Redact secrets, private IPs, internal hosts, paths, and emails',
        '  validate [dir]      Offline 3-tier metadata resolution, PII check, and schema validation',
        '  submit [dir]        Validate, enforce human DCO sign-off gate, upload arms, and emit share URL',
        '  list                Query runs from GET /api/results (--own, --experiment-id, --status)',
        '  get <runId>         Fetch full .v1.json run bundle (--export-dir to extract stage files)',
        '  compare [runIds...] Compute Throughput/TTFT/TPOT deltas, SLO checks, and Markdown table',
        '  promote [runId]     Promote unlisted run(s) to submitted_pending_review',
        '  review [runId]      Admin review decision (public, promoted, changes_requested, rejected)',
        '  fork <runId>        Clone an existing run with forked_from lineage metadata',
        '',
        'Global Options:',
        '  --json                   Emit deterministic machine-readable JSON output',
        '  --api-url <url>          Prism API URL (default: $PRISM_API_URL or https://prism.llm-d.ai)',
        '  --allow-insecure-http    Allow credentials over non-localhost plaintext http:// URLs',
        '  -h, --help               Show help (run `prism <command> --help` for subcommand flags)',
        '',
        'Exit Codes: 0 = success, 1 = runtime/API/auth error, 2 = preflight/sign-off failed (0 network writes), 3 = partial batch failure',
    ];

    return {
        ok: true,
        exitCode: 0,
        command: 'help',
        subcommand: null,
        version: PRISM_CLI_VERSION,
        commands: [...SUPPORTED_COMMANDS],
        message: topLines.join('\n'),
    };
}

export async function runPrismCli(argv: string[], io: PrismCliIo = {}): Promise<PrismCliResult> {
    const stdout = io.stdout || ((msg: string) => console.log(msg));
    const rawStderr = io.stderr || ((msg: string) => console.error(msg));
    const stderr = io.stderr || io.stdout || ((msg: string) => console.error(msg));
    const fetchFn = io.fetchImpl || globalThis.fetch;
    const env = io.env || process.env;
    const sleepFn = io.sleepFn || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    const { command, positionals, flags } = parseCliArgs(argv);
    const apiUrl = (flags.apiUrl || env.PRISM_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
    const uiUrl = (flags.uiUrl || env.PRISM_UI_URL || DEFAULT_UI_URL).replace(/\/+$/, '');

    const emitResult = (exitCode: number, payload: Record<string, unknown>): PrismCliResult => {
        if (exitCode !== 0 && !payload.issueReport) {
            payload.issueReport = makeIssueReport({
                command,
                errorCode: String(payload.error || 'CLI_ERROR'),
                message: String(payload.message || payload.summary || 'Command failed'),
                exitCode,
                details: payload.errors || payload.details,
            });
        }

        if (flags.json) {
            stdout(JSON.stringify(payload, null, 2));
        } else {
            if (typeof payload.markdown === 'string' && payload.markdown) {
                stdout(payload.markdown);
            } else if (typeof payload.message === 'string' && payload.message) {
                if (exitCode === 0) stdout(payload.message);
                else stderr(payload.message);
            } else if (typeof payload.summary === 'string' && payload.summary) {
                if (exitCode === 0) stdout(payload.summary);
                else stderr(payload.summary);
            }

            if (payload.preflightSummary && typeof payload.preflightSummary === 'object') {
                const ps = payload.preflightSummary as Record<string, unknown>;
                const pii = (payload.piiReport || {}) as Record<string, unknown>;
                const logFn = exitCode === 0 ? stdout : stderr;
                logFn(`Experiment: ${ps.experimentLabel || 'N/A'} (${ps.experimentId || 'N/A'})`);
                logFn(`Target State: ${ps.targetState || 'submitted_pending_review'}`);
                logFn(`Arms Ready: ${ps.totalArms ?? 0} arm(s), ${ps.totalStages ?? 0} stage(s)`);
                logFn(`PII Redactions: ${pii.total_redactions ?? pii.totalRedactions ?? 0} item(s) scrubbed`);
                if (ps.dcoSignoff) {
                    logFn(`DCO Sign-Off: ${ps.dcoSignoff}`);
                }
            }

            if (exitCode === 2 && Array.isArray(payload.arms)) {
                const invalidArms = (payload.arms as Array<Record<string, unknown>>).filter(
                    (a) => a && a.isValid === false
                );
                for (const arm of invalidArms) {
                    stderr(`Arm '${arm.armKey}' (${arm.path || '.'}) failed validation:`);
                    if (Array.isArray(arm.errors)) {
                        for (const errLine of arm.errors as string[]) {
                            stderr(`  - ${errLine}`);
                        }
                    }
                    const rem = arm.remediation as Record<string, unknown> | null | undefined;
                    if (rem && typeof rem === 'object') {
                        if (typeof rem.hint === 'string' && rem.hint) {
                            stderr(`  Hint: ${rem.hint}`);
                        }
                        if (typeof rem.cliFlags === 'string' && rem.cliFlags) {
                            stderr(`  Suggested CLI Flags: ${rem.cliFlags}`);
                        }
                    }
                }
            }

            if (typeof payload.shareUrl === 'string' && payload.shareUrl) {
                stdout(`Share URL: ${payload.shareUrl}`);
            }
            if (exitCode !== 0 && payload.issueReport) {
                const ir = payload.issueReport as IssueReport;
                stderr(`Recommend filing a GitHub issue: ${ir.newIssueUrl}`);
            }
        }

        return { exitCode, payload };
    };

    const resolveRequestAuth = (): {
        headers: Record<string, string>;
        credential: ResolvedAuthCredential | null;
        insecureError?: PrismCliResult;
    } => {
        let credential: ResolvedAuthCredential | null = null;
        try {
            credential = resolveAuthCredential(apiUrl, env, io, flags);
        } catch (err: unknown) {
            if (err instanceof TokenAudienceMismatchError) {
                return {
                    headers: {},
                    credential: null,
                    insecureError: emitResult(2, {
                        ok: false,
                        exitCode: 2,
                        command,
                        error: 'TOKEN_AUDIENCE_MISMATCH',
                        apiUrl,
                        tokenAudience: err.tokenAudience,
                        message: err.message,
                    }),
                };
            }
            if (err instanceof UnsafeAuthFileError) {
                return {
                    headers: {},
                    credential: null,
                    insecureError: emitResult(2, {
                        ok: false,
                        exitCode: 2,
                        command,
                        error: 'UNSAFE_AUTH_FILE',
                        apiUrl,
                        message: err.message,
                    }),
                };
            }
            throw err;
        }
        if (credential && !isSecureCredentialUrl(apiUrl, Boolean(flags.allowInsecureHttp))) {
            return {
                headers: {},
                credential: null,
                insecureError: emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command,
                    error: 'INSECURE_API_URL',
                    apiUrl,
                    message: `Refusing to transmit credentials over insecure plaintext HTTP URL '${apiUrl}'. Use https://, http://localhost, or pass --allow-insecure-http to override.`,
                }),
            };
        }
        return {
            headers: credential ? { [credential.headerName]: credential.headerValue } : {},
            credential,
        };
    };

    try {
        if (command === 'help' || flags.help) {
            const helpSubcommand = command === 'help' ? positionals[0] || null : command;
            return emitResult(0, buildHelpPayload(helpSubcommand));
        }

        // -------------------------------------------------------------------
        // 0a. prism login
        // -------------------------------------------------------------------
        if (command === 'login') {
            if (!isSecureCredentialUrl(apiUrl, Boolean(flags.allowInsecureHttp))) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'login',
                    apiUrl,
                    error: 'INSECURE_API_URL',
                    message: `Refusing to authenticate over insecure plaintext HTTP URL '${apiUrl}'. Use https://, http://localhost, or pass --allow-insecure-http to override.`,
                });
            }

            const origin = normalizeApiOrigin(apiUrl);
            const pendingFile = resolvePendingLoginFilePath(env, io);
            const isCompleteMode = flags.complete !== undefined && flags.complete !== false;

            let clientId = flags.clientId ? flags.clientId.trim() : '';
            let deviceCode = '';
            let expiresIn = 900;
            let intervalSec = 5;

            if (isCompleteMode) {
                const pendingStore = loadPendingLoginStore(pendingFile);
                const pendingEntry = pendingStore.origins[origin];
                const explicitCode = typeof flags.complete === 'string' ? flags.complete.trim() : '';
                const envCode = env.PRISM_DEVICE_CODE ? env.PRISM_DEVICE_CODE.trim() : '';

                if (explicitCode) {
                    deviceCode = explicitCode;
                } else if (envCode) {
                    deviceCode = envCode;
                } else if (pendingEntry) {
                    const expired = Boolean(
                        pendingEntry.expiresAt && Date.parse(pendingEntry.expiresAt) <= Date.now()
                    );
                    if (expired) {
                        clearPendingLoginEntry(pendingFile, origin);
                        return emitResult(2, {
                            ok: false,
                            exitCode: 2,
                            command: 'login',
                            apiUrl,
                            error: 'MISSING_PENDING_LOGIN',
                            message: `Pending device login for ${origin} has expired. Run 'prism login --start --json' to start a new authorization flow.`,
                        });
                    }
                    deviceCode = pendingEntry.deviceCode;
                }

                if (!deviceCode) {
                    return emitResult(2, {
                        ok: false,
                        exitCode: 2,
                        command: 'login',
                        apiUrl,
                        error: 'MISSING_PENDING_LOGIN',
                        message: `No pending device login found for ${origin}. Run 'prism login --start --json' first.`,
                    });
                }

                if (!clientId && pendingEntry?.clientId) {
                    clientId = pendingEntry.clientId;
                }
                if (pendingEntry && Number.isFinite(pendingEntry.interval) && pendingEntry.interval > 0) {
                    intervalSec = pendingEntry.interval;
                }
            }

            if (!clientId) {
                const cfgRes = await safeFetch(fetchFn, `${apiUrl}/api/auth/cli/config`, {
                    method: 'GET',
                    headers: { Accept: 'application/json' },
                });
                let cfgData: Record<string, unknown> = {};
                try {
                    cfgData = (await cfgRes.json()) as Record<string, unknown>;
                } catch {
                    cfgData = {};
                }
                if (!cfgRes.ok) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'login',
                        apiUrl,
                        status: cfgRes.status,
                        error: String(cfgData.error || 'AUTH_CONFIG_ERROR'),
                        message: String(
                            cfgData.message ||
                            `Failed to discover CLI auth config from ${apiUrl}/api/auth/cli/config (HTTP ${cfgRes.status}).`
                        ),
                    });
                }

                if (cfgData.playgroundMode === true && !cfgData.deviceFlowEnabled) {
                    return emitResult(0, {
                        ok: true,
                        exitCode: 0,
                        command: 'login',
                        apiUrl,
                        playgroundMode: true,
                        message: 'Server is running in Playground Mode; GitHub authentication is not required.',
                    });
                }

                if (!cfgData.deviceFlowEnabled || !cfgData.githubClientId) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'login',
                        apiUrl,
                        error: 'DEVICE_FLOW_UNAVAILABLE',
                        message: String(
                            cfgData.message ||
                            `GitHub OAuth Device Flow is not enabled or configured on ${apiUrl}.`
                        ),
                    });
                }

                clientId = String(cfgData.githubClientId).trim();
            }

            if (!deviceCode) {
                const deviceRes = await safeFetch(fetchFn, GITHUB_DEVICE_CODE_URL, {
                    method: 'POST',
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ client_id: clientId }),
                });

                let deviceData: Record<string, unknown> = {};
                try {
                    deviceData = (await deviceRes.json()) as Record<string, unknown>;
                } catch {
                    deviceData = {};
                }

                if (!deviceRes.ok || typeof deviceData.device_code !== 'string' || !deviceData.device_code.trim()) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'login',
                        apiUrl,
                        error: 'DEVICE_CODE_REQUEST_FAILED',
                        message: String(
                            deviceData.error_description ||
                            deviceData.error ||
                            `GitHub device authorization request failed (HTTP ${deviceRes.status}).`
                        ),
                    });
                }

                deviceCode = deviceData.device_code.trim();
                const userCode = String(deviceData.user_code || '').trim();
                const verificationUri = String(deviceData.verification_uri || 'https://github.com/login/device').trim();
                const parsedExpires = Number(deviceData.expires_in);
                expiresIn = Number.isFinite(parsedExpires) && parsedExpires > 0 ? parsedExpires : 900;
                const parsedInterval = Number(deviceData.interval);
                intervalSec = Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval : 5;

                if (flags.start) {
                    const pendingStore = loadPendingLoginStore(pendingFile);
                    pendingStore.origins[origin] = {
                        deviceCode,
                        clientId,
                        userCode,
                        verificationUri,
                        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
                        interval: intervalSec,
                        savedAt: new Date().toISOString(),
                    };
                    savePendingLoginStore(pendingFile, pendingStore);

                    const nextCommand = 'prism login --complete --json';
                    return emitResult(0, {
                        ok: true,
                        exitCode: 0,
                        command: 'login',
                        stage: 'awaiting_user_verification',
                        apiUrl,
                        verificationUri,
                        userCode,
                        expiresIn,
                        interval: intervalSec,
                        pendingFile,
                        nextCommand,
                        message: `Open ${verificationUri} in your browser and enter code: ${userCode}\nThen run: ${nextCommand}`,
                    });
                }

                const promptOut = flags.json ? rawStderr : stdout;
                promptOut(`Open ${verificationUri} in your browser and enter code: ${userCode}`);
                promptOut(`Waiting for GitHub authorization (expires in ${Math.max(1, Math.round(expiresIn / 60))}m)...`);
            }

            const timeoutSec = flags.timeout !== undefined && flags.timeout > 0
                ? flags.timeout
                : (isCompleteMode ? 120 : expiresIn);
            const maxWaitMs = timeoutSec * 1000;
            const startedAt = Date.now();
            let simulatedElapsedMs = 0;
            let currentIntervalSec = intervalSec;
            let githubAccessToken: string | null = null;

            while (githubAccessToken === null) {
                const pollRes = await safeFetch(fetchFn, GITHUB_ACCESS_TOKEN_URL, {
                    method: 'POST',
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        client_id: clientId,
                        device_code: deviceCode,
                        grant_type: GITHUB_DEVICE_GRANT_TYPE,
                    }),
                });

                let pollData: Record<string, unknown> = {};
                try {
                    pollData = (await pollRes.json()) as Record<string, unknown>;
                } catch {
                    pollData = {};
                }

                if (typeof pollData.access_token === 'string' && pollData.access_token.trim()) {
                    githubAccessToken = pollData.access_token.trim();
                    if (isCompleteMode) {
                        clearPendingLoginEntry(pendingFile, origin);
                    }
                    break;
                }

                const pollErr = String(pollData.error || '');
                if (pollErr === 'authorization_pending') {
                    const waitMs = currentIntervalSec * 1000;
                    const elapsed = Math.max(Date.now() - startedAt, simulatedElapsedMs);
                    if (elapsed + waitMs > maxWaitMs) {
                        return emitResult(1, {
                            ok: false,
                            exitCode: 1,
                            command: 'login',
                            apiUrl,
                            error: 'DEVICE_FLOW_TIMEOUT',
                            message: `Timed out waiting for GitHub device authorization after ${timeoutSec}s. Re-run 'prism login' to try again.`,
                        });
                    }
                    await sleepFn(waitMs);
                    simulatedElapsedMs += waitMs;
                    continue;
                }

                if (pollErr === 'slow_down') {
                    const serverInterval = Number(pollData.interval);
                    currentIntervalSec = Number.isFinite(serverInterval) && serverInterval > currentIntervalSec + 5
                        ? serverInterval
                        : currentIntervalSec + 5;
                    const waitMs = currentIntervalSec * 1000;
                    const elapsed = Math.max(Date.now() - startedAt, simulatedElapsedMs);
                    if (elapsed + waitMs > maxWaitMs) {
                        return emitResult(1, {
                            ok: false,
                            exitCode: 1,
                            command: 'login',
                            apiUrl,
                            error: 'DEVICE_FLOW_TIMEOUT',
                            message: `Timed out waiting for GitHub device authorization after ${timeoutSec}s. Re-run 'prism login' to try again.`,
                        });
                    }
                    await sleepFn(waitMs);
                    simulatedElapsedMs += waitMs;
                    continue;
                }

                if (pollErr === 'access_denied') {
                    if (isCompleteMode) {
                        clearPendingLoginEntry(pendingFile, origin);
                    }
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'login',
                        apiUrl,
                        error: 'DEVICE_FLOW_DENIED',
                        message: 'GitHub device authorization was denied by the user.',
                    });
                }

                if (pollErr === 'expired_token') {
                    if (isCompleteMode) {
                        clearPendingLoginEntry(pendingFile, origin);
                    }
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'login',
                        apiUrl,
                        error: 'DEVICE_FLOW_EXPIRED',
                        message: "GitHub device code expired. Run 'prism login' to start a new authorization flow.",
                    });
                }

                if (isCompleteMode) {
                    clearPendingLoginEntry(pendingFile, origin);
                }
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'login',
                    apiUrl,
                    error: 'DEVICE_FLOW_ERROR',
                    message: String(
                        pollData.error_description ||
                        pollData.error ||
                        `GitHub device authorization failed (HTTP ${pollRes.status}).`
                    ),
                });
            }

            // Exchange raw GitHub token once at Prism and immediately discard it
            const exchangeRes = await safeFetch(fetchFn, `${apiUrl}/api/auth/cli/exchange`, {
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ github_token: githubAccessToken }),
            });
            githubAccessToken = null;

            let exchangeData: Record<string, unknown> = {};
            try {
                exchangeData = (await exchangeRes.json()) as Record<string, unknown>;
            } catch {
                exchangeData = {};
            }

            if (!exchangeRes.ok) {
                const errCode = String(
                    exchangeData.error ||
                    (exchangeRes.status === 401
                        ? 'AUTH_INVALID'
                        : exchangeRes.status === 501
                            ? 'AUTH_NOT_CONFIGURED'
                            : 'TOKEN_EXCHANGE_FAILED')
                );
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'login',
                    apiUrl,
                    status: exchangeRes.status,
                    error: errCode,
                    ...(Array.isArray(exchangeData.disallowedScopes)
                        ? { disallowedScopes: exchangeData.disallowedScopes }
                        : {}),
                    message: String(
                        exchangeData.message ||
                        exchangeData.error ||
                        `Failed to exchange GitHub token with ${apiUrl} (HTTP ${exchangeRes.status}).`
                    ),
                });
            }

            const prismToken = typeof exchangeData.token === 'string' ? exchangeData.token.trim() : '';
            if (!prismToken) {
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'login',
                    apiUrl,
                    error: 'TOKEN_EXCHANGE_FAILED',
                    message: 'Prism token exchange response did not include a CLI token.',
                });
            }

            const userObj = exchangeData.user && typeof exchangeData.user === 'object'
                ? (exchangeData.user as Record<string, unknown>)
                : {};
            const username = typeof userObj.username === 'string'
                ? userObj.username
                : (typeof exchangeData.username === 'string' ? exchangeData.username : null);
            const permission = typeof userObj.permission === 'string'
                ? userObj.permission
                : (typeof exchangeData.permission === 'string' ? exchangeData.permission : null);
            const expiresAt = typeof exchangeData.expires_at === 'string'
                ? exchangeData.expires_at
                : (typeof exchangeData.expiresAt === 'string' ? exchangeData.expiresAt : null);
            const expiresInSec = typeof exchangeData.expires_in === 'number'
                ? exchangeData.expires_in
                : (typeof exchangeData.expiresIn === 'number' ? exchangeData.expiresIn : null);

            const authFile = resolveAuthFilePath(env, io);
            const store = loadAuthStore(authFile);
            store.origins[origin] = {
                token: prismToken,
                expiresAt,
                username,
                permission,
                savedAt: new Date().toISOString(),
            };
            saveAuthStore(authFile, store);

            const humanLines = [
                `Authenticated as ${username ? `@${username}` : 'authenticated user'}${permission ? ` (role: ${permission})` : ''} for ${origin}`,
                `Session expires: ${expiresAt || 'unknown'} (saved to ${authFile})`,
            ];

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'login',
                apiUrl,
                username,
                permission,
                expiresAt,
                expiresIn: expiresInSec,
                authFile,
                message: humanLines.join('\n'),
            });
        }

        // -------------------------------------------------------------------
        // 0b. prism whoami
        // -------------------------------------------------------------------
        if (command === 'whoami') {
            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;

            const cred = auth.credential;
            const reqHeaders: Record<string, string> = {
                Accept: 'application/json',
                ...auth.headers,
            };

            let meRes = await safeFetch(fetchFn, `${apiUrl}/api/auth/cli/me`, {
                method: 'GET',
                headers: reqHeaders,
            });
            if (cred?.source === 'env:PRISM_GITHUB_TOKEN' && meRes.status === 404) {
                meRes = await safeFetch(fetchFn, `${apiUrl}/api/auth/github/me`, {
                    method: 'GET',
                    headers: reqHeaders,
                });
            }

            let meData: Record<string, unknown> = {};
            try {
                meData = (await meRes.json()) as Record<string, unknown>;
            } catch {
                meData = {};
            }

            if (!cred) {
                if (meRes.ok && meData.authenticated === true) {
                    const username = typeof meData.username === 'string' ? meData.username : null;
                    const permission = typeof meData.permission === 'string' ? meData.permission : null;
                    const playgroundMode = Boolean(meData.playgroundMode);
                    return emitResult(0, {
                        ok: true,
                        exitCode: 0,
                        command: 'whoami',
                        authenticated: true,
                        apiUrl,
                        authSource: playgroundMode ? 'playground' : 'none',
                        authType: String(meData.authType || (playgroundMode ? 'playground' : 'none')),
                        username,
                        permission,
                        expiresAt: null,
                        playgroundMode,
                        message: `Authenticated as ${username ? `@${username}` : 'anonymous'}${permission ? ` (role: ${permission})` : ''}${playgroundMode ? ' [Playground Mode]' : ''} for ${apiUrl}`,
                    });
                }

                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'whoami',
                    authenticated: false,
                    apiUrl,
                    error: 'AUTH_REQUIRED',
                    message: `Not authenticated for ${apiUrl}. Run 'prism login' to authenticate.`,
                });
            }

            if (meRes.status === 401 || meData.authenticated === false) {
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'whoami',
                    authenticated: false,
                    apiUrl,
                    authSource: cred.source,
                    authType: cred.authType,
                    error: 'AUTH_INVALID',
                    message: String(
                        meData.message ||
                        `Authentication credentials for ${apiUrl} are invalid or expired. Run 'prism login' to authenticate.`
                    ),
                });
            }

            if (!meRes.ok) {
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'whoami',
                    authenticated: false,
                    apiUrl,
                    error: 'API_WHOAMI_ERROR',
                    message: `Failed to verify authentication with ${apiUrl} (HTTP ${meRes.status}).`,
                });
            }

            const username = typeof meData.username === 'string' ? meData.username : (cred.username ?? null);
            const permission = typeof meData.permission === 'string' ? meData.permission : (cred.permission ?? null);
            const expiresAt = typeof meData.expires_at === 'string'
                ? meData.expires_at
                : (typeof meData.expiresAt === 'string' ? meData.expiresAt : (cred.expiresAt ?? null));
            const authType = typeof meData.authType === 'string' ? meData.authType : cred.authType;

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'whoami',
                authenticated: true,
                apiUrl,
                authSource: cred.source,
                authType,
                username,
                permission,
                expiresAt,
                message: `Authenticated as ${username ? `@${username}` : 'authenticated user'}${permission ? ` (role: ${permission})` : ''} for ${apiUrl} (source: ${cred.source}${expiresAt ? `, expires: ${expiresAt}` : ''})`,
            });
        }

        // -------------------------------------------------------------------
        // 0c. prism logout
        // -------------------------------------------------------------------
        if (command === 'logout') {
            const authFile = resolveAuthFilePath(env, io);
            const store = loadAuthStore(authFile);
            const origin = normalizeApiOrigin(apiUrl);
            const entry = store.origins[origin];

            let removedLocal = false;
            let serverRevoked = false;

            if (entry) {
                if (isSecureCredentialUrl(apiUrl, Boolean(flags.allowInsecureHttp))) {
                    try {
                        const revokeRes = await safeFetch(fetchFn, `${apiUrl}/api/auth/cli/revoke`, {
                            method: 'POST',
                            headers: {
                                Accept: 'application/json',
                                'Content-Type': 'application/json',
                                Authorization: `Bearer ${entry.token}`,
                            },
                            body: JSON.stringify({}),
                        });
                        if (revokeRes.ok) {
                            serverRevoked = true;
                        }
                    } catch {
                        // Best-effort server revocation; always remove local credential
                        serverRevoked = false;
                    }
                }
                delete store.origins[origin];
                saveAuthStore(authFile, store);
                removedLocal = true;
            }

            const logoutMessage = removedLocal
                ? serverRevoked
                    ? `Logged out from ${origin}: local credentials removed and token revoked on the responding server instance (for fleet-wide revocation across multi-replica deployments, use PRISM_CLI_TOKEN_MIN_IAT or rotate the signing secret).`
                    : `Logged out from ${origin}: local credentials removed (server token revocation was not confirmed).`
                : `No stored credentials found for ${origin}.`;

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'logout',
                apiUrl,
                removedLocal,
                serverRevoked,
                message: logoutMessage,
            });
        }

        // -------------------------------------------------------------------
        // 1. prism init <dir>
        // -------------------------------------------------------------------
        if (command === 'init') {
            const targetDir = positionals[0] || '.';
            const resolvedDir = path.resolve(targetDir);
            if (!fs.existsSync(resolvedDir)) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'init',
                    error: 'DIRECTORY_NOT_FOUND',
                    message: `Target directory does not exist: ${targetDir}`,
                });
            }

            const resolvedInitTargetState = flags.publish ? 'public' : flags.targetState;
            if (resolvedInitTargetState && !VALID_TARGET_STATES.has(resolvedInitTargetState)) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'init',
                    error: 'INVALID_TARGET_STATE',
                    message: `Invalid --target-state '${resolvedInitTargetState}'. Expected one of: unlisted, submitted_pending_review, public, promoted.`,
                });
            }

            const parsedReviewers = flags.reviewers
                ? flags.reviewers.split(',').map((s) => s.trim()).filter(Boolean)
                : undefined;

            const initOptions = {
                experimentId: flags.experimentId,
                experiment_id: flags.experimentId,
                experimentLabel: flags.experimentLabel,
                experiment_label: flags.experimentLabel,
                baseline: flags.baseline,
                targetState: resolvedInitTargetState,
                target_state: resolvedInitTargetState,
                dcoSignoff: flags.dcoSignoff,
                dco_signoff: flags.dcoSignoff,
                requestedReviewers: parsedReviewers,
                reviewers: parsedReviewers,
                runLabel: flags.label,
                label: flags.label,
                tags: flags.tags,
                outputPath: flags.output,
                model: flags.model,
                hardware: flags.hardware,
                chips: flags.chips,
                tool: flags.tool,
                toolVersion: flags.toolVersion,
                harness: flags.harness,
                harnessVersion: flags.harnessVersion,
                wellLitPath: flags.wellLitPath,
            };

            const initRes = (await generateExperimentYamlConfig(resolvedDir, initOptions)) as Record<string, unknown>;
            const configObject = (initRes.configObject || initRes.config || {}) as Record<string, unknown>;
            const yamlString = typeof initRes.yamlString === 'string'
                ? initRes.yamlString
                : (typeof initRes.yaml === 'string' ? initRes.yaml : yaml.dump(configObject));
            const outputPath = flags.output
                ? path.resolve(flags.output)
                : path.join(resolvedDir, 'experiment.yaml');

            const piiReport = normalizePiiReport(initRes.piiReport as Record<string, unknown>);
            const discoveredArms = Array.isArray(initRes.discoveredArms)
                ? (initRes.discoveredArms as Array<Record<string, unknown>>)
                : (Array.isArray(initRes.arms) ? (initRes.arms as Array<Record<string, unknown>>) : []);

            const getArmStageCount = (arm: Record<string, unknown>): number => {
                if (typeof arm.stageCount === 'number') return arm.stageCount;
                const bundle = arm.bundle as Record<string, unknown> | undefined;
                if (bundle && Array.isArray(bundle.entries)) return bundle.entries.length;
                if (Array.isArray(arm.entries)) return arm.entries.length;
                return 0;
            };

            const totalStages = discoveredArms.reduce((sum, arm) => sum + getArmStageCount(arm), 0);
            if (discoveredArms.length === 0 || totalStages === 0) {
                const candidateFiles = collectScrubbableFiles(resolvedDir);
                const rawLifecycleFiles = candidateFiles.filter((f) =>
                    /(?:^|\/)stage_[^/]*_lifecycle_metrics\.json$|lifecycle_metrics\.json$/i.test(f)
                );
                const relRawFiles = rawLifecycleFiles.map(
                    (f) => path.relative(resolvedDir, f) || path.basename(f)
                );

                const converterHint =
                    'Convert raw harness outputs to Benchmark Report v0.2 first using the standalone `llmd-benchmark-report` package ' +
                    '(Python >= 3.11; install via `pip install llmd-benchmark-report` or `pip install ./benchmark-report` from `llm-d/llm-d-benchmark`): ' +
                    '`benchmark-report <stage_N_lifecycle_metrics.json> <output.yaml> -w inference-perf -b 0.2` ' +
                    '(or `python -m llmd_benchmark_report.cli <stage_N_lifecycle_metrics.json> <output.yaml> -w inference-perf -b 0.2`).';

                const message =
                    relRawFiles.length > 0
                        ? `No Benchmark Report v0.2 stage reports found in ${targetDir}, but detected ${relRawFiles.length} raw inference-perf lifecycle metrics file(s) (${relRawFiles.slice(0, 3).join(', ')}). ${converterHint}`
                        : `No Benchmark Report v0.2 stage reports found in ${targetDir}. ${converterHint}`;

                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'init',
                    error: 'NO_BRV02_STAGES_FOUND',
                    message,
                    remediation: {
                        hint: converterHint,
                        installCommand: 'pip install llmd-benchmark-report',
                        converterCommand:
                            'benchmark-report <stage_N_lifecycle_metrics.json> <benchmark_report_stage_N.yaml> -w inference-perf -b 0.2',
                        pythonModuleCommand:
                            'python -m llmd_benchmark_report.cli <stage_N_lifecycle_metrics.json> <benchmark_report_stage_N.yaml> -w inference-perf -b 0.2',
                        detectedRawFiles: relRawFiles,
                    },
                    discoveredArms: [],
                    piiReport,
                });
            }

            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            fs.writeFileSync(outputPath, yamlString, 'utf8');

            const expBlock = (configObject.experiment || {}) as Record<string, unknown>;

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'init',
                outputPath,
                experimentId: expBlock.id || flags.experimentId || null,
                experimentLabel: expBlock.label || flags.experimentLabel || null,
                configObject,
                yamlString,
                discoveredArms,
                piiReport,
                message: `Initialized experiment manifest at ${outputPath} (${discoveredArms.length} arm(s) discovered).`,
            });
        }

        // -------------------------------------------------------------------
        // 2. prism scrub <dirOrFile>
        // -------------------------------------------------------------------
        if (command === 'scrub') {
            const target = flags.file || positionals[0] || '.';
            const resolvedTarget = path.resolve(target);
            if (!fs.existsSync(resolvedTarget)) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'scrub',
                    error: 'TARGET_NOT_FOUND',
                    message: `Target path does not exist: ${target}`,
                });
            }

            const files = collectScrubbableFiles(resolvedTarget);
            const fileReports: Array<Record<string, unknown>> = [];

            for (const filePath of files) {
                const rawText = fs.readFileSync(filePath, 'utf8');
                const ext = path.extname(filePath).toLowerCase();

                if (ext === '.json' || ext === '.yaml' || ext === '.yml') {
                    try {
                        const parsed = ext === '.json' ? JSON.parse(rawText) : yaml.load(rawText);
                        if (parsed && typeof parsed === 'object') {
                            const { data: scrubbedObj, piiReport: objReport } = scrubObjectPii(parsed);
                            fileReports.push(objReport as unknown as Record<string, unknown>);
                            if (flags.inPlace && objReport.total_redactions > 0) {
                                const serialized = ext === '.json'
                                    ? `${JSON.stringify(scrubbedObj, null, 2)}\n`
                                    : yaml.dump(scrubbedObj, { lineWidth: 120, noRefs: true });
                                fs.writeFileSync(filePath, serialized, 'utf8');
                            }
                            continue;
                        }
                    } catch {
                        // Fall through to plain text scrubbing if YAML/JSON parse fails
                    }
                }

                const textRes = scrubTextPii(rawText);
                const count = textRes.findings.reduce((acc, f) => acc + f.count, 0);
                const categories: Record<string, number> = {};
                for (const f of textRes.findings) {
                    categories[f.category] = (categories[f.category] || 0) + f.count;
                }
                fileReports.push({
                    scrubbed: true,
                    scrubbed_at: new Date().toISOString(),
                    total_redactions: count,
                    categories,
                    findings: textRes.findings.map((f) => ({
                        category: f.category,
                        path: path.relative(resolvedTarget, filePath) || path.basename(filePath),
                        count: f.count,
                        matchPreview: f.matchPreview,
                    })),
                });

                if (flags.inPlace && count > 0) {
                    fs.writeFileSync(filePath, textRes.text, 'utf8');
                }
            }

            const piiReport = mergePiiReports(fileReports);
            piiReport.filesScanned = files.length;

            if (flags.strict && piiReport.total_redactions > 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'scrub',
                    error: 'PII_DETECTED_STRICT',
                    message: `Strict PII check failed: ${piiReport.total_redactions} redaction(s) required across ${files.length} file(s).`,
                    piiReport,
                });
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'scrub',
                inPlace: Boolean(flags.inPlace),
                piiReport,
                message: `Scrubbed ${files.length} file(s): ${piiReport.total_redactions} sensitive item(s) redacted.`,
            });
        }

        // -------------------------------------------------------------------
        // 3. prism validate [dir]
        // -------------------------------------------------------------------
        if (command === 'validate') {
            const target = flags.file || positionals[0] || '.';
            const assembleOpts = buildAssembleOptions(flags);
            const rawAssembled = await discoverAndAssembleArms(target, assembleOpts);
            const { experimentId, experimentLabel, arms, piiReport } = normalizeAssembledOutput(rawAssembled, flags);

            if (arms.length === 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'validate',
                    error: 'PREFLIGHT_VALIDATION_FAILED',
                    summary: `No valid benchmark stage reports discovered in ${target}.`,
                    arms: [],
                    piiReport,
                });
            }

            const invalidArms = arms.filter((a) => !a.isValid);
            const armSummaries = arms.map((a) => ({
                armKey: a.armKey,
                path: a.path,
                runLabel: a.runLabel,
                isBaseline: a.isBaseline,
                isValid: a.isValid,
                stageCount: Array.isArray(a.bundle.entries) ? a.bundle.entries.length : 0,
                droppedStages: a.droppedStages,
                model_name: a.bundle.model_name,
                hardware: a.bundle.hardware,
                inference_tool: a.bundle.inference_tool,
                errors: a.errors,
                warnings: a.warnings,
                fieldErrors: a.fieldErrors,
                remediation: a.remediation,
            }));

            if (invalidArms.length > 0) {
                const primaryRemediation = invalidArms[0].remediation;
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'validate',
                    error: 'PREFLIGHT_VALIDATION_FAILED',
                    summary: `${invalidArms.length} of ${arms.length} arm(s) failed preflight validation. No runs were uploaded.`,
                    experimentId,
                    experimentLabel,
                    arms: armSummaries,
                    remediation: primaryRemediation,
                    piiReport,
                });
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'validate',
                summary: `All ${arms.length} arm(s) passed preflight validation.`,
                experimentId,
                experimentLabel,
                arms: armSummaries,
                piiReport,
            });
        }

        // -------------------------------------------------------------------
        // 4. prism submit [dir]
        // -------------------------------------------------------------------
        if (command === 'submit') {
            const target = flags.file || positionals[0] || '.';
            const assembleOpts = buildAssembleOptions(flags);
            const rawAssembled = await discoverAndAssembleArms(target, assembleOpts);
            const { experimentId, experimentLabel, experimentConfig, arms, piiReport } = normalizeAssembledOutput(rawAssembled, flags);

            if (arms.length === 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'submit',
                    error: 'PREFLIGHT_VALIDATION_FAILED',
                    summary: `No valid benchmark arms discovered in ${target}. Zero network requests made.`,
                    arms: [],
                    piiReport,
                });
            }

            const invalidArms = arms.filter((a) => !a.isValid);
            if (invalidArms.length > 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'submit',
                    error: 'PREFLIGHT_VALIDATION_FAILED',
                    summary: `${invalidArms.length} of ${arms.length} arm(s) failed preflight validation. Zero network requests made.`,
                    arms: arms.map((a) => ({
                        armKey: a.armKey,
                        path: a.path,
                        isValid: a.isValid,
                        errors: a.errors,
                        warnings: a.warnings,
                        fieldErrors: a.fieldErrors,
                        remediation: a.remediation,
                    })),
                    remediation: invalidArms[0].remediation,
                    piiReport,
                });
            }

            const targetState = flags.publish
                ? 'public'
                : String(flags.targetState || experimentConfig.target_state || 'submitted_pending_review');

            if (!VALID_TARGET_STATES.has(targetState)) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'submit',
                    error: 'INVALID_TARGET_STATE',
                    message: `Invalid target state '${targetState}'. Expected one of: unlisted, submitted_pending_review, public, promoted.`,
                    piiReport,
                });
            }

            // Resolve DCO Sign-off from CLI flag, experiment manifest, or bundle
            const rawDco = flags.dcoSignoff ||
                (typeof experimentConfig.dco_signoff === 'string' ? experimentConfig.dco_signoff : undefined) ||
                ((experimentConfig.dco_signoff as Record<string, unknown> | undefined)?.signed_off_by as string | undefined) ||
                ((arms[0].bundle.dco_signoff as Record<string, unknown> | undefined)?.signed_off_by as string | undefined) ||
                (typeof arms[0].bundle.dco_signoff === 'string' ? (arms[0].bundle.dco_signoff as string) : undefined);

            const hasValidDco = Boolean(rawDco && DCO_REGEX.test(rawDco.trim()));

            const preflightSummary = {
                experimentId: experimentId || crypto.randomUUID(),
                experimentLabel: experimentLabel || arms[0].runLabel,
                targetState,
                totalArms: arms.length,
                totalStages: arms.reduce(
                    (acc, a) => acc + (Array.isArray(a.bundle.entries) ? a.bundle.entries.length : 0),
                    0
                ),
                baselineArm: arms.find((a) => a.isBaseline)?.armKey || null,
                dcoSignoff: rawDco || null,
                arms: arms.map((a) => ({
                    armKey: a.armKey,
                    runLabel: a.runLabel,
                    isBaseline: a.isBaseline,
                    stages: Array.isArray(a.bundle.entries) ? a.bundle.entries.length : 0,
                    model_name: a.bundle.model_name,
                    hardware: a.bundle.hardware,
                    inference_tool: a.bundle.inference_tool,
                })),
            };

            if (flags.dryRun) {
                return emitResult(0, {
                    ok: true,
                    exitCode: 0,
                    command: 'submit',
                    dryRun: true,
                    preflightSummary,
                    piiReport,
                    message: 'Dry-run validation succeeded. Zero network requests made.',
                });
            }

            // Mandatory Human Contribution Sign-Off Gate & DCO Verification
            if (!hasValidDco || !flags.yesUserApproved) {
                const errorCode = !flags.yesUserApproved ? 'USER_SIGNOFF_REQUIRED' : 'DCO_SIGNOFF_REQUIRED';
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'submit',
                    error: errorCode,
                    dcoSignoffValid: hasValidDco,
                    userApproved: Boolean(flags.yesUserApproved),
                    message:
                        'Explicit user sign-off and valid DCO 1.1 attribution ("Name <email@domain>") are required before transmitting benchmark data to the Prism Results Store. Present the preflightSummary and piiReport to the user, obtain their approval, and re-run with --dco-signoff "Name <email>" --yes-user-approved.',
                    preflightSummary,
                    piiReport,
                });
            }

            const signedAt = new Date().toISOString();
            const dcoRecord = {
                signed_off_by: rawDco!.trim(),
                signed_at: signedAt,
                source: flags.dcoSignoff ? 'cli-flag' : 'experiment-manifest',
            };

            const effectiveExperimentId = preflightSummary.experimentId;
            const effectiveExperimentLabel = preflightSummary.experimentLabel;

            for (const arm of arms) {
                arm.bundle.dco_signoff = dcoRecord;
                if (arms.length > 1 || experimentId) {
                    arm.bundle.experiment_id = effectiveExperimentId;
                    arm.bundle.experiment_label = effectiveExperimentLabel;
                }
                if (!arm.bundle.agent_provenance) {
                    arm.bundle.agent_provenance = {
                        agent_name: 'prism-cli',
                        tool_version: PRISM_CLI_VERSION,
                    };
                }
            }

            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                ...auth.headers,
            };

            const succeededRunIds: string[] = [];
            const uploadedRuns: Array<Record<string, unknown>> = [];
            const failedArms: Array<Record<string, unknown>> = [];

            const uploadSingleArm = async (arm: NormalizedArm, baselineRunIdToAttach: string | null) => {
                if (baselineRunIdToAttach && !arm.isBaseline) {
                    arm.bundle.baseline_run_id = baselineRunIdToAttach;
                }

                const submitUrl = `${apiUrl}/api/results?targetState=${encodeURIComponent(targetState)}`;
                let res = await safeFetch(fetchFn, submitUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(arm.bundle),
                });

                let bodyData: Record<string, unknown> = {};
                try {
                    bodyData = (await res.json()) as Record<string, unknown>;
                } catch {
                    bodyData = {};
                }

                const wantsDirectPublish = targetState === 'public' || targetState === 'promoted';

                // Fallback if an older server returns 400 when given targetState=public|promoted
                if (res.status === 400 && wantsDirectPublish) {
                    const fallbackUrl = `${apiUrl}/api/results?targetState=submitted_pending_review`;
                    res = await safeFetch(fetchFn, fallbackUrl, {
                        method: 'POST',
                        headers,
                        body: JSON.stringify(arm.bundle),
                    });
                    try {
                        bodyData = (await res.json()) as Record<string, unknown>;
                    } catch {
                        bodyData = {};
                    }
                }

                if (!res.ok) {
                    failedArms.push({
                        armKey: arm.armKey,
                        runLabel: arm.runLabel,
                        status: res.status,
                        error: bodyData.error || `HTTP ${res.status}`,
                        details: bodyData.details,
                    });
                    return null;
                }

                const serverRunId = String(bodyData.runId || arm.bundle.runId || '');
                let finalState = String(bodyData.state || targetState);

                // If direct publish was requested but server returned a non-published state, chain POST /api/results/:runId/review
                if (wantsDirectPublish && finalState !== targetState && serverRunId) {
                    const reviewUrl = `${apiUrl}/api/results/${encodeURIComponent(serverRunId)}/review`;
                    const reviewRes = await safeFetch(fetchFn, reviewUrl, {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({
                            status: targetState,
                            feedback: 'Published via Prism CLI',
                        }),
                    });
                    if (reviewRes.ok) {
                        try {
                            const reviewData = (await reviewRes.json()) as Record<string, unknown>;
                            finalState = String(reviewData.state || targetState);
                        } catch {
                            finalState = targetState;
                        }
                    }
                }

                succeededRunIds.push(serverRunId);
                const runRecord = {
                    armKey: arm.armKey,
                    runLabel: arm.runLabel,
                    runId: serverRunId,
                    state: finalState,
                    isBaseline: arm.isBaseline,
                    baseline_run_id: arm.bundle.baseline_run_id || null,
                };
                uploadedRuns.push(runRecord);
                return serverRunId;
            };

            // Pass 1: Upload baseline arm first if designated
            const baselineArm = arms.find((a) => a.isBaseline) || null;
            const remainingArms = baselineArm ? arms.filter((a) => a !== baselineArm) : [...arms];
            let baselineRunId: string | null = null;

            if (baselineArm) {
                baselineRunId = await uploadSingleArm(baselineArm, null);
            }

            // Pass 2: Upload remaining arms with bounded concurrency
            const concurrency = Math.max(1, flags.concurrency || 4);
            for (let idx = 0; idx < remainingArms.length; idx += concurrency) {
                const chunk = remainingArms.slice(idx, idx + concurrency);
                await Promise.all(chunk.map((arm) => uploadSingleArm(arm, baselineRunId)));
            }

            const shareUrl = buildShareUrl(
                uiUrl,
                succeededRunIds,
                arms.length > 1 || experimentId ? effectiveExperimentId : null
            );

            if (failedArms.length > 0 && succeededRunIds.length === 0) {
                const hasAuthFailure = failedArms.some((a) => a.status === 401);
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'submit',
                    error: 'API_UPLOAD_ERROR',
                    message: `All ${failedArms.length} arm(s) failed to upload: ${failedArms[0].error}${hasAuthFailure ? ". Run 'prism login' to authenticate." : ''}`,
                    failedArms,
                    piiReport,
                });
            }

            if (failedArms.length > 0) {
                return emitResult(3, {
                    ok: false,
                    exitCode: 3,
                    command: 'submit',
                    error: 'PARTIAL_BATCH_FAILURE',
                    message: `${succeededRunIds.length} arm(s) uploaded, but ${failedArms.length} arm(s) failed.`,
                    experimentId: effectiveExperimentId,
                    baselineRunId,
                    succeededRunIds,
                    uploadedRunIds: succeededRunIds,
                    runs: uploadedRuns,
                    failedArms,
                    shareUrl,
                    piiReport,
                });
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'submit',
                experimentId: effectiveExperimentId,
                experimentLabel: effectiveExperimentLabel,
                baselineRunId,
                targetState,
                uploadedRunIds: succeededRunIds,
                succeededRunIds,
                runs: uploadedRuns,
                shareUrl,
                piiReport,
                message: `Successfully submitted ${succeededRunIds.length} arm(s) to Prism Results Store.`,
            });
        }

        // -------------------------------------------------------------------
        // 5. prism list
        // -------------------------------------------------------------------
        if (command === 'list') {
            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const params = new URLSearchParams();
            if (flags.experimentId) params.set('experimentId', flags.experimentId);
            if (flags.status) params.set('status', flags.status);
            if (flags.own) params.set('own', 'true');
            if (flags.limit !== undefined) params.set('limit', String(flags.limit));

            const qs = params.toString();
            const url = `${apiUrl}/api/results${qs ? `?${qs}` : ''}`;
            const res = await safeFetch(fetchFn, url, {
                method: 'GET',
                headers: auth.headers,
            });

            if (!res.ok) {
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'list',
                    error: 'API_LIST_ERROR',
                    message: `Failed to list results (HTTP ${res.status}).${res.status === 401 ? " Run 'prism login' to authenticate." : ''}`,
                });
            }

            const data = (await res.json()) as Record<string, unknown> | Array<Record<string, unknown>>;
            let items: Array<Record<string, unknown>> = Array.isArray(data)
                ? data
                : (Array.isArray(data.results) ? data.results : (Array.isArray(data.items) ? data.items : []));

            if (flags.experimentId) {
                items = items.filter((it) => !it.experiment_id || it.experiment_id === flags.experimentId);
            }
            if (flags.model) {
                const needle = flags.model.toLowerCase();
                items = items.filter((it) =>
                    String(it.model_name || it.model || '').toLowerCase().includes(needle)
                );
            }
            if (flags.hardware) {
                const needle = flags.hardware.toLowerCase();
                items = items.filter((it) => {
                    const hw = (it.hardware as Record<string, unknown> | undefined)?.hardware_name ||
                        it.hardware_name ||
                        it.hardware ||
                        '';
                    return String(hw).toLowerCase().includes(needle);
                });
            }
            if (flags.limit !== undefined && flags.limit > 0) {
                items = items.slice(0, flags.limit);
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'list',
                count: items.length,
                results: items,
            });
        }

        // -------------------------------------------------------------------
        // 6. prism get <runId>
        // -------------------------------------------------------------------
        if (command === 'get') {
            const runId = positionals[0];
            if (!runId) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'get',
                    error: 'MISSING_RUN_ID',
                    message: 'Usage: prism get <runId> [--export-dir <dir>] [--json]',
                });
            }

            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const res = await safeFetch(fetchFn, `${apiUrl}/api/results/${encodeURIComponent(runId)}`, {
                method: 'GET',
                headers: auth.headers,
            });

            if (!res.ok) {
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'get',
                    error: 'API_GET_ERROR',
                    message: `Failed to fetch run ${runId} (HTTP ${res.status}).`,
                });
            }

            const payload = (await res.json()) as Record<string, unknown>;
            const exportedFiles: string[] = [];

            if (flags.exportDir) {
                const outDir = path.resolve(flags.exportDir);
                fs.mkdirSync(outDir, { recursive: true });
                const bundleFile = path.join(outDir, `${runId}.v1.json`);
                fs.writeFileSync(bundleFile, JSON.stringify(payload, null, 2), 'utf8');
                exportedFiles.push(bundleFile);

                if (Array.isArray(payload.entries)) {
                    for (const entry of payload.entries as Array<Record<string, unknown>>) {
                        const fname = path.basename(String(entry.filename || `stage_${entry.prism_stage_index ?? 0}.yaml`));
                        const fpath = path.join(outDir, fname);
                        const rawContent = typeof entry.raw_report === 'string'
                            ? entry.raw_report
                            : yaml.dump(entry.raw_report || {});
                        fs.writeFileSync(fpath, rawContent, 'utf8');
                        exportedFiles.push(fpath);
                    }
                }
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'get',
                runId,
                result: payload,
                exportedFiles,
            });
        }

        // -------------------------------------------------------------------
        // 7. prism compare [runIds...]
        // -------------------------------------------------------------------
        if (command === 'compare') {
            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const headers: Record<string, string> = auth.headers;

            const targetRunIds = [...positionals];
            const preloadedPayloads = new Map<string, Record<string, unknown>>();

            if (flags.experimentId && targetRunIds.length === 0) {
                const listRes = await safeFetch(
                    fetchFn,
                    `${apiUrl}/api/results?experimentId=${encodeURIComponent(flags.experimentId)}`,
                    { method: 'GET', headers }
                );
                if (!listRes.ok) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'compare',
                        error: 'API_COMPARE_LIST_ERROR',
                        message: `Failed to list runs for experiment ${flags.experimentId} (HTTP ${listRes.status}).`,
                    });
                }
                const listData = (await listRes.json()) as Record<string, unknown> | Array<Record<string, unknown>>;
                const listItems: Array<Record<string, unknown>> = Array.isArray(listData)
                    ? listData
                    : (Array.isArray(listData.results) ? listData.results : (Array.isArray(listData.items) ? listData.items : []));

                for (const item of listItems) {
                    const id = String(item.runId || item.run_id || '');
                    if (id) {
                        targetRunIds.push(id);
                        if (Array.isArray(item.entries) && item.entries.length > 0) {
                            preloadedPayloads.set(id, item);
                        }
                    }
                }
            }

            if (targetRunIds.length === 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'compare',
                    error: 'MISSING_COMPARE_RUNS',
                    message: 'Provide one or more runIds or --experiment-id <id> to compare.',
                });
            }

            const runPayloads: Array<Record<string, unknown>> = [];
            for (const id of targetRunIds) {
                if (preloadedPayloads.has(id)) {
                    runPayloads.push(preloadedPayloads.get(id)!);
                    continue;
                }
                const res = await safeFetch(fetchFn, `${apiUrl}/api/results/${encodeURIComponent(id)}`, {
                    method: 'GET',
                    headers,
                });
                if (!res.ok) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'compare',
                        error: 'API_COMPARE_GET_ERROR',
                        message: `Failed to fetch run ${id} for comparison (HTTP ${res.status}).`,
                    });
                }
                const data = (await res.json()) as Record<string, unknown>;
                runPayloads.push(data);
            }

            const rawMetrics = runPayloads.map((p) =>
                extractRunComparisonMetrics(p, {
                    sloTtftMs: flags.sloTtftMs,
                    sloTpotMs: flags.sloTpotMs,
                })
            );

            // Identify baseline run
            let baselineMetric = rawMetrics.find(
                (m) => flags.baseline && (m.runId === flags.baseline || m.runLabel === flags.baseline)
            );
            if (!baselineMetric) {
                const linkedBaseId = runPayloads
                    .map((p) => p.baseline_run_id as string | undefined)
                    .find((id) => Boolean(id));
                if (linkedBaseId) {
                    baselineMetric = rawMetrics.find((m) => m.runId === linkedBaseId);
                }
            }
            if (!baselineMetric) {
                baselineMetric = rawMetrics[0];
            }

            const comparisonRows = rawMetrics.map((m) => {
                const isBaseline = m.runId === baselineMetric!.runId;
                const tputDelta = formatPctDelta(m.maxThroughput, baselineMetric!.maxThroughput);
                const ttftDelta = formatPctDelta(m.meanTtftMs, baselineMetric!.meanTtftMs);
                const tpotDelta = formatPctDelta(m.meanTpotMs, baselineMetric!.meanTpotMs);

                return {
                    ...m,
                    isBaseline,
                    deltas: {
                        throughputPct: isBaseline ? 0 : tputDelta.pct,
                        throughputFormatted: isBaseline ? 'baseline' : tputDelta.formatted,
                        ttftPct: isBaseline ? 0 : ttftDelta.pct,
                        ttftFormatted: isBaseline ? 'baseline' : ttftDelta.formatted,
                        tpotPct: isBaseline ? 0 : tpotDelta.pct,
                        tpotFormatted: isBaseline ? 'baseline' : tpotDelta.formatted,
                    },
                };
            });

            const shareUrl = buildShareUrl(uiUrl, targetRunIds, flags.experimentId || null);

            const mdLines = [
                '| Run / Arm | Model | Hardware | Peak Throughput (tok/s) | vs Baseline | Mean TTFT (ms) | Mean TPOT (ms) | SLO Status |',
                '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |',
            ];
            for (const row of comparisonRows) {
                const tputStr = row.maxThroughput ? row.maxThroughput.toFixed(1) : 'N/A';
                const ttftStr = row.meanTtftMs !== null
                    ? `${row.meanTtftMs.toFixed(1)} (${row.deltas.ttftFormatted})`
                    : 'N/A';
                const tpotStr = row.meanTpotMs !== null
                    ? `${row.meanTpotMs.toFixed(1)} (${row.deltas.tpotFormatted})`
                    : 'N/A';
                const sloStr = row.sloPass === null
                    ? '—'
                    : (row.sloPass ? `PASS (${row.passingStages}/${row.stageCount})` : `FAIL (0/${row.stageCount})`);
                const labelStr = row.isBaseline ? `${row.runLabel} (Baseline)` : row.runLabel;
                mdLines.push(
                    `| ${labelStr} | ${row.model_name} | ${row.hardware} | ${tputStr} | ${row.deltas.throughputFormatted} | ${ttftStr} | ${tpotStr} | ${sloStr} |`
                );
            }
            mdLines.push('', `**Compare in Prism**: ${shareUrl}`);
            const markdownTable = mdLines.join('\n');

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'compare',
                experimentId: flags.experimentId || null,
                baselineRunId: baselineMetric.runId,
                runs: comparisonRows,
                markdown: markdownTable,
                shareUrl,
            });
        }

        // -------------------------------------------------------------------
        // 8. prism promote [runId]
        // -------------------------------------------------------------------
        if (command === 'promote') {
            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                ...auth.headers,
            };

            const targetRunIds = [...positionals];
            if (flags.experimentId && targetRunIds.length === 0) {
                const listRes = await safeFetch(
                    fetchFn,
                    `${apiUrl}/api/results?experimentId=${encodeURIComponent(flags.experimentId)}`,
                    { method: 'GET', headers }
                );
                if (listRes.ok) {
                    const listData = (await listRes.json()) as Record<string, unknown> | Array<Record<string, unknown>>;
                    const items = Array.isArray(listData)
                        ? listData
                        : (Array.isArray(listData.results) ? listData.results : []);
                    for (const it of items) {
                        const id = String(it.runId || it.run_id || '');
                        if (id) targetRunIds.push(id);
                    }
                }
            }

            if (targetRunIds.length === 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'promote',
                    error: 'MISSING_RUN_ID',
                    message: 'Provide <runId> or --experiment-id <id> to promote.',
                });
            }

            const promoted: Array<Record<string, unknown>> = [];
            for (const id of targetRunIds) {
                const res = await safeFetch(fetchFn, `${apiUrl}/api/results/${encodeURIComponent(id)}/promote`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(flags.status ? { status: flags.status } : {}),
                });
                if (!res.ok) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'promote',
                        error: 'API_PROMOTE_ERROR',
                        message: `Failed to promote run ${id} (HTTP ${res.status}).${res.status === 401 ? " Run 'prism login' to authenticate." : ''}`,
                    });
                }
                const data = (await res.json()) as Record<string, unknown>;
                promoted.push({ runId: id, ...data });
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'promote',
                promoted,
                message: `Promoted ${promoted.length} run(s).`,
            });
        }

        // -------------------------------------------------------------------
        // 9. prism review [runId]
        // -------------------------------------------------------------------
        if (command === 'review') {
            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                ...auth.headers,
            };

            const targetRunIds = [...positionals];
            if (flags.experimentId && targetRunIds.length === 0) {
                const listRes = await safeFetch(
                    fetchFn,
                    `${apiUrl}/api/results?experimentId=${encodeURIComponent(flags.experimentId)}`,
                    { method: 'GET', headers }
                );
                if (listRes.ok) {
                    const listData = (await listRes.json()) as Record<string, unknown> | Array<Record<string, unknown>>;
                    const items = Array.isArray(listData)
                        ? listData
                        : (Array.isArray(listData.results) ? listData.results : []);
                    for (const it of items) {
                        const id = String(it.runId || it.run_id || '');
                        if (id) targetRunIds.push(id);
                    }
                }
            }

            if (targetRunIds.length === 0) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'review',
                    error: 'MISSING_RUN_ID',
                    message: 'Provide <runId> or --experiment-id <id> to review.',
                });
            }

            const reviewStatus = flags.status || 'public';
            const reviewed: Array<Record<string, unknown>> = [];
            for (const id of targetRunIds) {
                const res = await safeFetch(fetchFn, `${apiUrl}/api/results/${encodeURIComponent(id)}/review`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        status: reviewStatus,
                        ...(flags.feedback ? { feedback: flags.feedback } : {}),
                    }),
                });
                if (!res.ok) {
                    return emitResult(1, {
                        ok: false,
                        exitCode: 1,
                        command: 'review',
                        error: 'API_REVIEW_ERROR',
                        message: `Failed to review run ${id} (HTTP ${res.status}).${res.status === 401 ? " Run 'prism login' to authenticate." : ''}`,
                    });
                }
                const data = (await res.json()) as Record<string, unknown>;
                reviewed.push({ runId: id, ...data });
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'review',
                reviewed,
                message: `Reviewed ${reviewed.length} run(s) -> ${reviewStatus}.`,
            });
        }

        // -------------------------------------------------------------------
        // 10. prism fork <runId>
        // -------------------------------------------------------------------
        if (command === 'fork') {
            const runId = positionals[0];
            if (!runId) {
                return emitResult(2, {
                    ok: false,
                    exitCode: 2,
                    command: 'fork',
                    error: 'MISSING_RUN_ID',
                    message: 'Usage: prism fork <runId> [--label <str>] [--tags <t1,t2>] [--output <file>]',
                });
            }

            const auth = resolveRequestAuth();
            if (auth.insecureError) return auth.insecureError;
            const res = await safeFetch(fetchFn, `${apiUrl}/api/results/${encodeURIComponent(runId)}`, {
                method: 'GET',
                headers: auth.headers,
            });

            if (!res.ok) {
                return emitResult(1, {
                    ok: false,
                    exitCode: 1,
                    command: 'fork',
                    error: 'API_FORK_GET_ERROR',
                    message: `Failed to fetch source run ${runId} for forking (HTTP ${res.status}).`,
                });
            }

            const sourceRun = (await res.json()) as Record<string, unknown>;
            const parsedTags = flags.tags
                ? flags.tags.split(',').map((t) => t.trim()).filter(Boolean)
                : undefined;

            const forked = createForkedBundle(sourceRun, {
                label: flags.label,
                tags: parsedTags,
            });

            let outputPath: string | null = null;
            if (flags.output) {
                outputPath = path.resolve(flags.output);
                fs.mkdirSync(path.dirname(outputPath), { recursive: true });
                fs.writeFileSync(outputPath, JSON.stringify(forked.payload, null, 2), 'utf8');
            }

            return emitResult(0, {
                ok: true,
                exitCode: 0,
                command: 'fork',
                originalRunId: runId,
                newRunId: forked.newRunId,
                payload: forked.payload,
                bundle: forked.bundle,
                outputPath,
                message: `Forked run ${runId} -> ${forked.newRunId}.`,
            });
        }

        return emitResult(2, {
            ok: false,
            exitCode: 2,
            command,
            error: 'UNKNOWN_COMMAND',
            message: `Unknown command '${command}'. Supported commands: ${SUPPORTED_COMMANDS.join(', ')}.`,
        });
    } catch (err: unknown) {
        if (err instanceof UnsafeAuthFileError) {
            return emitResult(2, {
                ok: false,
                exitCode: 2,
                command,
                error: 'UNSAFE_AUTH_FILE',
                message: err.message,
            });
        }
        if (err instanceof TokenAudienceMismatchError) {
            return emitResult(2, {
                ok: false,
                exitCode: 2,
                command,
                error: 'TOKEN_AUDIENCE_MISMATCH',
                tokenAudience: err.tokenAudience,
                message: err.message,
            });
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        return emitResult(1, {
            ok: false,
            exitCode: 1,
            command,
            error: 'UNHANDLED_CLI_ERROR',
            message: errMsg,
        });
    }
}

const isMainEntry = (() => {
    try {
        if (!process.argv[1]) return false;
        const resolvedArgv1 = path.resolve(process.argv[1]);
        return (
            import.meta.url === pathToFileURL(resolvedArgv1).href ||
            resolvedArgv1.endsWith('prism.ts') ||
            resolvedArgv1.endsWith('prism.mjs') ||
            resolvedArgv1.endsWith('prism-results')
        );
    } catch {
        return false;
    }
})();

if (isMainEntry) {
    runPrismCli(process.argv.slice(2)).then(({ exitCode }) => {
        process.exit(exitCode);
    });
}
