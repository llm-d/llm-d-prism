# GitHub OAuth & Permissions Configuration

This document outlines the required configuration and permissions for setting up
GitHub authentication (OAuth) for Prism, specifically for validating
organization membership and role-based permissions (admin vs. standard user)
under the `llm-d` organization.

> [!NOTE]
> Setting up a GitHub App is optional. Prism will still work without it, but all
> login and submission functionality on the Results Store page will be disabled.

---

## 1. Using a GitHub App

GitHub Apps are the modern way to handle integrations. They offer fine-grained
permissions and better security controls.

### 1.1 General Settings

When creating your GitHub App on GitHub:

1. **Homepage URL**: Set to `https://prism.llm-d.ai/`.
2. **Callback URL** (under **Identifying and authorizing users**):
    - Production: `https://prism.llm-d.ai/api/auth/github/callback`
    - Local Development: `http://localhost:4321/api/auth/github/callback` (or
      `http://localhost:8081/api/auth/github/callback` depending on local port
      configuration).
3. **User Authorization Tokens & Device Flow** (under **Identifying and authorizing users**):
    - Check **"Expire user authorization tokens"**.
    - Check **"Enable Device Flow"** to support headless CLI authentication (`prism login`) without embedding a client secret in the CLI.
4. **Webhook**:
    - Webhook capability is optional for Prism authentication, so uncheck
      **"Active"**.
5. **Permissions**:
    - Under **Repository permissions**:
        - Keep **all repository permissions** set to **No access** (only **Organization permissions → Members: Read-only** is needed).
    - Under **Organization permissions**:
        - Locate the **Members** permission.
        - Set it to **Read-only**.
        - _Why?_ This grants the app access to read organization memberships,
          team list memberships, and user roles (specifically, whether they are
          an administrator or a member of the organization).
    - Under **User permissions**:
        - Basic profile information (read-only) is granted by default. No
          additional permissions are required.
6. Under **Where can this GitHub App be installed?**:
    - Select **Any account**.
7. **Install the GitHub App on the `llm-d` Organization** _(Required)_:
    - Open your GitHub App's public page (`https://github.com/apps/<your-app-slug>`) or **Install App** tab in settings, and install it onto the **`llm-d`** organization (requires an `llm-d` organization owner).
    - _Why?_ GitHub Apps ignore the `scope` parameter on `/login/oauth/authorize` and only grant user access tokens permission to query `GET /orgs/llm-d/memberships/:username` when the GitHub App is both configured with **Organization permissions → Members: Read-only** _and_ installed on `llm-d`. Without installation, GitHub returns `403 Resource not accessible by integration` for private org members.
    - _(Note: If you use a legacy GitHub OAuth App instead of a GitHub App, Prism automatically requests `scope=read:user read:org` during `/api/auth/github/login`.)_

For details on how the backend uses this authentication to verify user roles,
permissions, and GCS allowlists, see the [Prism IAM documentation](iam.md).

---

## 2. Deployment Secrets Configuration

To run the authentication backend in production (Cloud Run), the GitHub Client
ID and Client Secret must be configured as environment variables.

1. Set these values as repository secrets in your GitHub repository:
   - `GITHUB_CLIENT_ID`: The Client ID of your GitHub App.
   - `GITHUB_CLIENT_SECRET`: The Client Secret of your GitHub App.

   For instructions on setting up repository secrets, see the [GitHub
   documentation on creating secrets for a
   repository](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets#creating-secrets-for-a-repository).

2. The deployment workflow at
   [deploy-cloud-run.yaml](../.github/workflows/deploy-cloud-run.yaml) will
   automatically inject these repository secrets as environment variables, which
   are then propagated to the Cloud Run service.

---

## 3. CLI Device Flow & Scoped Token Configuration

For CLI and agent workflows (`prism login`), Prism uses the GitHub App's OAuth 2.0 Device Flow paired with a one-time token exchange at `POST /api/auth/cli/exchange`:

1. The CLI completes GitHub Device Flow using the public `GITHUB_CLIENT_ID` (discovered from `GET /api/auth/cli/config`) and obtains a short-lived GitHub App user token (`ghu_...`).
2. The CLI sends that GitHub token **once** to `POST /api/auth/cli/exchange`.
3. `POST /api/auth/cli/exchange` enforces strict token hygiene before issuing a Prism CLI token:
   - Verifies token ownership against Prism's `GITHUB_CLIENT_ID` via GitHub's `POST /applications/{client_id}/token` API, rejecting foreign GitHub App tokens (and unrelated tokens not issued to Prism's app) with HTTP `400` (`FOREIGN_GITHUB_TOKEN`).
   - Rejects fine-grained PATs (`github_pat_*`) and over-scoped classic GitHub tokens carrying scopes outside `{read:user, read:org, user:email}` with HTTP `400` (`OVERSCOPED_GITHUB_TOKEN`).
   - Validates the user's GitHub identity, `llm-d` organization membership, and IAM allowlists, **immediately discards the GitHub token**, and mints a short-lived, origin-bound (`aud`), HMAC-SHA256 signed Prism CLI Bearer token (`prism_cli_v1.<payload>.<sig>`).
4. Subsequent CLI requests send `Authorization: Bearer prism_cli_v1...`, which Prism verifies locally across Cloud Run replicas with zero per-request GitHub API calls.
5. **Revocation on Multi-Replica Stateless Cloud Run**:
   - `POST /api/auth/cli/revoke` (`prism logout`) revokes individual tokens by `jti` in-memory **per-replica** (partitioned between privileged and unprivileged tokens).
   - For **immediate fleet-wide revocation** across all Cloud Run replicas (e.g., during an incident or immediately after removing an admin from an allowlist/org), set `PRISM_CLI_TOKEN_MIN_IAT` to the current Unix epoch seconds or rotate `PRISM_CLI_TOKEN_SECRET`.

> [!IMPORTANT]
> Always set `PUBLIC_URL` (for example `https://prism.llm-d.ai`) in production deployments so GitHub OAuth callbacks and Prism CLI token origin/audience (`aud`) binding do not rely on incoming request headers. `deploy.sh` uses `gcloud run deploy --update-env-vars` and only forwards optional CLI auth variables when non-empty, preserving runtime secrets and incident-response `PRISM_CLI_TOKEN_MIN_IAT` kill-switches across routine deploys.

### CLI Auth Environment Variables

| Environment Variable | Default | Description |
| :--- | :--- | :--- |
| `PUBLIC_URL` | _(required in production)_ | Canonical external origin of the Prism deployment (e.g., `https://prism.llm-d.ai`). Must be set in production so OAuth callbacks and CLI token origin/audience (`aud`) binding do not rely on request headers. |
| `PRISM_CLI_TOKEN_SECRET` | Derived from `GITHUB_CLIENT_SECRET` | Recommended dedicated HMAC-SHA256 signing secret of **at least 32 random bytes** (e.g., `openssl rand -hex 32`) so CLI signing keys can be rotated independently of GitHub OAuth credentials (logs a warning if shorter than 32 bytes). Rotating this secret immediately revokes all outstanding CLI tokens fleet-wide. When omitted, defaults to a domain-separated HMAC-SHA256 key derived from `GITHUB_CLIENT_SECRET`. |
| `PRISM_CLI_TOKEN_TTL_SECONDS` | `28800` (8 hours) | Lifetime of standard (`user`/`none`) Prism CLI tokens in seconds (clamped to `300`–`86400`, i.e., 5 minutes to 24 hours). |
| `PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS` | `7200` (2 hours) | Lifetime of `admin` Prism CLI tokens in seconds (clamped to `300`–`28800`, i.e., 5 minutes to 8 hours) to bound stale-admin exposure after allowlist or org-role removal. |
| `PRISM_CLI_DEVICE_FLOW_ENABLED` | `true` (when `GITHUB_CLIENT_ID` is set) | Enables or disables CLI Device Flow discovery in `GET /api/auth/cli/config`. Set to `false` to disable `prism login` Device Flow while keeping web OAuth active. |
| `PRISM_CLI_TOKEN_MIN_IAT` | _(unset)_ | Optional Unix epoch-seconds integer kill-switch for immediate fleet-wide revocation across all Cloud Run replicas. Any Prism CLI token issued before this timestamp (`iat < PRISM_CLI_TOKEN_MIN_IAT`) is rejected without rotating `GITHUB_CLIENT_SECRET`. **Fails closed** on malformed or non-integer values (rejects all CLI tokens and logs a critical error). |
| `PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS` | `false` | By default, `POST /api/auth/cli/exchange` verifies token ownership via `POST /applications/{client_id}/token` (`FOREIGN_GITHUB_TOKEN`), rejects fine-grained PATs (`github_pat_*`), and rejects classic GitHub tokens carrying scopes outside `{read:user, read:org, user:email}` (`OVERSCOPED_GITHUB_TOKEN`) with HTTP `400`. Set to `true` only as a compatibility escape hatch for legacy non-App deployments. |
