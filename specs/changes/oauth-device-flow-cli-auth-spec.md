# GitHub OAuth Device Flow & Scoped Prism CLI Token Authentication Spec

## 1. Product Specification / Proposal

### Context & Problem Statement
Prism's zero-install CLI (`cli/prism.ts` / `skills/prism-results/scripts/prism.mjs`) currently resolves authentication by cascading through `PRISM_GITHUB_TOKEN` → `GITHUB_TOKEN` → executing `gh auth token`, and attaches that raw GitHub token as `X-Prism-Github-Token` on **every** API request (`submit`, `list`, `get`, `compare`, `promote`, `review`, `fork`).

This creates concrete security and operational risks for both contributors and the Prism platform:

1. **Over-Privileged GitHub Token Forwarding**: A developer's local `gh auth token` (or CI `GITHUB_TOKEN`) typically holds broad write scopes (`repo`, `workflow`, `write:org`, `gist`). Forwarding that raw token to Prism — or to any URL supplied via `--api-url` / `PRISM_API_URL` — exposes the user's GitHub repositories far beyond Prism's actual need (identity + `llm-d` org membership verification).
2. **Implicit Auth on Read-Only Operations**: Running `prism list` or `prism compare` silently invokes `gh auth token` and transmits the user's GitHub credentials over the network without explicit user consent.
3. **High-Value Credential Target on Prism**: Receiving raw, repo-scoped GitHub tokens on every CLI request increases the blast radius of any reverse-proxy misconfiguration, accidental header logging, or server compromise.
4. **Headless / Remote Cluster Friction**: Contributors on remote GPU/TPU clusters, Slurm nodes, or agent capsules who do not want to install `gh` or manually mint PATs lack a standard, least-privilege login experience.
5. **Per-Request GitHub API Rate Limits**: Validating raw GitHub tokens on every write call (`submit` across 18+ multi-arm sweeps) consumes the user's GitHub hourly API quota (`GET /user` + `GET /orgs/llm-d/memberships/:user`).

### Proposed Solution (Option B: GitHub App Device Flow + One-Time Token Exchange)
Prism already authenticates Web UI users via a **GitHub App** (`GITHUB_CLIENT_ID`, configured with `Organization permissions → Members: Read-only`, `Repository permissions: No access`, and expiring user authorization tokens). We extend this existing GitHub App with **OAuth 2.0 Device Authorization Grant (RFC 8628)** paired with a **one-time exchange for a short-lived, audience-bound Prism CLI token**:

1. **Headless Device Flow (`prism login`)**: The CLI initiates GitHub Device Flow using only Prism's public `GITHUB_CLIENT_ID` (no `client_secret` in the CLI). The user opens `https://github.com/login/device` in any browser (laptop/phone), enters a short code, and explicitly authorizes Prism's minimal permissions.
2. **One-Time Token Exchange (`POST /api/auth/cli/exchange`)**: The CLI sends the short-lived GitHub App user token (`ghu_...`) to Prism **once**. Prism verifies identity, org membership, and IAM allowlists, **rejects over-scoped classic tokens** (any `X-OAuth-Scopes` outside `{read:user, read:org, user:email}`), **immediately discards the GitHub token**, and returns a signed, short-lived, origin-bound **Prism CLI Bearer token** (`prism_cli_v1.<payload>.<sig>`).
3. **Origin-Bound Local Storage & Revocation**: The CLI stores the Prism token in `~/.config/prism/auth.json` (`chmod 0600`) keyed strictly by normalized `apiUrl` origin. `prism logout` revokes the token server-side (`POST /api/auth/cli/revoke`) and removes the local entry.
4. **Eliminate Silent `gh auth token` / `GITHUB_TOKEN` Exfiltration**: Remove the automatic fallback to `GITHUB_TOKEN` and `execSync('gh auth token')`. Support explicit `PRISM_TOKEN` (for headless CI), stored `prism login` credentials, and legacy `PRISM_GITHUB_TOKEN` (backward-compatible with deprecation warning).
5. **100% Backward Compatibility**: Preserve the Web UI OAuth flow (`/api/auth/github/*` + `X-Prism-Github-Token`), all existing Results Store endpoints, existing `PRISM_GITHUB_TOKEN` CI scripts, and Playground Mode.

### Goals & Non-Goals
- **Goals**:
  - Eliminate silent forwarding of `gh auth token` / `GITHUB_TOKEN` from `prism.mjs`.
  - Provide a clean `prism login` / `prism whoami` / `prism logout` experience for both interactive humans and AI agents (`--start` / `--complete`).
  - Ensure Prism CLI tokens are stateless across Cloud Run replicas (HMAC-SHA256 signed), short-lived (default 8h), audience-bound (`aud`), revocable (`jti` + `PRISM_CLI_TOKEN_MIN_IAT`), and redacted by `piiScrubber.js`.
  - Reject over-scoped classic GitHub tokens at `/api/auth/cli/exchange`.
  - Keep Web UI submissions and existing CLI/skill workflows fully compatible.
- **Non-Goals**:
  - Migrating the Web UI (`GitHubAuthProvider.jsx`) off its existing browser OAuth redirect flow (`/api/auth/github/login` → `/callback`).
  - Adding an external database (Redis/Firestore) for CLI sessions; Cloud Run remains stateless with bounded TTL + in-memory `jti` denylist + `PRISM_CLI_TOKEN_MIN_IAT` / secret-rotation global kill-switch.

### Success Criteria
- [ ] A user on a headless host can run `prism login`, approve in a browser, verify identity with `prism whoami`, submit a multi-arm campaign with `prism submit` using `Authorization: Bearer prism_cli_v1...`, and revoke with `prism logout`.
- [ ] An AI agent can execute non-blocking two-step authentication (`prism login --start --json` → present code to human → `prism login --complete --json` using `0600` `pending-login.json`) without hitting shell command timeouts or exposing `deviceCode` in argv.
- [ ] `POST /api/auth/cli/exchange` rejects over-scoped classic tokens (e.g., `X-OAuth-Scopes: repo, read:org`) with HTTP `400` (`OVERSCOPED_GITHUB_TOKEN`) and never persists or echoes back the GitHub token.
- [ ] `prism.mjs` never executes `gh auth token` or reads generic `GITHUB_TOKEN`, never sends credentials over plaintext `http://` to non-localhost hosts, and isolates stored tokens per origin.
- [ ] `prism_cli_v1.*` tokens are automatically redacted to `[REDACTED_SECRET]` by `piiScrubber.js` and never appear in `issueReport` diagnostics.
- [ ] All existing Web UI submission tests, backend submission/review/promote/delete/list/get/export tests, and legacy `PRISM_GITHUB_TOKEN` CLI tests remain 100% green.

---

## 2. UI/UX & CLI Experience Specification

### 2.1 Interactive Human Flow (`prism login`)
```text
$ prism login
Open https://github.com/login/device in your browser and enter code: WDJB-MJHT
Waiting for GitHub authorization (expires in 15m)...
Authenticated as @octocat (role: user) for https://prism.llm-d.ai
Session expires: 2026-12-18T01:10:00.000Z (saved to ~/.config/prism/auth.json)
```

### 2.2 Non-Blocking Agent Flow (`--start` / `--complete`)
Because AI agents run CLI commands in bounded-timeout shells and cannot open a browser on the human's behalf:

1. **Step 1 — Start Device Flow**:
   ```bash
   node "$HOME/.cache/prism/prism.mjs" login --start --json
   ```
   Persists the pending RFC 8628 `deviceCode` atomically (`0600`, symlink-safe) in `~/.config/prism/pending-login.json` (keyed by origin) so the bearer `device_code` never has to travel on CLI argv (`ps` / shell history), and returns immediately (`exitCode: 0`) with:
   ```json
   {
     "ok": true,
     "exitCode": 0,
     "command": "login",
     "stage": "awaiting_user_verification",
     "apiUrl": "https://prism.llm-d.ai",
     "verificationUri": "https://github.com/login/device",
     "userCode": "WDJB-MJHT",
     "expiresIn": 900,
     "interval": 5,
     "pendingFile": "~/.config/prism/pending-login.json",
     "nextCommand": "node prism.mjs login --complete --json"
   }
   ```
2. **Agent presents `verificationUri` + `userCode` to the human** and waits for the user to confirm approval.
3. **Step 2 — Complete & Exchange**:
   ```bash
   node "$HOME/.cache/prism/prism.mjs" login --complete --json
   ```
   Reads and removes the pending entry from `pending-login.json` (also accepting `PRISM_DEVICE_CODE` env or legacy `--complete <deviceCode>` fallback), polls GitHub (up to `--timeout`, default 120s in `--complete` mode or `expiresIn` in standard mode), exchanges the `ghu_...` token at `POST ${apiUrl}/api/auth/cli/exchange`, writes `~/.config/prism/auth.json` atomically (`0600`, symlink-safe), and outputs `{ ok: true, username, permission, expiresAt, apiUrl }`.

### 2.3 Session Inspection & Revocation (`prism whoami`, `prism logout`)
- **`prism whoami [--json]`**:
  - Checks active credentials for the target `apiUrl` (`PRISM_TOKEN` → stored `auth.json` entry → legacy `PRISM_GITHUB_TOKEN`), calls `GET ${apiUrl}/api/auth/cli/me` (or `/api/auth/github/me` for legacy tokens), and displays `authenticated`, `username`, `permission`, `authSource`, `expiresAt`, and `apiUrl`.
  - If unauthenticated, exits with code `1` (`AUTH_REQUIRED`) and remediation hint `Run 'prism login' to authenticate`.
- **`prism logout [--json]`**:
  - If a stored Prism CLI token exists for `apiUrl`, calls `POST ${apiUrl}/api/auth/cli/revoke` (best-effort if network fails) and removes the `apiUrl` entry from `~/.config/prism/auth.json`.

### 2.4 Credential Resolution Order & Transport Guardrails
For every command targeting `apiUrl`:
1. **`PRISM_TOKEN`** environment variable (recommended for CI/CD): sent as `Authorization: Bearer <token>`.
2. **Local credential store** (`$PRISM_AUTH_FILE` or `$XDG_CONFIG_HOME/prism/auth.json` or `~/.config/prism/auth.json`): lookup by exact normalized origin (`new URL(apiUrl).origin`). Ignored if expired; sent as `Authorization: Bearer <token>`.
3. **Legacy `PRISM_GITHUB_TOKEN`** environment variable (deprecated compatibility path): emits a deprecation warning to `stderr` recommending `prism login` / `PRISM_TOKEN`, and sends `X-Prism-Github-Token: <token>`.
4. **No silent fallback**: `GITHUB_TOKEN` and `gh auth token` are **never** read or executed.

**Transport, Storage & Scope Guardrails**:
- **No automatic redirects (`redirect: 'error'`):** All CLI HTTP calls disable automatic redirect following so `X-Prism-Github-Token`, `Authorization`, and `307`/`308` POST `{ github_token }` bodies can never be leaked across origins or downgraded to plaintext HTTP.
- **`PRISM_TOKEN` origin binding:** When `PRISM_TOKEN` is a `prism_cli_v1.` token, the CLI decodes its `aud` claim before sending and fails closed (`exitCode: 2`, `TOKEN_AUDIENCE_MISMATCH`) if `aud` does not match the normalized `apiUrl` origin.
- **HTTPS enforcement:** Refuses to send any auth header over plaintext `http://` unless hostname is `localhost`, `127.0.0.1`, or `[::1]`, or `--allow-insecure-http` is explicitly passed (`exitCode: 2`, `INSECURE_API_URL`).
- **Atomic, symlink-safe credential files:** Both `auth.json` and `pending-login.json` reject symlinks (`lstatSync` / `O_NOFOLLOW`), write atomically via `0600` temp file + `fsync` + `rename`, and warn/reject overly permissive POSIX modes (`mode & 0o077 !== 0`) on load.
- **User-private zero-clone path:** Zero-clone docs download `prism.mjs` into `$HOME/.cache/prism/prism.mjs` (`chmod 700` dir) instead of world-writable `/tmp/prism.mjs`, and `install.sh` fails closed if no SHA-256 verifier (`sha256sum`, `shasum`, `openssl`, `node`) is present.
- Public read commands (`list` without `--own`, `get`, `compare`, `fork`) omit auth headers if no credential is configured for `apiUrl` (allowing anonymous public reads without error).
- Write commands (`submit`, `promote`, `review`) proceed if credentials exist or let the server enforce auth (allowing Playground Mode servers to work cleanly while returning an actionable `prism login` hint on HTTP `401`).

---

## 3. Engineering Design Specification

### 3.1 GitHub App Prerequisites (`docs/github-oauth-setup.md`)
On the existing Prism GitHub App (`GITHUB_CLIENT_ID`):
- Enable **Device Flow** under *General → Identifying and authorizing users*.
- Keep **Expire user authorization tokens** checked.
- Keep **Repository permissions: No access** and **Organization permissions → Members: Read-only** (installed on `llm-d`).

### 3.2 Stateless Prism CLI Token Format & Crypto (`server/cliAuth.ts`)
New dedicated module `server/cliAuth.ts` using Node's built-in `node:crypto` (zero new npm dependencies):

- **Format**: `prism_cli_v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`
- **Payload claims**:
  ```ts
  export interface PrismCliTokenPayload {
      v: 1;
      iss: 'prism-cli-auth';
      aud: string;          // Normalized Prism origin, e.g. "https://prism.llm-d.ai"
      sub: string;          // GitHub username
      perm: PermissionLevel; // 'none' | 'user' | 'admin'
      avatar?: string;
      jti: string;          // UUIDv4 for revocation
      iat: number;          // Issued-at epoch seconds
      exp: number;          // Expiry epoch seconds
  }
  ```
- **Signing Key Resolution**:
  1. Explicit `process.env.PRISM_CLI_TOKEN_SECRET` (recommended `>= 32` random bytes for production independent rotation; logs a warning if shorter than 32 bytes).
  2. Domain-separated fallback when `GITHUB_CLIENT_SECRET` is set: `HMAC-SHA256(key=GITHUB_CLIENT_SECRET, data="prism-cli-token-signing-v1")`.
  3. If neither is configured (and not Playground Mode), token minting/verification fails closed (`501 Not Implemented` / invalid token).
- **Lifetime, Host Validation & Revocation**:
  - `PRISM_CLI_TOKEN_TTL_SECONDS`: default `28800` (8 hours) for standard `user`/`none` tokens, clamped to `[300, 86400]`.
  - `PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS`: default `7200` (2 hours) for `admin` tokens, clamped to `[300, 28800]` (reduces stale-admin exposure after allowlist/org removal).
  - **Constant-time HMAC verification** via `crypto.timingSafeEqual` with canonical base64url checks.
  - **Strict origin / `aud` validation**: Prefers `PRISM_PUBLIC_URL` / `PUBLIC_URL`, validates fallback Express `req.protocol` + `req.get('host')` against strict origin syntax (`/^https?:\/\/(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/i`, never trusting raw leftmost `X-Forwarded-Host`), and **fails closed** in `resolveRequestIdentity` if expected audience cannot be determined.
  - **Partitioned per-token revocation (`jti`)**: In-memory revocation store partitioned between privileged (`admin`/`user`) and unprivileged (`none`) tokens with per-subject (`sub`) caps so low-privilege accounts cannot FIFO-evict revoked admin tokens. `POST /api/auth/cli/revoke` also validates `expectedAudience`. On multi-replica stateless Cloud Run, single-token revocation is per-replica (documented in CLI output and ops docs).
  - **Fail-closed global kill-switch (`PRISM_CLI_TOKEN_MIN_IAT`)**: Optional epoch-seconds integer env var; rejects any token with `iat < minIat` across all Cloud Run replicas. Malformed/non-integer values **fail closed** (reject all CLI tokens and log a critical error). `deploy.sh` uses `--update-env-vars` so Cloud Run runtime secrets/kill-switches are never wiped on deploy.

### 3.3 GitHub Token Ownership & Over-Scoped Token Rejection (`server/oauth.ts`)
During `POST /api/auth/cli/exchange`:
- **Reject Prism tokens upfront:** If `github_token` starts with `prism_cli_v1.`, immediately return HTTP `400` (`INVALID_GITHUB_TOKEN_TYPE`) with zero outbound network calls.
- **Reject fine-grained PATs (`github_pat_*`):** Because GitHub omits `X-OAuth-Scopes` for fine-grained PATs, reject `github_pat_*` by default (`400 OVERSCOPED_GITHUB_TOKEN`, unless `PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS=true`).
- **Verify GitHub App ownership (`POST /applications/{client_id}/token`):** Unless `PRISM_ALLOW_OVERSCOPED_GITHUB_TOKENS === 'true'`, Prism requires both `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` (failing closed with `501` if either is absent) and verifies ownership via GitHub's `POST https://api.github.com/applications/{client_id}/token` (Basic auth `client_id:client_secret`, body `{ access_token }`). Tokens not issued to Prism's GitHub App (`404`/`422`) are rejected with HTTP `400` (`FOREIGN_GITHUB_TOKEN`), blocking both foreign GitHub App `ghu_*` tokens and unrelated PATs.
- **Enforce `PRISM_CLI_DEVICE_FLOW_ENABLED=false` on `/exchange`:** If an operator explicitly disables Device Flow, `POST /api/auth/cli/exchange` fails closed with HTTP `403` (`DEVICE_FLOW_DISABLED`).
- **Rate Limiting, Production Mode & Body Caps (`Dockerfile`, `deploy.sh`, `server/server.js`):** `Dockerfile` Stage 3 (`production`) and `deploy.sh` set `NODE_ENV=production`. `app.set('trust proxy', 1)` and rate limiters are mounted **before** `oauthRouter` and `resultsRouter` (covering `/api` plus `/.well-known/*`, `/SKILL.md`, and `/llms.txt`). `/api/auth` enforces a tight `16kb` JSON body cap and dedicated per-IP rate limiter (`30/min` in production, configurable via `PRISM_AUTH_RATE_LIMIT_MAX`), an explicit JSON error handler prevents Express stack-trace leaks on `400`/`413`, and `/api/giq/*` refuses to forward `Bearer prism_cli_v1.*` tokens outbound to Google's GIQ API.
- **No-Store Caching & Manifest Hashing:** All `/api/auth/cli/*` and `/api/auth/github/{login,callback,refresh,me,logout}` endpoints set `Cache-Control: no-store` and `Pragma: no-cache`. Dynamic `/api/results/agent{,/SKILL.md,/install.sh}` and `/llms.txt` avoid `Cache-Control: public` (using `private, max-age=300` + `Vary: Host`) whenever `PUBLIC_URL` is unset, and `prism.mjs` SHA-256 is cached by `(mtimeMs, size)`. `deploy.sh` uses a non-comma `gcloud` delimiter (`^||^`) and never overwrites `GITHUB_CLIENT_SECRET` or writes it into `$CONFIG_FILE`.

### 3.4 New Backend Auth Endpoints (`server/oauth.ts`)
All `/api/auth/cli/*` responses set `Cache-Control: no-store` and `Pragma: no-cache` (except public `/config` which uses `no-store` as well so config changes take effect immediately).

| Endpoint | Auth Input | Behavior |
| :--- | :--- | :--- |
| `GET /api/auth/cli/config` | None | Returns `{ configured, deviceFlowEnabled, githubClientId, tokenTtlSeconds, playgroundMode, endpoints: { exchange, me, revoke } }`. `deviceFlowEnabled` defaults to `Boolean(GITHUB_CLIENT_ID)` unless `PRISM_CLI_DEVICE_FLOW_ENABLED=false`. |
| `POST /api/auth/cli/exchange` | Body `{ github_token }` (or `X-Prism-Github-Token`) | Validates GitHub token via `validateGitHubTokenForExchange()`, rejects over-scoped tokens (`400`), resolves `username` + `permission` (org + IAM allowlist), discards GitHub token, mints & returns `{ token, token_type: 'Bearer', expires_in, expires_at, audience, user: { username, permission, avatarUrl } }`. In Playground Mode, mints an anonymous admin playground token (or returns playground metadata). |
| `GET /api/auth/cli/me` | `Authorization: Bearer prism_cli_v1...` (or legacy `X-Prism-Github-Token`) | Validates token and returns `{ authenticated, authType, username, permission, avatarUrl, expires_at?, audience?, jti?, playgroundMode }`. |
| `POST /api/auth/cli/revoke` | `Authorization: Bearer prism_cli_v1...` or body `{ token }` | Verifies signature, adds `jti` to revocation denylist, returns `{ revoked: true, jti }`. |

Also refactor `server/oauth.ts` to read `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` dynamically via getter helpers (rather than capturing once at module load time) for clean runtime/test configurability.

### 3.5 Unified Request Identity Resolution Across All Routes
Introduce `resolveRequestIdentity(req, validateGitHubTokenFn, { cached })` in `server/cliAuth.ts`:
- Extracts credential via `extractRequestAuthToken(req)`:
  1. `Authorization: Bearer prism_cli_v1.<...>` → `{ kind: 'prism-cli', token }` (strictly requires `prism_cli_v1.` prefix so `/api/giq/*` Google ADC Bearer tokens are unaffected).
  2. `X-Prism-Github-Token: prism_cli_v1.<...>` → `{ kind: 'prism-cli', token }`.
  3. `X-Prism-Github-Token: <other>` → `{ kind: 'github', token }`.
- For `'prism-cli'`: verifies signature, expiry, `aud` (`getBaseUrl(req)`), `jti` revocation, and `MIN_IAT` locally (zero GitHub API calls).
- For `'github'`: delegates to the passed `validateGitHubTokenFn(token, { cached })` — preserving **100% compatibility** with all existing route tests that mock `server/oauth.ts` (`{ validateGitHubToken: vi.fn() }`)!

Wire `resolveRequestIdentity` into:
- `server/results/routes/submit.ts` (`POST /api/results`)
- `server/results/routes/list.ts` (`GET /api/results`)
- `server/results/routes/get.ts` (`GET /api/results/:runId`)
- `server/results/routes/export.ts` (`GET /api/results/:runId/export` & `.../download`)
- `server/results/routes/promote.ts` (`POST /api/results/:runId/promote`)
- `server/results/routes/review.ts` (`POST /api/results/:runId/review`)
- `server/results/routes/delete.ts` (`DELETE /api/results/:runId`)
- `server/server.js` (`ALL /api/gcs/*`)
- `server/oauth.ts` (`GET /api/auth/github/me` & `POST /api/auth/github/logout`)

### 3.6 Agent Discovery, PII Scrubber & Skill Updates
- **`server/results/routes/agent.ts`**: Add a top-level `auth` object to `GET /api/results/agent` (keeping the existing `endpoints` object keys untouched for strict backward compatibility):
  ```json
  "auth": {
    "method": "github-device-flow",
    "deviceFlowEnabled": true,
    "githubClientId": "Iv23liEYKIgFVHgJZEwc",
    "configEndpoint": "https://prism.llm-d.ai/api/auth/cli/config",
    "exchangeEndpoint": "https://prism.llm-d.ai/api/auth/cli/exchange",
    "meEndpoint": "https://prism.llm-d.ai/api/auth/cli/me",
    "revokeEndpoint": "https://prism.llm-d.ai/api/auth/cli/revoke"
  }
  ```
- **`src/utils/piiScrubber.js`**: Add pattern `/(?<![A-Za-z0-9])prism_cli_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g` and keys `prism_token`, `prism_github_token`, `device_code`, `PRISM_CLI_TOKEN_SECRET`, `GITHUB_CLIENT_SECRET` so Prism CLI tokens and secrets are always redacted to `[REDACTED_SECRET]` in benchmark bundles, logs, and `issueReport`.
- **`cli/prism.ts` → `skills/prism-results/scripts/prism.mjs`**: Implement `login` (`--start`, `--complete`, `--client-id`, `--timeout`, `--allow-insecure-http`), `whoami`, `logout`, origin-keyed `auth.json` (`0600`), `Authorization: Bearer` header sending, and rebuild bundle via `npm run build:cli`.
- **`skills/prism-results/SKILL.md`**: Update authentication workflow to use `prism login` (including the 2-step `--start`/`--complete` agent pattern) and `PRISM_TOKEN`, removing all instructions that reference `gh auth token`.
- **`docs/github-oauth-setup.md` & `deploy/internal.env.example`**: Document enabling Device Flow on the GitHub App and optional `PRISM_CLI_TOKEN_SECRET`, `PRISM_CLI_TOKEN_TTL_SECONDS`, `PRISM_CLI_DEVICE_FLOW_ENABLED`, `PRISM_CLI_TOKEN_MIN_IAT`.

---

## 4. Compatibility Matrix (Existing Submission Paths)

| Submission Path / Caller | Auth Mechanism | Impact & Verification |
| :--- | :--- | :--- |
| **Web UI (`SubmitValidationPage.jsx` + `GitHubAuthProvider.jsx`)** | Browser OAuth redirect (`/api/auth/github/login` → `/callback` → `/refresh` → `/me`) + `X-Prism-Github-Token` | **Zero breaking changes.** All `/api/auth/github/*` routes and `X-Prism-Github-Token` handling on all `/api/results/*` and `/api/gcs/*` routes remain intact. Verified by existing `submissionLifecycle.test.jsx`, `urlLifecycle.test.jsx`, `assignReviewers.test.jsx`, `s3ResultsStoreHook.test.jsx`. |
| **New CLI & Agent Skill (`prism.mjs` + `SKILL.md`)** | `prism login` (GitHub Device Flow → `/api/auth/cli/exchange`) → `Authorization: Bearer prism_cli_v1...` | **Primary path.** Works interactively and via 2-step `--start`/`--complete` for agents. Verified end-to-end against real Express router and mocked GitHub endpoints. |
| **Headless CI using `PRISM_TOKEN`** | `PRISM_TOKEN=prism_cli_v1...` → `Authorization: Bearer ...` | **Supported.** Takes highest precedence over local `auth.json`. |
| **Legacy CI / Scripts using `PRISM_GITHUB_TOKEN`** | `PRISM_GITHUB_TOKEN=...` → `X-Prism-Github-Token` | **Backward compatible** with deprecation warning on `stderr`. Existing `prismCli.test.js` assertions pass unchanged. |
| **Legacy Implicit `GITHUB_TOKEN` / `gh auth token`** | Previously auto-forwarded raw token | **Removed intentionally** for security. Users receive an actionable `AUTH_REQUIRED` error directing them to `prism login`. |
| **Playground Mode (`RESULTS_STORE_PLAYGROUND_MODE=true`)** | Optional / anonymous admin | **Preserved.** `/api/auth/cli/config` reports `playgroundMode: true`; `/api/auth/cli/me` and Results Store routes grant anonymous admin as before. |
| **Existing Backend Unit Test Mocks** | `vi.mock('../../server/oauth.ts', () => ({ validateGitHubToken: vi.fn() }))` | **Preserved.** `resolveRequestIdentity` lives in `server/cliAuth.ts` and accepts `validateGitHubToken` as a parameter, so existing mocks in `submit.test.js`, `delete.test.js`, `agentToolingBackend.test.jsx`, and `s3ResultsStoreBackend.test.jsx` require zero breakage. |

---

## 5. Comprehensive Test Plan

### 5.1 Unit Tests — `server/cliAuth.test.ts`
- Mint & verify round-trip for `prism_cli_v1.*` tokens (payload fields, `aud`, `exp`, `jti`, `perm`, `sub`).
- Reject tampered payload, tampered signature, malformed format, unknown version prefix.
- Reject expired tokens (`exp <= now`) and tokens issued before `PRISM_CLI_TOKEN_MIN_IAT`.
- Reject tokens whose `aud` does not match the request origin (staging vs. prod replay).
- Reject revoked `jti` after `revokePrismCliToken()`, while non-revoked tokens remain valid; prune expired entries.
- Key derivation: explicit `PRISM_CLI_TOKEN_SECRET` vs. derived from `GITHUB_CLIENT_SECRET` vs. fail-closed when neither is set.
- `extractRequestAuthToken(req)` precedence: `Authorization: Bearer prism_cli_v1...` > `X-Prism-Github-Token` > `null`; non-Prism Bearer tokens (e.g. Google ADC) are ignored.
- `resolveRequestIdentity()` routes `prism_cli_v1.*` locally (never calling `validateGitHubToken`) and delegates GitHub tokens to `validateGitHubToken`.

### 5.2 Backend Auth & Route Integration Tests — `server/oauth.test.ts` & `src/tests/agentToolingBackend.test.jsx`
- `GET /api/auth/cli/config`: configured vs. unconfigured vs. `PRISM_CLI_DEVICE_FLOW_ENABLED=false` vs. Playground Mode.
- `POST /api/auth/cli/exchange`:
  - Succeeds for GitHub App `ghu_...` token (no `X-OAuth-Scopes` header) and mints valid `prism_cli_v1.*` token with `Cache-Control: no-store`.
  - Succeeds for minimal-scope classic token (`X-OAuth-Scopes: read:user, read:org`).
  - Rejects over-scoped classic token (`X-OAuth-Scopes: repo, read:org` or `workflow`) with HTTP `400` (`OVERSCOPED_GITHUB_TOKEN`).
  - Rejects invalid GitHub token with HTTP `401`.
  - Returns `501` when OAuth / signing secret is not configured.
- `GET /api/auth/cli/me` & `POST /api/auth/cli/revoke`: valid token → `200`, revoked token → `401`, Playground Mode → anonymous admin.
- Results Store routes (`submit`, `list`, `get`, `promote`, `review`, `delete`, `export`):
  - Accept `Authorization: Bearer prism_cli_v1...` for both `user` and `admin` roles (including `targetState=public` admin enforcement).
  - Continue accepting legacy `X-Prism-Github-Token` identically.
- `GET /api/results/agent`: exposes top-level `auth` block while keeping existing `endpoints` object backward-compatible.

### 5.3 CLI & Agent Workflow Tests — `src/tests/prismCli.test.js`
- `prism login` happy path: discovers `client_id` from `/api/auth/cli/config`, requests device code from GitHub, handles `authorization_pending` and `slow_down` polling responses, exchanges `ghu_...` at `/api/auth/cli/exchange`, writes `$PRISM_AUTH_FILE` with `0600` permissions keyed by origin.
- `prism login` error paths: `access_denied`, `expired_token`, `deviceFlowEnabled: false`, `OVERSCOPED_GITHUB_TOKEN`, HTTP `501` unconfigured.
- Non-blocking two-step agent flow: `prism login --start --json` persists `deviceCode` to `0600` `pending-login.json` and returns `userCode` + `verificationUri` + `pendingFile` (without exposing raw `deviceCode` in argv or stdout); `prism login --complete --json` reads and deletes `pending-login.json`, completes exchange, and persists credential.
- `prism whoami` & `prism logout`: reports active identity, calls `/api/auth/cli/revoke`, removes only the targeted `apiUrl` entry from `auth.json` (leaving other origins intact).
- Origin isolation & HTTPS enforcement: token stored for `https://prism.llm-d.ai` is **not** sent to `https://other.example.com`; plaintext `http://evil.example.com` is blocked (`INSECURE_API_URL`) while `http://localhost:3000` is allowed.
- Security regression: `GITHUB_TOKEN` env var is ignored and `gh auth token` is never invoked; `prism submit` uses `Authorization: Bearer prism_cli_v1...` when logged in; `PRISM_TOKEN` overrides stored file; legacy `PRISM_GITHUB_TOKEN` still works with deprecation notice.

### 5.4 PII Scrubber Tests — `src/tests/piiScrubber.test.js`
- Verifies `prism_cli_v1.<payload>.<sig>` is redacted to `[REDACTED_SECRET]` in `scrubTextPii`, `scrubObjectPii`, `scrubBundlePii`, and CLI `issueReport` diagnostics.

### 5.5 Full Verification Gate
1. `npm run build:cli` (rebuilds `skills/prism-results/scripts/prism.mjs` and verifies `prism.mjs` works standalone via `node skills/prism-results/scripts/prism.mjs --help` and `login --help`).
2. `npm test` (entire Vitest suite across backend, CLI, PII scrubber, and Web UI submission tests).
3. `npm run type-check` (`tsc --noEmit`).
4. `npm run lint` (`eslint .`).
5. `npm run build` (`vite build`).
6. Live end-to-end smoke test spinning up the Express routers with a local mock GitHub HTTP server and running the compiled `skills/prism-results/scripts/prism.mjs` binary through `login` → `whoami` → `submit` → `logout`.
