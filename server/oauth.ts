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

import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { resolveAllowlistRole, PermissionLevel, isPlaygroundMode } from './iam';
import {
    extractRequestAuthToken,
    getCliTokenSigningKey,
    getCliTokenTtlSeconds,
    getRequestBaseUrl,
    isCliDeviceFlowEnabled,
    isPrismCliToken,
    mintPrismCliToken,
    normalizeOrigin,
    resolveRequestIdentity,
    revokePrismCliToken
} from './cliAuth.ts';

export const oauthRouter = Router();

// Dynamic environment variable getters for GitHub OAuth
const getGitHubClientId = (env: Record<string, string | undefined> = process.env): string =>
    (env.GITHUB_CLIENT_ID || '').trim();

const getGitHubClientSecret = (env: Record<string, string | undefined> = process.env): string =>
    (env.GITHUB_CLIENT_SECRET || '').trim();

const getBaseUrl = (req: Request): string => getRequestBaseUrl(req);

// Check if OAuth is configured
const isOAuthConfigured = (env: Record<string, string | undefined> = process.env): boolean => {
    return !!(getGitHubClientId(env) && getGitHubClientSecret(env));
};

function setNoStoreHeaders(res: Response): void {
    if (typeof res.setHeader === 'function') {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
    }
}

/**
 * The GitHub organization whose admins approve results (and whose members may
 * contribute) on this Prism, or null for none. llm-d Prism (PRISM_BRAND=llm-d)
 * trusts the llm-d org, as it always has. Every other Prism relies on its own
 * allowlists in the IAM bucket (see iam.ts), so an llm-d org admin isn't an
 * approver on, say, an internal Google Cloud Prism, unless that deployment
 * names an org with PRISM_GITHUB_ADMIN_ORG. Read on each call, so it follows
 * the environment it's given. PRISM_BRAND must be set to llm-d explicitly:
 * the app falls back to llm-d's logo when it's unset (src/config/site.js), but
 * that default never makes llm-d's org admins approvers.
 */
export function githubAdminOrg(env: Record<string, string | undefined> = process.env): string | null {
    const named = (env.PRISM_GITHUB_ADMIN_ORG || '').trim();
    if (named) return named;
    return env.PRISM_BRAND === 'llm-d' ? 'llm-d' : null;
}

// Middleware to enforce configuration check
oauthRouter.use((req: Request, res: Response, next) => {
    if (req.path.startsWith('/api/auth/github')) {
        if (req.path === '/api/auth/github/me' || req.path === '/api/auth/github/refresh') {
            setNoStoreHeaders(res);
        }
        if (isPlaygroundMode() && req.path === '/api/auth/github/me') {
            res.json({
                authenticated: true,
                configured: true,
                username: 'anonymous',
                permission: 'admin',
                avatarUrl: null,
                playgroundMode: true
            });
            return;
        }
        if (!isOAuthConfigured()) {
            if (req.path === '/api/auth/github/me') {
                res.json({
                    authenticated: false,
                    configured: false,
                    username: null,
                    permission: 'none'
                });
                return;
            }
            res.status(501).json({
                error: 'GitHub OAuth is not configured. The server does not yet support GitHub authentication.'
            });
            return;
        }
    }
    next();
});

export const GITHUB_OAUTH_SCOPE = 'read:user read:org';

/**
 * Builds the GitHub OAuth authorization redirect URL.
 * Requests `read:user read:org` so OAuth Apps can inspect private `llm-d`
 * organization memberships; GitHub Apps ignore `scope` and rely on their
 * configured Organization Members (Read-only) permission + org installation.
 */
export function buildGitHubAuthUrl(clientId: string, redirectUri: string, state: string): string {
    return `https://github.com/login/oauth/authorize` +
        `?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&state=${encodeURIComponent(state)}` +
        `&scope=${encodeURIComponent(GITHUB_OAUTH_SCOPE)}`;
}

/**
 * GET /api/auth/github/login
 * Initiates the GitHub OAuth flow.
 */
oauthRouter.get('/api/auth/github/login', (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const baseUrl = getBaseUrl(req);
    if (!baseUrl) {
        return res.status(400).send('Invalid Host header.');
    }
    const state = (req.query.state as string) || crypto.randomBytes(16).toString('hex');
    const redirectUri = `${baseUrl}/api/auth/github/callback`;
    const githubAuthUrl = buildGitHubAuthUrl(getGitHubClientId(), redirectUri, state);

    res.redirect(githubAuthUrl);
});

type GitHubIdentity = { username: string, permission: PermissionLevel, avatarUrl?: string };

export const ALLOWED_EXCHANGE_SCOPES = new Set(['read:user', 'read:org', 'user:email']);

export class OverscopedGitHubTokenError extends Error {
    readonly code = 'OVERSCOPED_GITHUB_TOKEN' as const;
    readonly disallowedScopes: string[];

    constructor(disallowedScopes: string[], message?: string) {
        super(
            message ?? (
                `Refusing to exchange an over-scoped GitHub token (scopes: ${disallowedScopes.join(', ')}). ` +
                `Use 'prism login' (GitHub App Device Flow) instead.`
            )
        );
        this.name = 'OverscopedGitHubTokenError';
        this.disallowedScopes = disallowedScopes;
    }
}

export class ForeignGitHubTokenError extends Error {
    readonly code = 'FOREIGN_GITHUB_TOKEN' as const;

    constructor() {
        super(
            "GitHub token was not issued to this Prism GitHub App. Run 'prism login' to authenticate via Device Flow."
        );
        this.name = 'ForeignGitHubTokenError';
    }
}

/**
 * Read routes (list, get, export, and GET/HEAD on /api/gcs) may reuse a validation briefly
 * ({ cached: true }), keyed by a hash of the token: a dashboard load sends the token with many
 * reads, and each validation otherwise costs several GitHub API calls against the user's
 * hourly limit. For those reads a revoked token or a permission change therefore takes effect
 * within this window. Logging out forgets the token's entry at once. Routes that change data
 * always validate afresh. Only definitive results are kept: not failures, and not a
 * permission computed while the org or allowlist lookup failed.
 */
const TOKEN_CACHE_TTL_MS = 60_000;
const TOKEN_CACHE_MAX_ENTRIES = 1000;
const tokenCache = new Map<string, { expiresAt: number; identity: Promise<GitHubIdentity> }>();

const tokenCacheKey = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/** Forget the cached validation of one token (on logout). */
export function forgetGitHubToken(token: string): void {
    tokenCache.delete(tokenCacheKey(token));
}

/** Test hook: forget cached validations. */
export function clearGitHubTokenCacheForTesting(): void {
    tokenCache.clear();
}

/**
 * Validates a GitHub access token.
 * Fetches the user profile and permissions directly from GitHub API (with `cached`, possibly
 * from a validation made in the last minute; see above).
 */
export async function validateGitHubToken(token: string, { cached = false }: { cached?: boolean } = {}): Promise<GitHubIdentity> {
    if (isPlaygroundMode()) {
        return { username: 'anonymous', permission: 'admin' };
    }
    if (!cached) return (await fetchGitHubIdentity(token)).identity;
    const key = tokenCacheKey(token);
    const hit = tokenCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.identity;

    // Concurrent requests with the same token share one validation.
    const lookup = fetchGitHubIdentity(token);
    const identity = lookup.then(r => r.identity);
    tokenCache.delete(key);
    tokenCache.set(key, { expiresAt: Date.now() + TOKEN_CACHE_TTL_MS, identity });
    const forget = () => { if (tokenCache.get(key)?.identity === identity) tokenCache.delete(key); };
    lookup.then(r => { if (!r.definitive) forget(); }, forget);
    if (tokenCache.size > TOKEN_CACHE_MAX_ENTRIES) tokenCache.delete(tokenCache.keys().next().value!);
    return identity;
}

/**
 * Validates a GitHub token for one-time exchange into a scoped Prism CLI token.
 * Rejects over-scoped classic OAuth/PAT tokens (any `X-OAuth-Scopes` outside
 * `ALLOWED_EXCHANGE_SCOPES`), while allowing GitHub App user tokens (`ghu_*`)
 * which return no `X-OAuth-Scopes` header.
 */
export async function validateGitHubTokenForExchange(
    token: string,
    env: Record<string, string | undefined> = process.env
): Promise<GitHubIdentity> {
    if (isPlaygroundMode()) {
        return { username: 'anonymous', permission: 'admin' };
    }
    return (await fetchGitHubIdentity(token, { rejectOverscoped: true, env })).identity;
}

/** `definitive` is false when a permission lookup failed and the result fell back to less. */
async function fetchGitHubIdentity(
    token: string,
    options: { rejectOverscoped?: boolean; env?: Record<string, string | undefined> } = {}
): Promise<{ identity: GitHubIdentity; definitive: boolean }> {
    const env = options.env ?? process.env;

    if (options.rejectOverscoped && env.PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS !== 'true') {
        // Fine-grained PATs omit X-OAuth-Scopes and cannot be scope-audited; reject immediately.
        if (token.startsWith('github_pat_')) {
            throw new OverscopedGitHubTokenError(
                ['fine-grained-pat'],
                "Refusing to exchange a fine-grained GitHub PAT (github_pat_*) because GitHub omits X-OAuth-Scopes and its permissions cannot be scope-audited. Run 'prism login' (GitHub App Device Flow) instead."
            );
        }

        // Verify token ownership against Prism's configured GitHub App (fail closed if missing credentials).
        const clientId = getGitHubClientId(env);
        const clientSecret = getGitHubClientSecret(env);
        if (!clientId || !clientSecret) {
            throw new Error('GitHub App credentials (GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET) are required to verify token ownership.');
        }
        const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
        const appCheckResponse = await fetch(
            `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Basic ${basicAuth}`,
                    'Accept': 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                    'User-Agent': 'llm-d-prism'
                },
                body: JSON.stringify({ access_token: token })
            }
        );

        if (appCheckResponse.status === 404 || appCheckResponse.status === 422) {
            throw new ForeignGitHubTokenError();
        }
        if (!appCheckResponse.ok) {
            throw new Error('Failed to verify GitHub App token ownership.');
        }

        const appCheckData = await appCheckResponse.json() as { scopes?: unknown };
        if (Array.isArray(appCheckData?.scopes)) {
            const appScopes = appCheckData.scopes
                .filter((s): s is string => typeof s === 'string')
                .map(s => s.trim().toLowerCase())
                .filter(Boolean);
            const disallowedAppScopes = appScopes.filter(s => !ALLOWED_EXCHANGE_SCOPES.has(s));
            if (disallowedAppScopes.length > 0) {
                throw new OverscopedGitHubTokenError(disallowedAppScopes);
            }
        }
    }

    // No test or mock tokens here: anything this accepts is accepted in production too.
    const userResponse = await fetch('https://api.github.com/user', {
        headers: {
            'Authorization': `Bearer ${token}`,
            'User-Agent': 'llm-d-prism'
        }
    });

    if (!userResponse.ok) {
        throw new Error(`Invalid GitHub token: ${userResponse.statusText}`);
    }

    if (options.rejectOverscoped && env.PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS !== 'true') {
        const rawScopes = userResponse.headers?.get?.('x-oauth-scopes') || '';
        const scopes = rawScopes
            .split(',')
            .map(scope => scope.trim().toLowerCase())
            .filter(Boolean);
        const disallowedScopes = scopes.filter(scope => !ALLOWED_EXCHANGE_SCOPES.has(scope));
        if (disallowedScopes.length > 0) {
            throw new OverscopedGitHubTokenError(disallowedScopes);
        }
    }

    const userData = await userResponse.json() as { login: string, avatar_url?: string };
    const username = userData.login;

    // Resolve organization membership role, only where this Prism trusts an
    // org (llm-d Prism trusts llm-d; see githubAdminOrg).
    let orgRole: PermissionLevel = 'none';
    let orgLookupComplete = true;
    const encodedUsername = encodeURIComponent(username);
    const adminOrg = githubAdminOrg(env);
    if (adminOrg) {
        const encodedOrg = encodeURIComponent(adminOrg);
        try {
            const orgResponse = await fetch(`https://api.github.com/orgs/${encodedOrg}/memberships/${encodedUsername}`, {
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'User-Agent': 'llm-d-prism'
                }
            });
            if (orgResponse.ok) {
                const orgData = await orgResponse.json() as { role?: string; state?: string };
                if (orgData.state === 'active') {
                    if (orgData.role === 'admin') {
                        orgRole = 'admin';
                    } else if (orgData.role === 'member') {
                        orgRole = 'user';
                    }
                }
            } else if (orgResponse.status === 403) {
                // A plain 403 (org restricts OAuth apps, missing scope) is a stable answer; a
                // rate-limit 403 is temporary, so a result computed during it is not cached.
                if (orgResponse.headers?.get?.('x-ratelimit-remaining') === '0' || orgResponse.headers?.get?.('retry-after')) {
                    orgLookupComplete = false;
                }
                console.warn(
                    `GitHub org membership check returned 403 for ${username}; ` +
                    `ensure token has 'read:org' scope or the GitHub App is installed on '${adminOrg}' with Members: Read-only. ` +
                    `Falling back to public_members check.`
                );
                const publicMemberResponse = await fetch(`https://api.github.com/orgs/${encodedOrg}/public_members/${encodedUsername}`, {
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'User-Agent': 'llm-d-prism'
                    }
                });
                if (publicMemberResponse.status === 204) {
                    orgRole = 'user';
                } else if (publicMemberResponse.status !== 404) {
                    orgLookupComplete = false;
                }
            } else if (orgResponse.status !== 404) {
                orgLookupComplete = false;
            }
        } catch (e) {
            orgLookupComplete = false;
            console.warn(`Error checking ${adminOrg} organization membership for user ${username}:`, e);
        }
    }

    // Resolve allowlist role
    const { role: allowlistRole, complete: allowlistComplete } = await resolveAllowlistRole(username);

    // Determine highest role
    let permission: PermissionLevel = 'none';
    if (orgRole === 'admin' || allowlistRole === 'admin') {
        permission = 'admin';
    } else if (orgRole === 'user' || allowlistRole === 'user') {
        permission = 'user';
    }

    return {
        identity: { username, permission, avatarUrl: userData.avatar_url },
        definitive: orgLookupComplete && allowlistComplete,
    };
}

/**
 * GET /api/auth/github/callback
 * Handles the redirect callback from GitHub OAuth.
 * Exchanges code for token, and redirects back to the frontend with the token.
 */
oauthRouter.get('/api/auth/github/callback', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const baseUrl = getBaseUrl(req);
    if (!baseUrl) {
        return res.status(400).send('Invalid Host header.');
    }

    const { code, state } = req.query;

    if (!code) {
        return res.status(400).send('Authorization code missing.');
    }

    try {
        // Exchange code for access token
        const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify({
                client_id: getGitHubClientId(),
                client_secret: getGitHubClientSecret(),
                code
            })
        });

        if (!tokenResponse.ok) {
            throw new Error(`Failed to exchange code: ${tokenResponse.statusText}`);
        }

        const tokenData = await tokenResponse.json() as {
            access_token?: string;
            expires_in?: number;
            refresh_token?: string;
            refresh_token_expires_in?: number;
            error?: string;
            error_description?: string;
        };
        if (tokenData.error) {
            throw new Error(`GitHub OAuth error: ${tokenData.error_description || tokenData.error}`);
        }

        const accessToken = tokenData.access_token;
        if (!accessToken) {
            throw new Error('Access token not found in response.');
        }

        // Construct the redirect hash fragment
        let hashParams = `access_token=${encodeURIComponent(accessToken)}`;
        if (tokenData.refresh_token) {
            hashParams += `&refresh_token=${encodeURIComponent(tokenData.refresh_token)}`;
        }
        if (tokenData.expires_in) {
            hashParams += `&expires_in=${tokenData.expires_in}`;
        }
        if (tokenData.refresh_token_expires_in) {
            hashParams += `&refresh_token_expires_in=${tokenData.refresh_token_expires_in}`;
        }
        hashParams += `&state=${encodeURIComponent(state as string || '')}`;

        // Redirect back to the frontend manage-benchmarks view with the token details
        res.redirect(`${baseUrl}/?view=manage-benchmarks#${hashParams}`);
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        console.error('OAuth Callback Error:', err);
        res.status(500).send(`Authentication failed: ${err.message}`);
    }
});

/**
 * POST /api/auth/github/refresh
 * Refreshes an expired GitHub access token using a refresh token.
 */
oauthRouter.post('/api/auth/github/refresh', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const { refresh_token } = req.body;
    if (!refresh_token) {
        res.status(400).json({ error: 'Refresh token is required.' });
        return;
    }

    try {
        const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify({
                client_id: getGitHubClientId(),
                client_secret: getGitHubClientSecret(),
                grant_type: 'refresh_token',
                refresh_token
            })
        });

        if (!tokenResponse.ok) {
            throw new Error(`Failed to refresh token: ${tokenResponse.statusText}`);
        }

        const tokenData = await tokenResponse.json() as {
            access_token?: string;
            expires_in?: number;
            refresh_token?: string;
            refresh_token_expires_in?: number;
            error?: string;
            error_description?: string;
        };

        if (tokenData.error) {
            throw new Error(`GitHub OAuth refresh error: ${tokenData.error_description || tokenData.error}`);
        }

        res.json({
            access_token: tokenData.access_token,
            expires_in: tokenData.expires_in,
            refresh_token: tokenData.refresh_token,
            refresh_token_expires_in: tokenData.refresh_token_expires_in
        });
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        console.error('OAuth Refresh Error:', err);
        res.status(500).json({ error: `Token refresh failed: ${err.message}` });
    }
});

/**
 * GET /api/auth/github/me
 * Returns current authenticated user metadata and permission levels.
 * Accepts X-Prism-Github-Token header or Authorization: Bearer prism_cli_v1... token.
 */
oauthRouter.get('/api/auth/github/me', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    if (isPlaygroundMode()) {
        return res.json({
            authenticated: true,
            configured: true,
            username: 'anonymous',
            permission: 'admin',
            avatarUrl: '/api/avatar/anonymous',
            playgroundMode: true
        });
    }

    const extracted = extractRequestAuthToken(req);
    if (!extracted) {
        return res.json({
            authenticated: false,
            configured: true,
            username: null,
            permission: 'none'
        });
    }

    try {
        const identity = await resolveRequestIdentity(req, validateGitHubToken);
        if (!identity) {
            return res.json({
                authenticated: false,
                configured: true,
                username: null,
                permission: 'none'
            });
        }

        res.json({
            authenticated: true,
            configured: true,
            username: identity.username,
            permission: identity.permission,
            avatarUrl: identity.avatarUrl
        });
    } catch (error) {
        console.error('Error resolving session details:', error);
        res.status(401).json({
            authenticated: false,
            configured: true,
            username: null,
            permission: 'none',
            error: 'Invalid or expired GitHub token'
        });
    }
});

/**
 * POST /api/auth/github/logout
 * Logs out the user. Forgets any cached GitHub token validation or revokes a Prism CLI token.
 */
oauthRouter.post('/api/auth/github/logout', (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const extracted = extractRequestAuthToken(req);
    if (extracted) {
        if (extracted.kind === 'prism-cli') {
            const expectedAudience = normalizeOrigin(getBaseUrl(req));
            if (!expectedAudience) {
                return res.status(400).json({ error: 'Unable to determine server origin for token revocation.' });
            }
            try {
                revokePrismCliToken(extracted.token, { expectedAudience });
            } catch {
                // Ignore invalid or mismatched-audience CLI tokens on logout
            }
        } else {
            forgetGitHubToken(extracted.token);
        }
    }
    res.json({ success: true });
});

const isCliExchangeConfigured = (): boolean => {
    if (!getCliTokenSigningKey()) return false;
    if (process.env.PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS === 'true') return true;
    return isOAuthConfigured();
};

/**
 * GET /api/auth/cli/config
 * Public discovery endpoint for CLI GitHub Device Flow configuration.
 */
oauthRouter.get('/api/auth/cli/config', (_req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const clientId = getGitHubClientId();
    const playgroundMode = isPlaygroundMode();
    const exchangeConfigured = isCliExchangeConfigured();
    const configured = playgroundMode || exchangeConfigured;

    res.status(200).json({
        configured,
        deviceFlowEnabled: isCliDeviceFlowEnabled() && (playgroundMode || exchangeConfigured),
        githubClientId: clientId || null,
        tokenTtlSeconds: getCliTokenTtlSeconds(),
        adminTokenTtlSeconds: getCliTokenTtlSeconds(process.env, 'admin'),
        playgroundMode,
        endpoints: {
            exchange: '/api/auth/cli/exchange',
            me: '/api/auth/cli/me',
            revoke: '/api/auth/cli/revoke'
        }
    });
});

/**
 * POST /api/auth/cli/exchange
 * Exchanges a minimal-scope GitHub token (from Device Flow) once for a short-lived,
 * audience-bound Prism CLI Bearer token. Immediately discards the GitHub token.
 */
oauthRouter.post('/api/auth/cli/exchange', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const playgroundMode = isPlaygroundMode();
    const bodyToken = typeof req.body?.github_token === 'string' ? req.body.github_token.trim() : '';
    const headerToken = typeof req.headers?.['x-prism-github-token'] === 'string'
        ? req.headers['x-prism-github-token'].trim()
        : '';
    const githubToken = bodyToken || headerToken;

    if (playgroundMode && !githubToken) {
        const signingKey = getCliTokenSigningKey();
        const audience = normalizeOrigin(getBaseUrl(req)) || 'http://localhost';
        if (signingKey) {
            const minted = mintPrismCliToken({
                username: 'anonymous',
                permission: 'admin',
                avatarUrl: '/api/avatar/anonymous',
                audience,
                ttlSeconds: getCliTokenTtlSeconds(process.env, 'admin'),
                signingKey
            });
            return res.status(200).json({
                token: minted.token,
                token_type: 'Bearer',
                expires_in: minted.expiresIn,
                expires_at: minted.expiresAt,
                audience: minted.payload.aud,
                playgroundMode: true,
                user: {
                    username: 'anonymous',
                    permission: 'admin',
                    avatarUrl: '/api/avatar/anonymous'
                }
            });
        }

        return res.status(200).json({
            playgroundMode: true,
            authenticated: true,
            token: null,
            user: {
                username: 'anonymous',
                permission: 'admin',
                avatarUrl: '/api/avatar/anonymous'
            }
        });
    }

    const signingKey = getCliTokenSigningKey();
    if (!signingKey || !isCliExchangeConfigured()) {
        return res.status(501).json({
            error: 'CLI token authentication is not configured on this server.'
        });
    }

    if (!playgroundMode && !isCliDeviceFlowEnabled()) {
        return res.status(403).json({
            error: 'DEVICE_FLOW_DISABLED',
            message: 'CLI Device Flow token exchange is disabled on this server.'
        });
    }

    if (!githubToken) {
        return res.status(400).json({
            error: 'Missing github_token in request body.'
        });
    }

    if (isPrismCliToken(githubToken)) {
        return res.status(400).json({
            error: 'INVALID_GITHUB_TOKEN_TYPE',
            message: "Cannot exchange a Prism CLI token; provide a GitHub App token via 'prism login'."
        });
    }

    try {
        const identity = await validateGitHubTokenForExchange(githubToken);
        const audience = normalizeOrigin(getBaseUrl(req));
        if (!audience) {
            return res.status(400).json({
                error: 'Unable to determine server origin for token audience.'
            });
        }

        const minted = mintPrismCliToken({
            username: identity.username,
            permission: identity.permission,
            avatarUrl: identity.avatarUrl,
            audience,
            ttlSeconds: getCliTokenTtlSeconds(process.env, identity.permission),
            signingKey
        });

        return res.status(200).json({
            token: minted.token,
            token_type: 'Bearer',
            expires_in: minted.expiresIn,
            expires_at: minted.expiresAt,
            audience: minted.payload.aud,
            user: {
                username: identity.username,
                permission: identity.permission,
                avatarUrl: identity.avatarUrl
            }
        });
    } catch (error: unknown) {
        if (error instanceof ForeignGitHubTokenError) {
            return res.status(400).json({
                error: error.code,
                message: error.message
            });
        }
        if (error instanceof OverscopedGitHubTokenError) {
            return res.status(400).json({
                error: error.code,
                message: error.message,
                disallowedScopes: error.disallowedScopes
            });
        }
        const msg = error instanceof Error ? error.message : 'Invalid or expired GitHub token';
        console.warn('CLI token exchange failed:', msg);
        return res.status(401).json({
            error: 'Invalid or expired GitHub token.'
        });
    }
});

/**
 * GET /api/auth/cli/me
 * Validates the caller's Prism CLI Bearer token (or legacy X-Prism-Github-Token)
 * and returns authenticated identity metadata.
 */
oauthRouter.get('/api/auth/cli/me', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    if (isPlaygroundMode()) {
        return res.status(200).json({
            authenticated: true,
            configured: true,
            authType: 'playground',
            username: 'anonymous',
            permission: 'admin',
            avatarUrl: '/api/avatar/anonymous',
            playgroundMode: true
        });
    }

    const configured = Boolean(isOAuthConfigured() || getCliTokenSigningKey());
    const extracted = extractRequestAuthToken(req);
    if (!extracted) {
        return res.status(200).json({
            authenticated: false,
            configured,
            username: null,
            permission: 'none'
        });
    }

    try {
        const identity = await resolveRequestIdentity(req, validateGitHubToken);
        if (!identity) {
            return res.status(200).json({
                authenticated: false,
                configured,
                username: null,
                permission: 'none'
            });
        }

        return res.status(200).json({
            authenticated: true,
            configured: true,
            authType: identity.authType,
            username: identity.username,
            permission: identity.permission,
            avatarUrl: identity.avatarUrl,
            ...(identity.expiresAt ? { expires_at: identity.expiresAt } : {}),
            ...(identity.audience ? { audience: identity.audience } : {}),
            ...(identity.jti ? { jti: identity.jti } : {})
        });
    } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Invalid or expired token';
        return res.status(401).json({
            authenticated: false,
            configured: true,
            username: null,
            permission: 'none',
            error: msg
        });
    }
});

/**
 * POST /api/auth/cli/revoke
 * Revokes a Prism CLI token (by jti) or forgets a cached GitHub token.
 */
oauthRouter.post('/api/auth/cli/revoke', (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const extracted = extractRequestAuthToken(req);
    const bodyToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';

    let kind: 'prism-cli' | 'github' | null = null;
    let token = '';

    if (extracted) {
        kind = extracted.kind;
        token = extracted.token;
    } else if (bodyToken) {
        kind = isPrismCliToken(bodyToken) ? 'prism-cli' : 'github';
        token = bodyToken;
    }

    if (!token || !kind) {
        return res.status(400).json({ error: 'Missing token to revoke.' });
    }

    if (kind === 'prism-cli') {
        const expectedAudience = normalizeOrigin(getBaseUrl(req));
        if (!expectedAudience) {
            return res.status(400).json({ error: 'Unable to determine server origin for token revocation.' });
        }
        try {
            const result = revokePrismCliToken(token, { expectedAudience });
            return res.status(200).json(result);
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : 'Invalid Prism CLI token.';
            return res.status(400).json({ error: msg });
        }
    }

    forgetGitHubToken(token);
    return res.status(200).json({ revoked: true });
});

