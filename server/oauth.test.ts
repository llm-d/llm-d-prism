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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Request, RequestHandler, Response } from 'express';

vi.mock('./iam', () => {
    const validateGitHubUser = vi.fn();
    return {
        validateGitHubUser,
        // Delegates to the mock above, so tests can keep stubbing validateGitHubUser.
        resolveAllowlistRole: vi.fn(async (username: string) => ({ role: await validateGitHubUser(username), complete: true })),
        isPlaygroundMode: vi.fn(() => false)
    };
});

import {
    validateGitHubToken,
    validateGitHubTokenForExchange,
    OverscopedGitHubTokenError,
    ForeignGitHubTokenError,
    buildGitHubAuthUrl,
    GITHUB_OAUTH_SCOPE,
    clearGitHubTokenCacheForTesting,
    oauthRouter,
    githubAdminOrg
} from './oauth';
import { clearRevokedCliTokensForTesting, mintPrismCliToken, PRISM_CLI_TOKEN_PREFIX } from './cliAuth.ts';
import { validateGitHubUser, resolveAllowlistRole, isPlaygroundMode } from './iam';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PRISM_IAM_PATH = path.resolve(__dirname, '../tools/prism-iam');

describe('buildGitHubAuthUrl', () => {
    it('requests both read:user and read:org scopes for llm-d organization membership checks', () => {
        expect(GITHUB_OAUTH_SCOPE).toBe('read:user read:org');
        const url = new URL(buildGitHubAuthUrl('client-123', 'https://prism.llm-d.ai/api/auth/github/callback', 'state-xyz'));
        expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
        expect(url.searchParams.get('client_id')).toBe('client-123');
        expect(url.searchParams.get('redirect_uri')).toBe('https://prism.llm-d.ai/api/auth/github/callback');
        expect(url.searchParams.get('state')).toBe('state-xyz');
        expect(url.searchParams.get('scope')).toBe('read:user read:org');
    });
});

describe('validateGitHubToken', () => {
    const originalFetch = globalThis.fetch;
    const originalPrismBrand = process.env.PRISM_BRAND;

    beforeEach(() => {
        clearGitHubTokenCacheForTesting();
        vi.clearAllMocks();
        vi.mocked(isPlaygroundMode).mockReturnValue(false);
        process.env.PRISM_BRAND = 'llm-d';
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        if (originalPrismBrand === undefined) delete process.env.PRISM_BRAND;
        else process.env.PRISM_BRAND = originalPrismBrand;
    });

    it('does not bypass GitHub verification for mock_token_prism outside playground mode', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce({
            ok: false,
            status: 401,
            statusText: 'Unauthorized'
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        await expect(validateGitHubToken('mock_token_prism')).rejects.toThrow(/Invalid GitHub token/i);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://api.github.com/user',
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: 'Bearer mock_token_prism'
                })
            })
        );
    });

    it('returns anonymous admin only when playground mode is explicitly enabled', async () => {
        vi.mocked(isPlaygroundMode).mockReturnValue(true);
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const result = await validateGitHubToken('any-token');
        expect(result).toEqual({ username: 'anonymous', permission: 'admin' });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('combines active llm-d org membership and GCS allowlist role to select highest permission', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ login: 'contributor-user', avatar_url: 'https://example.com/a.png' })
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ state: 'active', role: 'member' })
            });
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        vi.mocked(validateGitHubUser).mockResolvedValueOnce('admin');

        const result = await validateGitHubToken('gho_valid_token');
        expect(result).toEqual({
            username: 'contributor-user',
            permission: 'admin',
            avatarUrl: 'https://example.com/a.png'
        });
    });

    it('grants user permission to active llm-d org members even when absent from GCS allowlist', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ login: 'org-member', avatar_url: 'https://example.com/m.png' })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ state: 'active', role: 'member' })
            });
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        vi.mocked(validateGitHubUser).mockResolvedValueOnce('none');

        const result = await validateGitHubToken('gho_read_org_token');
        expect(result).toEqual({
            username: 'org-member',
            permission: 'user',
            avatarUrl: 'https://example.com/m.png'
        });
    });

    it('does not grant permission to pending (unaccepted) llm-d org invitations', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ login: 'invited-user' })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ state: 'pending', role: 'member' })
            });
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        vi.mocked(validateGitHubUser).mockResolvedValueOnce('none');

        const result = await validateGitHubToken('gho_read_org_token');
        expect(result.permission).toBe('none');
    });

    it('falls back to public_members check when private org membership check returns 403', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ login: 'public-org-member', avatar_url: 'https://example.com/p.png' })
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 403,
                statusText: 'Forbidden'
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 204
            });
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        vi.mocked(validateGitHubUser).mockResolvedValueOnce('none');

        const result = await validateGitHubToken('gho_legacy_read_user_only');
        expect(result).toEqual({
            username: 'public-org-member',
            permission: 'user',
            avatarUrl: 'https://example.com/p.png'
        });
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('returned 403'));
        warnSpy.mockRestore();
    });
});

describe('tools/prism-iam GCS error handling', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-iam-test-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function writeFakeGcloud(scriptBody: string) {
        const gcloudPath = path.join(tempDir, 'gcloud');
        fs.writeFileSync(gcloudPath, `#!/bin/bash\n${scriptBody}\n`, { mode: 0o755 });
    }

    it('fails non-zero on auth or Context-Aware Access errors instead of reporting empty allowlists or overwriting', () => {
        const cpMarker = path.join(tempDir, 'cp-called');
        writeFakeGcloud(`
if [ "$1" = "storage" ] && [ "$2" = "cat" ]; then
    echo "ERROR: (gcloud.storage.cat) Access was blocked by Context Aware Access." >&2
    exit 1
fi
if [ "$1" = "storage" ] && [ "$2" = "cp" ]; then
    touch "${cpMarker}"
    exit 0
fi
exit 1
`);

        const env = { ...process.env, PATH: `${tempDir}:/usr/bin:/bin` };

        expect(() => {
            execFileSync(PRISM_IAM_PATH, ['summarize', 'production'], { env, encoding: 'utf8', stdio: 'pipe' });
        }).toThrow(/Context Aware Access/);

        expect(() => {
            execFileSync(PRISM_IAM_PATH, ['user-allowlist', 'production', 'add', 'new-user'], { env, encoding: 'utf8', stdio: 'pipe' });
        }).toThrow(/Context Aware Access/);

        expect(fs.existsSync(cpMarker)).toBe(false);
    });

    it('treats missing GCS allowlist objects (404 / matched no objects) as empty', () => {
        const uploadedFile = path.join(tempDir, 'uploaded.txt');
        writeFakeGcloud(`
if [ "$1" = "storage" ] && [ "$2" = "cat" ]; then
    echo "ERROR: (gcloud.storage.cat) The following URLs matched no objects:" >&2
    exit 1
fi
if [ "$1" = "storage" ] && [ "$2" = "cp" ]; then
    cp "$3" "${uploadedFile}"
    exit 0
fi
exit 1
`);

        const env = { ...process.env, PATH: `${tempDir}:/usr/bin:/bin` };

        const summary = execFileSync(PRISM_IAM_PATH, ['summarize', 'staging'], { env, encoding: 'utf8' });
        expect(summary).toContain('user-allowlist staging:\n  []');

        execFileSync(PRISM_IAM_PATH, ['user-allowlist', 'staging', 'add', 'first-contributor'], { env, encoding: 'utf8' });
        expect(fs.readFileSync(uploadedFile, 'utf8').trim()).toBe('first-contributor');
    });
});

describe('validateGitHubToken caching (read routes)', () => {
    const originalFetch = globalThis.fetch;
    const originalPrismBrand = process.env.PRISM_BRAND;
    const githubOk = () => vi.fn(async (url: string) => ({
        ok: true,
        status: url.includes('/memberships/') ? 404 : 200,
        json: async () => (url.endsWith('/user') ? { login: 'alice' } : {})
    }));

    beforeEach(() => {
        clearGitHubTokenCacheForTesting();
        vi.clearAllMocks();
        vi.mocked(isPlaygroundMode).mockReturnValue(false);
        vi.mocked(validateGitHubUser).mockResolvedValue('user');
        process.env.PRISM_BRAND = 'llm-d';
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        vi.useRealTimers();
        if (originalPrismBrand === undefined) delete process.env.PRISM_BRAND;
        else process.env.PRISM_BRAND = originalPrismBrand;
    });

    it('validates afresh unless the caller opts in (routes that change data never do)', async () => {
        const fetchMock = githubOk();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        await validateGitHubToken('tok-1', { cached: true });
        await validateGitHubToken('tok-1');
        await validateGitHubToken('tok-1');
        expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user'))).toHaveLength(3);
    });

    it('reuses a validation for the same token, including concurrent ones', async () => {
        const fetchMock = githubOk();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        const [a, b] = await Promise.all([validateGitHubToken('tok-1', { cached: true }), validateGitHubToken('tok-1', { cached: true })]);
        await validateGitHubToken('tok-1', { cached: true });
        expect(a).toEqual(b);
        const userCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user'));
        expect(userCalls).toHaveLength(1);
        expect(validateGitHubUser).toHaveBeenCalledTimes(1);
        await validateGitHubToken('tok-2', { cached: true });
        expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user'))).toHaveLength(2);
    });

    it('validates again after a minute, so revocations and permission changes take effect', async () => {
        vi.useFakeTimers({ now: 0 });
        const fetchMock = githubOk();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        await validateGitHubToken('tok-1', { cached: true });
        vi.setSystemTime(59_000);
        await validateGitHubToken('tok-1', { cached: true });
        vi.setSystemTime(61_000);
        await validateGitHubToken('tok-1', { cached: true });
        expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user'))).toHaveLength(2);
    });

    it('forgets the cached validation of the token sent with a logout, and only that one', async () => {
        const fetchMock = githubOk();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        const userCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user')).length;
        await validateGitHubToken('tok-1', { cached: true });
        await validateGitHubToken('tok-2', { cached: true });
        expect(userCalls()).toBe(2);

        type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } };
        const layer = (oauthRouter.stack as unknown as Layer[]).find(l => l.route?.path === '/api/auth/github/logout' && l.route.methods.post);
        const logout = (headers: Record<string, string>) => {
            const json = vi.fn();
            layer!.route!.stack[0].handle({ headers } as unknown as Request, { json } as unknown as Response, () => {});
            expect(json).toHaveBeenCalledWith({ success: true });
        };
        logout({ 'x-prism-github-token': 'tok-1' });
        logout({}); // no token: still succeeds, forgets nothing

        await validateGitHubToken('tok-1', { cached: true });
        expect(userCalls()).toBe(3); // validated afresh
        await validateGitHubToken('tok-2', { cached: true });
        expect(userCalls()).toBe(3); // still cached
    });

    it('does not keep a result computed while the org lookup failed', async () => {
        let orgDown = true;
        const fetchMock = vi.fn(async (url: string) => {
            if (url.endsWith('/user')) return { ok: true, status: 200, json: async () => ({ login: 'alice' }) };
            if (url.includes('/memberships/')) {
                if (orgDown) throw new Error('ECONNRESET');
                return { ok: true, status: 200, json: async () => ({ state: 'active', role: 'admin' }) };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        vi.mocked(validateGitHubUser).mockResolvedValue('none');
        expect((await validateGitHubToken('tok-1', { cached: true })).permission).toBe('none'); // fails closed...
        orgDown = false;
        expect((await validateGitHubToken('tok-1', { cached: true })).permission).toBe('admin'); // ...but is not cached
        expect((await validateGitHubToken('tok-1', { cached: true })).permission).toBe('admin');
        expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user'))).toHaveLength(2);
    });

    it('caches a plain 403 org answer, but not a rate-limited one', async () => {
        const run = async (headers: Record<string, string>) => {
            clearGitHubTokenCacheForTesting();
            const fetchMock = vi.fn(async (url: string) => {
                if (url.endsWith('/user')) return { ok: true, status: 200, json: async () => ({ login: 'alice' }) };
                if (url.includes('/memberships/')) return { ok: false, status: 403, headers: new Headers(headers), json: async () => ({}) };
                return { ok: false, status: 404, json: async () => ({}) };
            });
            globalThis.fetch = fetchMock as unknown as typeof fetch;
            await validateGitHubToken('tok-1', { cached: true });
            await validateGitHubToken('tok-1', { cached: true });
            return fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user')).length;
        };
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await run({})).toBe(1); // org restricts OAuth apps: stable, cached
        expect(await run({ 'x-ratelimit-remaining': '0' })).toBe(2);
        expect(await run({ 'retry-after': '30' })).toBe(2);
    });

    it('does not keep a result computed while the allowlists could not be read', async () => {
        const fetchMock = githubOk();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        vi.mocked(resolveAllowlistRole)
            .mockResolvedValueOnce({ role: 'none', complete: false })
            .mockResolvedValueOnce({ role: 'admin', complete: true });
        expect((await validateGitHubToken('tok-1', { cached: true })).permission).toBe('none');
        expect((await validateGitHubToken('tok-1', { cached: true })).permission).toBe('admin');
        expect((await validateGitHubToken('tok-1', { cached: true })).permission).toBe('admin');
        expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/user'))).toHaveLength(2);
    });

    it('does not keep a failed validation', async () => {
        globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({}) })) as unknown as typeof fetch;
        await expect(validateGitHubToken('tok-1', { cached: true })).rejects.toThrow(/Invalid GitHub token/);
        const fetchMock = githubOk();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        await expect(validateGitHubToken('tok-1', { cached: true })).resolves.toMatchObject({ username: 'alice', permission: 'user' });
    });
});

describe('githubAdminOrg', () => {
    it('resolves admin org by PRISM_BRAND and PRISM_GITHUB_ADMIN_ORG', () => {
        expect(githubAdminOrg({ PRISM_BRAND: 'llm-d', PRISM_INSTANCE: 'public' })).toBe('llm-d');
        expect(githubAdminOrg({})).toBeNull();
        expect(githubAdminOrg({ PRISM_BRAND: 'prism', PRISM_INSTANCE: 'internal' })).toBeNull();
        expect(githubAdminOrg({ PRISM_BRAND: 'prism', PRISM_GITHUB_ADMIN_ORG: ' my-org ' })).toBe('my-org');
        expect(githubAdminOrg({ PRISM_BRAND: 'llm-d', PRISM_GITHUB_ADMIN_ORG: 'other-org' })).toBe('other-org');
        expect(githubAdminOrg({ PRISM_BRAND: 'llm-d', PRISM_GITHUB_ADMIN_ORG: '   ' })).toBe('llm-d');
    });
});

describe('CLI Device Flow auth routes (/api/auth/cli/*)', () => {
    const originalFetch = globalThis.fetch;
    const ENV_KEYS = [
        'GITHUB_CLIENT_ID',
        'GITHUB_CLIENT_SECRET',
        'PRISM_CLI_TOKEN_SECRET',
        'PRISM_CLI_TOKEN_TTL_SECONDS',
        'PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS',
        'PRISM_CLI_DEVICE_FLOW_ENABLED',
        'PRISM_CLI_TOKEN_MIN_IAT',
        'PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS',
        'PRISM_PUBLIC_URL',
        'PUBLIC_URL',
        'PRISM_BRAND'
    ];
    let savedEnv: Record<string, string | undefined>;

    type RouterLayer = {
        route?: {
            path: string;
            methods: Record<string, boolean>;
            stack: { handle: RequestHandler }[];
        };
    };

    async function invokeRoute(
        method: 'get' | 'post',
        routePath: string,
        {
            headers = {},
            body = {},
            query = {},
            protocol = 'https',
            host = 'prism.llm-d.ai'
        }: {
            headers?: Record<string, string>;
            body?: Record<string, unknown>;
            query?: Record<string, string>;
            protocol?: string;
            host?: string | undefined;
        } = {}
    ) {
        const layer = (oauthRouter.stack as unknown as RouterLayer[]).find(
            l => l.route?.path === routePath && l.route.methods[method]
        );
        if (!layer?.route) {
            throw new Error(`Route ${method.toUpperCase()} ${routePath} not found on oauthRouter`);
        }

        const normalizedHeaders: Record<string, string> = {};
        if (host !== undefined) {
            normalizedHeaders.host = host;
        }
        for (const [k, v] of Object.entries(headers)) {
            normalizedHeaders[k.toLowerCase()] = v;
        }

        const req = {
            method: method.toUpperCase(),
            path: routePath,
            protocol,
            headers: normalizedHeaders,
            body,
            query,
            get(name: string) {
                return normalizedHeaders[name.toLowerCase()];
            }
        } as unknown as Request;

        const resHeaders: Record<string, string> = {};
        let statusCode = 200;
        let jsonBody: unknown = null;
        let redirectUrl: string | null = null;

        const res = {
            setHeader(name: string, value: string) {
                resHeaders[name.toLowerCase()] = value;
                return this;
            },
            getHeader(name: string) {
                return resHeaders[name.toLowerCase()];
            },
            status(code: number) {
                statusCode = code;
                return this;
            },
            json(payload: unknown) {
                jsonBody = payload;
                return this;
            },
            send(payload: unknown) {
                jsonBody = payload;
                return this;
            },
            redirect(url: string) {
                statusCode = 302;
                redirectUrl = url;
                return this;
            }
        } as unknown as Response;

        await layer.route.stack[0].handle(req, res, () => {});
        return { statusCode, headers: resHeaders, body: jsonBody as Record<string, unknown>, redirectUrl };
    }

    beforeEach(() => {
        savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
        ENV_KEYS.forEach(k => delete process.env[k]);
        clearGitHubTokenCacheForTesting();
        clearRevokedCliTokensForTesting();
        vi.clearAllMocks();
        vi.mocked(isPlaygroundMode).mockReturnValue(false);
        vi.mocked(validateGitHubUser).mockResolvedValue('none');
        process.env.PRISM_BRAND = 'llm-d';
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        ENV_KEYS.forEach(k => {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        });
    });

    it('GET /api/auth/cli/config reports configured, unconfigured, disabled device flow, and playground mode', async () => {
        // 1. Unconfigured
        const uncfg = await invokeRoute('get', '/api/auth/cli/config');
        expect(uncfg.statusCode).toBe(200);
        expect(uncfg.headers['cache-control']).toBe('no-store');
        expect(uncfg.headers['pragma']).toBe('no-cache');
        expect(uncfg.body).toEqual({
            configured: false,
            deviceFlowEnabled: false,
            githubClientId: null,
            tokenTtlSeconds: 28800,
            adminTokenTtlSeconds: 7200,
            playgroundMode: false,
            endpoints: {
                exchange: '/api/auth/cli/exchange',
                me: '/api/auth/cli/me',
                revoke: '/api/auth/cli/revoke'
            }
        });

        // 2. Configured with GitHub App + secret
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';
        process.env.PRISM_CLI_TOKEN_TTL_SECONDS = '7200';
        process.env.PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS = '3600';
        const cfg = await invokeRoute('get', '/api/auth/cli/config');
        expect(cfg.body).toMatchObject({
            configured: true,
            deviceFlowEnabled: true,
            githubClientId: 'Iv23liTestApp',
            tokenTtlSeconds: 7200,
            adminTokenTtlSeconds: 3600,
            playgroundMode: false
        });

        // 3. Explicitly disabled device flow
        process.env.PRISM_CLI_DEVICE_FLOW_ENABLED = 'false';
        const disabled = await invokeRoute('get', '/api/auth/cli/config');
        expect(disabled.body.deviceFlowEnabled).toBe(false);

        // 4. Playground mode
        delete process.env.GITHUB_CLIENT_ID;
        delete process.env.GITHUB_CLIENT_SECRET;
        delete process.env.PRISM_CLI_DEVICE_FLOW_ENABLED;
        vi.mocked(isPlaygroundMode).mockReturnValue(true);
        const pg = await invokeRoute('get', '/api/auth/cli/config');
        expect(pg.body).toMatchObject({
            configured: true,
            playgroundMode: true
        });
    });

    it('POST /api/auth/cli/exchange verifies GitHub App ownership for ghu_ token and mints role-appropriate TTLs', async () => {
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';

        // 1. GitHub App token (verified via /applications/{client_id}/token -> 200)
        const appFetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ id: 123, scopes: [] })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ login: 'app-contributor', avatar_url: 'https://example.com/app.png' })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ state: 'active', role: 'admin' })
            });
        globalThis.fetch = appFetchMock as unknown as typeof fetch;

        const appRes = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_secret_device_token' }
        });
        expect(appRes.statusCode).toBe(200);
        expect(appRes.headers['cache-control']).toBe('no-store');
        expect(String(appRes.body.token).startsWith(PRISM_CLI_TOKEN_PREFIX)).toBe(true);
        expect(appRes.body.token_type).toBe('Bearer');
        expect(appRes.body.expires_in).toBe(7200); // shorter admin TTL
        expect(appRes.body.audience).toBe('https://prism.llm-d.ai');
        expect(appRes.body.user).toEqual({
            username: 'app-contributor',
            permission: 'admin',
            avatarUrl: 'https://example.com/app.png'
        });
        expect(JSON.stringify(appRes.body)).not.toContain('ghu_secret_device_token');
        expect(appFetchMock).toHaveBeenNthCalledWith(
            1,
            'https://api.github.com/applications/Iv23liTestApp/token',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    Authorization: `Basic ${Buffer.from('Iv23liTestApp:gh-app-secret').toString('base64')}`
                }),
                body: JSON.stringify({ access_token: 'ghu_secret_device_token' })
            })
        );

        // 2. Minimal-scope classic token (verified via GitHub App endpoint + X-OAuth-Scopes)
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';
        process.env.PRISM_CLI_TOKEN_SECRET = 'a'.repeat(32);
        globalThis.fetch = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ scopes: ['read:user', 'read:org'] })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers({ 'x-oauth-scopes': 'read:user, read:org' }),
                json: async () => ({ login: 'classic-user', avatar_url: 'https://example.com/c.png' })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ state: 'active', role: 'member' })
            }) as unknown as typeof fetch;

        const classicRes = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghp_minimal_scope_token' }
        });
        expect(classicRes.statusCode).toBe(200);
        expect(classicRes.body.expires_in).toBe(28800); // standard user TTL
        expect(classicRes.body.user).toEqual({
            username: 'classic-user',
            permission: 'user',
            avatarUrl: 'https://example.com/c.png'
        });
    });

    it('POST /api/auth/cli/exchange rejects prism_cli_v1.*, github_pat_*, foreign ghu_* tokens, and over-scoped app tokens', async () => {
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';

        // 1. Rejects Prism CLI token upfront with zero outbound fetches
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        const prismRes = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: `${PRISM_CLI_TOKEN_PREFIX}abc.def` }
        });
        expect(prismRes.statusCode).toBe(400);
        expect(prismRes.body.error).toBe('INVALID_GITHUB_TOKEN_TYPE');
        expect(fetchMock).not.toHaveBeenCalled();

        // 2. Rejects fine-grained PAT (github_pat_*) upfront with zero outbound fetches
        const patRes = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'github_pat_11ABCDEF_secret' }
        });
        expect(patRes.statusCode).toBe(400);
        expect(patRes.body.error).toBe('OVERSCOPED_GITHUB_TOKEN');
        expect(patRes.body.disallowedScopes).toEqual(['fine-grained-pat']);
        expect(fetchMock).not.toHaveBeenCalled();

        // 3. Rejects foreign GitHub App token (404 from /applications/{client_id}/token -> 400 FOREIGN_GITHUB_TOKEN)
        globalThis.fetch = vi.fn().mockResolvedValueOnce({
            ok: false,
            status: 404,
            statusText: 'Not Found'
        }) as unknown as typeof fetch;

        const foreignRes = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_foreign_app_token' }
        });
        expect(foreignRes.statusCode).toBe(400);
        expect(foreignRes.body.error).toBe('FOREIGN_GITHUB_TOKEN');
        expect(JSON.stringify(foreignRes.body)).not.toContain('ghu_foreign_app_token');

        // Direct helper check for 422 -> ForeignGitHubTokenError
        globalThis.fetch = vi.fn().mockResolvedValueOnce({
            ok: false,
            status: 422,
            statusText: 'Unprocessable Entity'
        }) as unknown as typeof fetch;
        await expect(validateGitHubTokenForExchange('ghu_foreign_422')).rejects.toBeInstanceOf(ForeignGitHubTokenError);

        // 4. Rejects over-scoped scopes returned by /applications/{client_id}/token
        globalThis.fetch = vi.fn().mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({ scopes: ['read:user', 'repo'] })
        }) as unknown as typeof fetch;
        const appOverscoped = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'gho_app_with_repo_scope' }
        });
        expect(appOverscoped.statusCode).toBe(400);
        expect(appOverscoped.body.error).toBe('OVERSCOPED_GITHUB_TOKEN');
        expect(appOverscoped.body.disallowedScopes).toEqual(['repo']);

        // 5. Fails closed if /applications/{client_id}/token returns unexpected 500
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        globalThis.fetch = vi.fn().mockResolvedValueOnce({
            ok: false,
            status: 500,
            statusText: 'Internal Server Error'
        }) as unknown as typeof fetch;
        const failedCheck = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_check_error' }
        });
        expect(failedCheck.statusCode).toBe(401);
        warnSpy.mockRestore();
    });

    it('POST /api/auth/cli/exchange rejects over-scoped classic tokens with 400 OVERSCOPED_GITHUB_TOKEN', async () => {
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';
        process.env.PRISM_CLI_TOKEN_SECRET = 'a'.repeat(32);

        globalThis.fetch = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ scopes: [] })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers({ 'x-oauth-scopes': 'repo, workflow, read:org' }),
                json: async () => ({ login: 'overscoped-user' })
            }) as unknown as typeof fetch;

        const res = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghp_too_broad_secret' }
        });

        expect(res.statusCode).toBe(400);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body.error).toBe('OVERSCOPED_GITHUB_TOKEN');
        expect(res.body.disallowedScopes).toEqual(['repo', 'workflow']);
        expect(String(res.body.message)).toContain('repo, workflow');
        expect(JSON.stringify(res.body)).not.toContain('ghp_too_broad_secret');

        // Direct helper check
        globalThis.fetch = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ scopes: [] })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers({ 'x-oauth-scopes': 'gist, read:user' }),
                json: async () => ({ login: 'overscoped-user' })
            }) as unknown as typeof fetch;
        await expect(validateGitHubTokenForExchange('ghp_gist_token')).rejects.toBeInstanceOf(OverscopedGitHubTokenError);
    });

    it('POST /api/auth/cli/exchange handles unconfigured (501), missing token (400), and invalid GitHub token (401)', async () => {
        // 501 when signing secret is unconfigured
        const uncfg = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_any' }
        });
        expect(uncfg.statusCode).toBe(501);

        // 400 when github_token is missing
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';
        process.env.PRISM_CLI_TOKEN_SECRET = 'a'.repeat(32);
        const missing = await invokeRoute('post', '/api/auth/cli/exchange', { body: {} });
        expect(missing.statusCode).toBe(400);

        // 401 when GitHub rejects token
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        globalThis.fetch = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ scopes: [] })
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 401,
                statusText: 'Unauthorized'
            }) as unknown as typeof fetch;

        const invalid = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_bad_token' }
        });
        expect(invalid.statusCode).toBe(401);
        expect(JSON.stringify(invalid.body)).not.toContain('ghu_bad_token');
    });

    it('GET /api/auth/cli/me and POST /api/auth/cli/revoke validate, inspect, and revoke Prism CLI tokens', async () => {
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';
        process.env.PRISM_CLI_TOKEN_SECRET = 'a'.repeat(32);

        // Unauthenticated /me returns 200 authenticated: false
        const anonMe = await invokeRoute('get', '/api/auth/cli/me');
        expect(anonMe.statusCode).toBe(200);
        expect(anonMe.headers['cache-control']).toBe('no-store');
        expect(anonMe.body).toMatchObject({
            authenticated: false,
            configured: true,
            username: null,
            permission: 'none'
        });

        // Exchange a GitHub App token for a Prism CLI token
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ scopes: [] })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ login: 'cli-dev', avatar_url: 'https://example.com/dev.png' })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ state: 'active', role: 'member' })
            });
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const exchanged = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_valid_app_token' }
        });
        expect(exchanged.statusCode).toBe(200);
        const cliToken = String(exchanged.body.token);

        // /api/auth/cli/me validates locally (no further GitHub API calls)
        fetchMock.mockClear();
        const meRes = await invokeRoute('get', '/api/auth/cli/me', {
            headers: { authorization: `Bearer ${cliToken}` }
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(meRes.statusCode).toBe(200);
        expect(meRes.body).toMatchObject({
            authenticated: true,
            configured: true,
            authType: 'prism-cli',
            username: 'cli-dev',
            permission: 'user',
            avatarUrl: 'https://example.com/dev.png',
            audience: 'https://prism.llm-d.ai'
        });
        expect(typeof meRes.body.jti).toBe('string');
        expect(typeof meRes.body.expires_at).toBe('string');

        // /api/auth/github/me also accepts Bearer prism_cli_v1... seamlessly and sets Cache-Control: no-store
        const legacyMeRes = await invokeRoute('get', '/api/auth/github/me', {
            headers: { authorization: `Bearer ${cliToken}` }
        });
        expect(legacyMeRes.statusCode).toBe(200);
        expect(legacyMeRes.headers['cache-control']).toBe('no-store');
        expect(legacyMeRes.headers['pragma']).toBe('no-cache');
        expect(legacyMeRes.body).toEqual({
            authenticated: true,
            configured: true,
            username: 'cli-dev',
            permission: 'user',
            avatarUrl: 'https://example.com/dev.png'
        });

        // Revoking a token minted for another audience is rejected with 400
        const otherAudienceToken = mintPrismCliToken({
            username: 'cli-dev',
            permission: 'user',
            audience: 'https://staging.prism.llm-d.ai',
            env: { PRISM_CLI_TOKEN_SECRET: 'a'.repeat(32) }
        });
        const crossAudRevoke = await invokeRoute('post', '/api/auth/cli/revoke', {
            headers: { authorization: `Bearer ${otherAudienceToken.token}` }
        });
        expect(crossAudRevoke.statusCode).toBe(400);
        expect(String(crossAudRevoke.body.error)).toMatch(/audience mismatch/i);

        // Revoke the CLI token
        const revokeRes = await invokeRoute('post', '/api/auth/cli/revoke', {
            headers: { authorization: `Bearer ${cliToken}` }
        });
        expect(revokeRes.statusCode).toBe(200);
        expect(revokeRes.body).toEqual({
            revoked: true,
            jti: meRes.body.jti
        });

        // Subsequent /api/auth/cli/me rejects the revoked token with 401
        const revokedMe = await invokeRoute('get', '/api/auth/cli/me', {
            headers: { authorization: `Bearer ${cliToken}` }
        });
        expect(revokedMe.statusCode).toBe(401);
        expect(revokedMe.body.authenticated).toBe(false);
        expect(String(revokedMe.body.error)).toMatch(/revoked/i);

        // Playground mode /api/auth/cli/me returns anonymous admin
        vi.mocked(isPlaygroundMode).mockReturnValue(true);
        const pgMe = await invokeRoute('get', '/api/auth/cli/me');
        expect(pgMe.statusCode).toBe(200);
        expect(pgMe.body).toMatchObject({
            authenticated: true,
            authType: 'playground',
            username: 'anonymous',
            permission: 'admin',
            playgroundMode: true
        });
    });

    it('hardens /api/auth/github/login, /callback, and /refresh against spoofed hosts and response caching', async () => {
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';

        // 1. /login ignores spoofed X-Forwarded-Host and uses Host
        const loginOk = await invokeRoute('get', '/api/auth/github/login', {
            host: 'prism.llm-d.ai',
            headers: { 'x-forwarded-host': 'evil.attacker.com' },
            query: { state: 's1' }
        });
        expect(loginOk.statusCode).toBe(302);
        expect(loginOk.redirectUrl).toContain(encodeURIComponent('https://prism.llm-d.ai/api/auth/github/callback'));
        expect(loginOk.redirectUrl).not.toContain('evil.attacker.com');

        // 2. /login and /callback return 400 on invalid Host header
        const loginBad = await invokeRoute('get', '/api/auth/github/login', {
            host: 'evil.com$(id)'
        });
        expect(loginBad.statusCode).toBe(400);

        const callbackBad = await invokeRoute('get', '/api/auth/github/callback', {
            host: 'evil.com$(id)',
            query: { code: 'abc' }
        });
        expect(callbackBad.statusCode).toBe(400);

        // 3. /refresh, /login, and /callback set Cache-Control: no-store and Pragma: no-cache
        expect(loginOk.headers['cache-control']).toBe('no-store');
        expect(loginOk.headers['pragma']).toBe('no-cache');

        globalThis.fetch = vi.fn().mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'ghu_refreshed', expires_in: 28800 })
        }) as unknown as typeof fetch;
        const refreshRes = await invokeRoute('post', '/api/auth/github/refresh', {
            body: { refresh_token: 'ghr_refresh_token' }
        });
        expect(refreshRes.statusCode).toBe(200);
        expect(refreshRes.headers['cache-control']).toBe('no-store');
        expect(refreshRes.headers['pragma']).toBe('no-cache');
    });

    it('fails closed on /api/auth/cli/exchange when GITHUB_CLIENT_SECRET is absent or Device Flow is disabled (NEW-01, NEW-05)', async () => {
        // 1. PRISM_CLI_TOKEN_SECRET alone without GITHUB_CLIENT_SECRET fails closed (501) and /config reports configured=false
        process.env.GITHUB_CLIENT_ID = 'Iv23liTestApp';
        delete process.env.GITHUB_CLIENT_SECRET;
        process.env.PRISM_CLI_TOKEN_SECRET = '0123456789abcdef0123456789abcdef';

        const cfgMissingSecret = await invokeRoute('get', '/api/auth/cli/config');
        expect(cfgMissingSecret.statusCode).toBe(200);
        expect(cfgMissingSecret.body.configured).toBe(false);
        expect(cfgMissingSecret.body.deviceFlowEnabled).toBe(false);

        const fetchSpy = vi.fn();
        globalThis.fetch = fetchSpy as unknown as typeof fetch;
        const exMissingSecret = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_foreign_app_token_bypass_attempt' }
        });
        expect(exMissingSecret.statusCode).toBe(501);
        expect(fetchSpy).not.toHaveBeenCalled();

        // 2. PRISM_CLI_DEVICE_FLOW_ENABLED=false blocks POST /api/auth/cli/exchange with 403 DEVICE_FLOW_DISABLED
        process.env.GITHUB_CLIENT_SECRET = 'gh-app-secret';
        process.env.PRISM_CLI_DEVICE_FLOW_ENABLED = 'false';

        const exDisabled = await invokeRoute('post', '/api/auth/cli/exchange', {
            body: { github_token: 'ghu_valid_token' }
        });
        expect(exDisabled.statusCode).toBe(403);
        expect(exDisabled.body.error).toBe('DEVICE_FLOW_DISABLED');
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
