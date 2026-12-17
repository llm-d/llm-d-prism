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

import crypto from 'node:crypto';
import type { Request } from 'express';
import type { PermissionLevel } from './iam.ts';

export const PRISM_CLI_TOKEN_PREFIX = 'prism_cli_v1.';
export const PRISM_CLI_TOKEN_ISSUER = 'prism-cli-auth';
export const DEFAULT_CLI_TOKEN_TTL_SECONDS = 28800;
export const DEFAULT_CLI_ADMIN_TOKEN_TTL_SECONDS = 7200;
export const MIN_CLI_TOKEN_TTL_SECONDS = 300;
export const MAX_CLI_TOKEN_TTL_SECONDS = 86400;
export const MAX_CLI_ADMIN_TOKEN_TTL_SECONDS = 28800;

const SIGNING_KEY_DERIVATION_DOMAIN = 'prism-cli-token-signing-v1';
const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const MIN_RECOMMENDED_SECRET_BYTES = 32;
const MAX_REVOKED_PRIVILEGED_TOKENS = 10_000;
const MAX_REVOKED_UNPRIVILEGED_TOKENS = 5_000;
const MAX_REVOKED_TOKENS_PER_SUBJECT = 50;
const VALID_HOST_RE =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i;

let warnedShortCliSecret = false;

export interface PrismCliTokenPayload {
    v: 1;
    iss: typeof PRISM_CLI_TOKEN_ISSUER;
    aud: string;
    sub: string;
    perm: PermissionLevel;
    avatar?: string;
    jti: string;
    iat: number;
    exp: number;
}

export interface MintPrismCliTokenOptions {
    username: string;
    permission: PermissionLevel;
    avatarUrl?: string;
    audience: string;
    ttlSeconds?: number;
    nowSeconds?: number;
    env?: Record<string, string | undefined>;
    signingKey?: Buffer;
}

export interface MintedPrismCliToken {
    token: string;
    payload: PrismCliTokenPayload;
    expiresIn: number;
    expiresAt: string;
}

export interface VerifyPrismCliTokenOptions {
    expectedAudience?: string;
    nowSeconds?: number;
    env?: Record<string, string | undefined>;
    signingKey?: Buffer;
    ignoreExpiration?: boolean;
    ignoreRevocation?: boolean;
    ignoreMinIat?: boolean;
}

export type RequestAuthKind = 'prism-cli' | 'github';

export interface ExtractedRequestAuthToken {
    kind: RequestAuthKind;
    token: string;
}

export interface GitHubValidatedIdentity {
    username: string;
    permission: PermissionLevel;
    avatarUrl?: string;
}

export type GitHubTokenValidator = (
    // eslint-disable-next-line no-unused-vars
    token: string,
    // eslint-disable-next-line no-unused-vars
    options?: { cached?: boolean }
) => Promise<GitHubValidatedIdentity>;

export interface ResolvedRequestIdentity extends GitHubValidatedIdentity {
    authType: RequestAuthKind;
    jti?: string;
    expiresAt?: string;
    audience?: string;
}

export interface ResolveRequestIdentityOptions {
    cached?: boolean;
    expectedAudience?: string;
    nowSeconds?: number;
    env?: Record<string, string | undefined>;
}

interface RevokedTokenEntry {
    expMs: number;
    sub: string;
}

// Partitioned in-memory per-token revocation denylists: jti -> { expMs, sub }.
// Privileged ('admin' | 'user') tokens are isolated from unprivileged ('none') tokens,
// and each subject is capped so one user cannot FIFO-evict other users' revoked tokens.
const revokedPrivilegedTokens = new Map<string, RevokedTokenEntry>();
const revokedUnprivilegedTokens = new Map<string, RevokedTokenEntry>();

function pruneRevocationMap(
    map: Map<string, RevokedTokenEntry>,
    maxEntries: number,
    nowMs: number
): void {
    for (const [jti, entry] of map.entries()) {
        if (entry.expMs <= nowMs) {
            map.delete(jti);
        }
    }
    while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
    }
}

function enforcePerSubjectCap(
    map: Map<string, RevokedTokenEntry>,
    sub: string,
    maxPerSubject: number = MAX_REVOKED_TOKENS_PER_SUBJECT
): void {
    const subjectKey = sub.toLowerCase();
    const subjectJtis: string[] = [];
    for (const [jti, entry] of map.entries()) {
        if (entry.sub.toLowerCase() === subjectKey) {
            subjectJtis.push(jti);
        }
    }
    while (subjectJtis.length > maxPerSubject) {
        const oldestForSubject = subjectJtis.shift();
        if (oldestForSubject !== undefined) {
            map.delete(oldestForSubject);
        }
    }
}

function pruneRevokedCliTokens(nowMs: number = Date.now()): void {
    pruneRevocationMap(revokedPrivilegedTokens, MAX_REVOKED_PRIVILEGED_TOKENS, nowMs);
    pruneRevocationMap(revokedUnprivilegedTokens, MAX_REVOKED_UNPRIVILEGED_TOKENS, nowMs);
}

function isJtiRevoked(jti: string): boolean {
    return revokedPrivilegedTokens.has(jti) || revokedUnprivilegedTokens.has(jti);
}

/** Test hook: clear in-memory CLI token revocation denylist. */
export function clearRevokedCliTokensForTesting(): void {
    revokedPrivilegedTokens.clear();
    revokedUnprivilegedTokens.clear();
}

/** Test hook: reset one-time short-secret warning flag. */
export function resetCliAuthWarningsForTesting(): void {
    warnedShortCliSecret = false;
}

/** Test hook: inspect active revoked token count after pruning expired entries. */
export function getRevokedCliTokenCountForTesting(nowMs: number = Date.now()): number {
    pruneRevokedCliTokens(nowMs);
    return revokedPrivilegedTokens.size + revokedUnprivilegedTokens.size;
}

/**
 * Strictly validates and constructs an origin string (`http://...` or `https://...`)
 * from a protocol and host. Rejects any shell metacharacters, whitespace, quotes,
 * slashes, invalid hostnames, or out-of-range ports. Returns `''` if invalid.
 */
export function sanitizeOrigin(proto: string, host: string): string {
    const cleanProto = String(proto || '').trim().toLowerCase();
    if (cleanProto !== 'http' && cleanProto !== 'https') {
        return '';
    }

    const cleanHost = String(host || '').trim();
    if (!cleanHost) {
        return '';
    }

    const match = VALID_HOST_RE.exec(cleanHost);
    if (!match) {
        return '';
    }

    if (match[1] !== undefined) {
        const port = Number(match[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return '';
        }
    }

    try {
        const parsed = new URL(`${cleanProto}://${cleanHost}`);
        if (parsed.protocol !== `${cleanProto}:` || !parsed.origin || parsed.origin === 'null') {
            return '';
        }
        return parsed.origin;
    } catch {
        return '';
    }
}

/**
 * Normalizes a URL or origin string into a canonical origin (e.g. "https://prism.llm-d.ai").
 */
export function normalizeOrigin(urlStr: string): string {
    const trimmed = String(urlStr || '').trim();
    if (!trimmed) return '';
    try {
        const parsed = new URL(trimmed);
        if (parsed.origin && parsed.origin !== 'null') {
            return parsed.origin;
        }
    } catch {
        // Fall back to trimming trailing slashes for non-URL strings.
    }
    return trimmed.replace(/\/+$/, '').toLowerCase();
}

/**
 * Resolves the public base URL of the Prism server from environment variables or
 * trusted Express request properties (`req.protocol` + `Host`), strictly validated
 * through `sanitizeOrigin`. Never trusts raw leftmost `X-Forwarded-Host`.
 */
export function getRequestBaseUrl(
    req: Request,
    env: Record<string, string | undefined> = process.env
): string {
    const envUrl = (env.PRISM_PUBLIC_URL || env.PUBLIC_URL || '').trim();
    if (envUrl) {
        try {
            const parsed = new URL(envUrl);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                const pathname = parsed.pathname.replace(/\/+$/, '');
                return `${parsed.origin}${pathname}`;
            }
        } catch {
            // Invalid configured URL -> fail closed
        }
        return '';
    }

    let proto = '';
    if (typeof req.protocol === 'string' && req.protocol.trim()) {
        proto = req.protocol.trim().toLowerCase();
    } else {
        const rawXfp = req.headers?.['x-forwarded-proto'];
        const xfpStr = Array.isArray(rawXfp) ? rawXfp[rawXfp.length - 1] : rawXfp;
        if (typeof xfpStr === 'string' && xfpStr.trim()) {
            const parts = xfpStr.split(',').map(p => p.trim().toLowerCase()).filter(Boolean);
            const lastProto = parts[parts.length - 1] || '';
            if (lastProto === 'http' || lastProto === 'https') {
                proto = lastProto;
            } else {
                return '';
            }
        } else {
            proto = 'https';
        }
    }

    const rawHost =
        (typeof req.get === 'function' ? req.get('host') : undefined) ??
        req.headers?.host;
    const host = Array.isArray(rawHost)
        ? (rawHost.length === 1 ? String(rawHost[0] || '') : '')
        : (typeof rawHost === 'string' ? rawHost : '');

    return sanitizeOrigin(proto, host);
}

/**
 * Resolves the HMAC-SHA256 signing key for Prism CLI tokens.
 * Prefers explicit PRISM_CLI_TOKEN_SECRET; falls back to domain-separated derivation
 * from GITHUB_CLIENT_SECRET; returns null (fail-closed) when neither is configured.
 */
export function getCliTokenSigningKey(
    env: Record<string, string | undefined> = process.env
): Buffer | null {
    const explicitSecret = (env.PRISM_CLI_TOKEN_SECRET || '').trim();
    if (explicitSecret) {
        const keyBuf = Buffer.from(explicitSecret, 'utf8');
        if (keyBuf.length < MIN_RECOMMENDED_SECRET_BYTES && !warnedShortCliSecret) {
            warnedShortCliSecret = true;
            console.warn(
                `[cliAuth] PRISM_CLI_TOKEN_SECRET is shorter than ${MIN_RECOMMENDED_SECRET_BYTES} bytes ` +
                `(${keyBuf.length} bytes). Use at least ${MIN_RECOMMENDED_SECRET_BYTES} random bytes (e.g. openssl rand -hex 32) in production.`
            );
        }
        return keyBuf;
    }

    const githubSecret = (env.GITHUB_CLIENT_SECRET || '').trim();
    if (githubSecret) {
        return crypto
            .createHmac('sha256', githubSecret)
            .update(SIGNING_KEY_DERIVATION_DOMAIN)
            .digest();
    }

    return null;
}

/**
 * Resolves the Prism CLI token lifetime in seconds.
 * - For `admin` tokens: reads `PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS` (default 7200s / 2h), clamped to [300, 28800].
 * - For non-admin tokens: reads `PRISM_CLI_TOKEN_TTL_SECONDS` (default 28800s / 8h), clamped to [300, 86400].
 */
export function getCliTokenTtlSeconds(
    env: Record<string, string | undefined> = process.env,
    permission?: PermissionLevel
): number {
    if (permission === 'admin') {
        const raw = (env.PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS || '').trim();
        if (!raw) {
            return DEFAULT_CLI_ADMIN_TOKEN_TTL_SECONDS;
        }
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) {
            return DEFAULT_CLI_ADMIN_TOKEN_TTL_SECONDS;
        }
        return Math.min(
            MAX_CLI_ADMIN_TOKEN_TTL_SECONDS,
            Math.max(MIN_CLI_TOKEN_TTL_SECONDS, Math.floor(parsed))
        );
    }

    const raw = (env.PRISM_CLI_TOKEN_TTL_SECONDS || '').trim();
    if (!raw) {
        return DEFAULT_CLI_TOKEN_TTL_SECONDS;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_CLI_TOKEN_TTL_SECONDS;
    }
    return Math.min(MAX_CLI_TOKEN_TTL_SECONDS, Math.max(MIN_CLI_TOKEN_TTL_SECONDS, Math.floor(parsed)));
}

/**
 * Determines whether GitHub OAuth Device Flow is advertised for CLI login.
 */
export function isCliDeviceFlowEnabled(
    env: Record<string, string | undefined> = process.env
): boolean {
    const raw = (env.PRISM_CLI_DEVICE_FLOW_ENABLED || '').trim().toLowerCase();
    if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') {
        return false;
    }
    return Boolean((env.GITHUB_CLIENT_ID || '').trim());
}

/**
 * Checks whether a token string carries the Prism CLI v1 token prefix.
 */
export function isPrismCliToken(token: string | undefined): token is string {
    return typeof token === 'string' && token.startsWith(PRISM_CLI_TOKEN_PREFIX);
}

/**
 * Mints a signed, short-lived, audience-bound Prism CLI Bearer token.
 */
export function mintPrismCliToken(options: MintPrismCliTokenOptions): MintedPrismCliToken {
    const env = options.env ?? process.env;
    const key = options.signingKey ?? getCliTokenSigningKey(env);
    if (!key) {
        throw new Error('CLI token signing key is not configured.');
    }

    const sub = (options.username || '').trim();
    if (!sub) {
        throw new Error('Username is required to mint a Prism CLI token.');
    }

    const aud = normalizeOrigin(options.audience);
    if (!aud) {
        throw new Error('Valid audience origin is required to mint a Prism CLI token.');
    }

    const maxTtl = options.permission === 'admin'
        ? MAX_CLI_ADMIN_TOKEN_TTL_SECONDS
        : MAX_CLI_TOKEN_TTL_SECONDS;
    const ttl = options.ttlSeconds !== undefined
        ? Math.min(maxTtl, Math.max(MIN_CLI_TOKEN_TTL_SECONDS, Math.floor(options.ttlSeconds)))
        : getCliTokenTtlSeconds(env, options.permission);
    const iat = options.nowSeconds !== undefined
        ? Math.floor(options.nowSeconds)
        : Math.floor(Date.now() / 1000);
    const exp = iat + ttl;
    const jti = crypto.randomUUID();

    const payload: PrismCliTokenPayload = {
        v: 1,
        iss: PRISM_CLI_TOKEN_ISSUER,
        aud,
        sub,
        perm: options.permission,
        ...(options.avatarUrl ? { avatar: options.avatarUrl } : {}),
        jti,
        iat,
        exp
    };

    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signingInput = `${PRISM_CLI_TOKEN_PREFIX}${encodedPayload}`;
    const signature = crypto.createHmac('sha256', key).update(signingInput).digest('base64url');

    return {
        token: `${signingInput}.${signature}`,
        payload,
        expiresIn: ttl,
        expiresAt: new Date(exp * 1000).toISOString()
    };
}

function isValidPermissionLevel(value: unknown): value is PermissionLevel {
    return value === 'none' || value === 'user' || value === 'admin';
}

/**
 * Verifies a Prism CLI token's format, HMAC-SHA256 signature, claims, expiry,
 * PRISM_CLI_TOKEN_MIN_IAT, audience, and revocation status.
 */
export function verifyPrismCliToken(
    token: string,
    options: VerifyPrismCliTokenOptions = {}
): PrismCliTokenPayload {
    if (typeof token !== 'string' || !token.startsWith(PRISM_CLI_TOKEN_PREFIX)) {
        throw new Error('Invalid Prism CLI token prefix.');
    }

    const segments = token.split('.');
    if (segments.length !== 3) {
        throw new Error('Malformed Prism CLI token format.');
    }

    const [prefixSegment, encodedPayload, encodedSignature] = segments;
    if (
        prefixSegment !== 'prism_cli_v1' ||
        !BASE64URL_SEGMENT_RE.test(encodedPayload) ||
        !BASE64URL_SEGMENT_RE.test(encodedSignature)
    ) {
        throw new Error('Malformed Prism CLI token encoding.');
    }

    const env = options.env ?? process.env;
    const key = options.signingKey ?? getCliTokenSigningKey(env);
    if (!key) {
        throw new Error('CLI token signing key is not configured.');
    }

    const signingInput = `${prefixSegment}.${encodedPayload}`;
    const expectedSig = crypto.createHmac('sha256', key).update(signingInput).digest();
    const providedSig = Buffer.from(encodedSignature, 'base64url');

    if (
        providedSig.length !== expectedSig.length ||
        providedSig.toString('base64url') !== encodedSignature ||
        !crypto.timingSafeEqual(providedSig, expectedSig)
    ) {
        throw new Error('Invalid Prism CLI token signature.');
    }

    let parsed: unknown;
    try {
        const jsonStr = Buffer.from(encodedPayload, 'base64url').toString('utf8');
        parsed = JSON.parse(jsonStr);
    } catch {
        throw new Error('Malformed Prism CLI token payload.');
    }

    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Malformed Prism CLI token payload.');
    }

    const payload = parsed as Partial<PrismCliTokenPayload>;
    if (payload.v !== 1) {
        throw new Error('Unsupported Prism CLI token version.');
    }
    if (payload.iss !== PRISM_CLI_TOKEN_ISSUER) {
        throw new Error('Invalid Prism CLI token issuer.');
    }
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
        throw new Error('Invalid Prism CLI token subject.');
    }
    if (!isValidPermissionLevel(payload.perm)) {
        throw new Error('Invalid Prism CLI token permission.');
    }
    if (typeof payload.aud !== 'string' || !payload.aud.trim()) {
        throw new Error('Invalid Prism CLI token audience.');
    }
    if (typeof payload.jti !== 'string' || !payload.jti.trim()) {
        throw new Error('Invalid Prism CLI token ID.');
    }
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
        throw new Error('Invalid Prism CLI token issued-at claim.');
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
        throw new Error('Invalid Prism CLI token expiry claim.');
    }

    const nowSeconds = options.nowSeconds !== undefined
        ? Math.floor(options.nowSeconds)
        : Math.floor(Date.now() / 1000);

    if (!options.ignoreExpiration && payload.exp <= nowSeconds) {
        throw new Error('Prism CLI token has expired.');
    }

    if (!options.ignoreMinIat) {
        const minIatRaw = (env.PRISM_CLI_TOKEN_MIN_IAT || '').trim();
        if (minIatRaw) {
            const minIat = Number(minIatRaw);
            if (!/^\d+$/.test(minIatRaw) || !Number.isSafeInteger(minIat)) {
                console.error(
                    `[cliAuth] Invalid PRISM_CLI_TOKEN_MIN_IAT configuration (${JSON.stringify(minIatRaw)}); failing closed.`
                );
                throw new Error('Invalid PRISM_CLI_TOKEN_MIN_IAT server configuration.');
            }
            if (payload.iat < minIat) {
                throw new Error('Prism CLI token was issued before the minimum allowed timestamp.');
            }
        }
    }

    if (options.expectedAudience !== undefined) {
        const expected = normalizeOrigin(options.expectedAudience);
        if (!expected || normalizeOrigin(payload.aud) !== expected) {
            throw new Error('Prism CLI token audience mismatch.');
        }
    }

    if (!options.ignoreRevocation) {
        pruneRevokedCliTokens(nowSeconds * 1000);
        if (isJtiRevoked(payload.jti)) {
            throw new Error('Prism CLI token has been revoked.');
        }
    }

    return payload as PrismCliTokenPayload;
}

/**
 * Revokes a signed Prism CLI token in-memory by recording its `jti` until expiry.
 * Verifies signature (and audience when `expectedAudience` is supplied) even if expired.
 */
export function revokePrismCliToken(
    token: string,
    options: {
        expectedAudience?: string;
        env?: Record<string, string | undefined>;
        signingKey?: Buffer;
        nowSeconds?: number;
    } = {}
): { revoked: true; jti: string } {
    const payload = verifyPrismCliToken(token, {
        expectedAudience: options.expectedAudience,
        env: options.env,
        signingKey: options.signingKey,
        nowSeconds: options.nowSeconds,
        ignoreExpiration: true,
        ignoreRevocation: true,
        ignoreMinIat: true
    });

    const nowMs = options.nowSeconds !== undefined ? Math.floor(options.nowSeconds) * 1000 : Date.now();
    pruneRevokedCliTokens(nowMs);

    const expMs = payload.exp * 1000;
    if (expMs > nowMs) {
        const isPrivileged = payload.perm === 'admin' || payload.perm === 'user';
        const targetMap = isPrivileged ? revokedPrivilegedTokens : revokedUnprivilegedTokens;
        const maxEntries = isPrivileged ? MAX_REVOKED_PRIVILEGED_TOKENS : MAX_REVOKED_UNPRIVILEGED_TOKENS;
        targetMap.delete(payload.jti);
        targetMap.set(payload.jti, { expMs, sub: payload.sub });
        enforcePerSubjectCap(targetMap, payload.sub);
        pruneRevocationMap(targetMap, maxEntries, nowMs);
    }

    return { revoked: true, jti: payload.jti };
}

/**
 * Extracts a Prism authentication credential from an incoming Express request.
 *
 * Precedence:
 * 1. `Authorization: Bearer prism_cli_v1.<...>` -> `{ kind: 'prism-cli', token }`
 *    (Non-Prism Bearer tokens such as Google ADC tokens on `/api/giq/*` are ignored.)
 * 2. `X-Prism-Github-Token: prism_cli_v1.<...>` -> `{ kind: 'prism-cli', token }`
 * 3. `X-Prism-Github-Token: <other>` -> `{ kind: 'github', token }`
 */
export function extractRequestAuthToken(req: Request): ExtractedRequestAuthToken | null {
    const headers = req.headers || {};

    const rawAuth = headers.authorization ?? (headers as Record<string, string | string[] | undefined>).Authorization;
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (typeof authHeader === 'string') {
        const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
        if (match && isPrismCliToken(match[1])) {
            return { kind: 'prism-cli', token: match[1] };
        }
    }

    const rawGithubHeader = headers['x-prism-github-token'];
    const githubHeader = (Array.isArray(rawGithubHeader) ? rawGithubHeader[0] : rawGithubHeader)?.trim();
    if (githubHeader) {
        if (isPrismCliToken(githubHeader)) {
            return { kind: 'prism-cli', token: githubHeader };
        }
        return { kind: 'github', token: githubHeader };
    }

    return null;
}

/**
 * Resolves the caller's identity from either a Prism CLI Bearer token (verified locally)
 * or a GitHub OAuth token (verified via the injected `validateGitHubTokenFn`).
 */
export async function resolveRequestIdentity(
    req: Request,
    validateGitHubTokenFn: GitHubTokenValidator,
    options: ResolveRequestIdentityOptions = {}
): Promise<ResolvedRequestIdentity | null> {
    const extracted = extractRequestAuthToken(req);
    if (!extracted) {
        return null;
    }

    if (extracted.kind === 'prism-cli') {
        const env = options.env ?? process.env;
        const baseUrl = getRequestBaseUrl(req, env);
        const expectedAudience = options.expectedAudience !== undefined
            ? normalizeOrigin(options.expectedAudience)
            : (baseUrl ? normalizeOrigin(baseUrl) : '');

        if (!expectedAudience) {
            throw new Error('Cannot determine expected Prism token audience.');
        }

        const payload = verifyPrismCliToken(extracted.token, {
            expectedAudience,
            nowSeconds: options.nowSeconds,
            env
        });

        return {
            username: payload.sub,
            permission: payload.perm,
            avatarUrl: payload.avatar,
            authType: 'prism-cli',
            jti: payload.jti,
            expiresAt: new Date(payload.exp * 1000).toISOString(),
            audience: payload.aud
        };
    }

    const res = options.cached
        ? await validateGitHubTokenFn(extracted.token, { cached: true })
        : await validateGitHubTokenFn(extracted.token);

    return {
        ...res,
        authType: 'github'
    };
}
