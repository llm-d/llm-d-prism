---
name: prism-results
description: Package, scrub PII/secrets, preflight-validate, submit/publish, compare, promote, review, and fork LLM inference benchmark runs and multi-arm campaigns in the Prism Results Store using the zero-install prism-results CLI.
---

# Prism Results Store Agent Skill (`prism-results`)

Use this skill whenever an agent or contributor needs to package Benchmark Report v0.2 (`brv02`) or `inference-perf` runs, scrub sensitive environment data/PII, validate metadata offline, submit single runs or multi-arm parameter sweeps (`experiment.yaml`) to the Prism Results Store, or compare runs against a baseline.

## 1. Zero-Install & Zero-Clone CLI Invocation

### Option A: Zero-Clone via Prism HTTP API (Recommended for Remote Clusters / Capsules)
You do **not** need a local git clone of `llm-d-prism`. Any Prism server serves the skill instructions, standalone CLI bundle (`prism.mjs`), reference manifest, and one-line installer directly over HTTP:

```bash
# 1. One-line install into ~/.gemini/skills/prism-results:
curl -fsSL https://prism.llm-d.ai/api/results/agent/install.sh | bash

# 2. Or download only the standalone single-file CLI (~320 KB, Node >= 20, zero npm install) into a user-private 0700 directory:
mkdir -p -m 700 "$HOME/.cache/prism" && curl -fsSL https://prism.llm-d.ai/api/results/agent/prism.mjs -o "$HOME/.cache/prism/prism.mjs" && chmod 700 "$HOME/.cache/prism/prism.mjs"
node "$HOME/.cache/prism/prism.mjs" <command> [flags]
```

| Hosted Endpoint | Description |
| :--- | :--- |
| `GET /llms.txt` | Standard `llms.txt` discovery index for AI agents |
| `GET /openapi.json` (or `/api/results/openapi.json`) | Generated v0 OpenAPI 3.1.0 specification for direct HTTP callers (no Node CLI required) |
| `GET /api/results/agent` (or `/.well-known/agent.json`, `/.well-known/skills/index.json`) | JSON discovery manifest (`openapi`, `endpoints`, `auth`, `sha256.prismMjs`, `quickStart` recipes) |
| `GET /api/results/agent/SKILL.md` (or `/SKILL.md`, `/.well-known/skills/prism-results/SKILL.md`) | Live `SKILL.md` with host-specific zero-clone bootstrap header |
| `GET /api/results/agent/prism.mjs` | Standalone bundled CLI (`X-Prism-CLI-SHA256` integrity header) |
| `GET /api/results/agent/experiment.yaml` | Reference multi-arm `experiment.yaml` manifest |
| `GET /api/results/agent/install.sh` | POSIX/bash installer (`PRISM_SKILL_DIR` override supported) |

### Option B: From a Local Checkout of `llm-d-prism`
Run the standalone bundled CLI directly with Node.js ($\ge 20$, zero `npm install` required):

```bash
node skills/prism-results/scripts/prism.mjs <command> [flags]
```

Or via npm scripts during development:

```bash
npm run prism -- <command> [flags]
```

### Authentication (GitHub OAuth Device Flow & Scoped Prism CLI Tokens)
Prism CLI authenticates via **GitHub OAuth Device Flow (`prism login`)**, exchanging a short-lived GitHub App user token (`ghu_...`) **once** at `POST /api/auth/cli/exchange` for a short-lived, origin-bound **Prism CLI Bearer token** (`Authorization: Bearer prism_cli_v1.<payload>.<sig>`). The GitHub token is immediately discarded server-side, and the scoped Prism token is stored per-origin with `0600` permissions in `~/.config/prism/auth.json` (overridable via `PRISM_AUTH_FILE` or `XDG_CONFIG_HOME`).

- **Non-Blocking 2-Step Agent Login Flow (Recommended for AI Agents)**:
  Because agent shells enforce command timeouts and cannot open a browser on the human's behalf, always split login into two non-blocking commands:
  1. **Start Device Flow** (persists the pending device code in `~/.config/prism/pending-login.json` with `0600` permissions keyed by origin so `device_code` never travels on CLI argv, and returns immediately with `verificationUri`, `userCode`, and `pendingFile`):
     ```bash
     node skills/prism-results/scripts/prism.mjs login --start --json
     ```
  2. **Present `verificationUri` and `userCode` to the human user** and wait for them to confirm they completed authorization in their browser.
  3. **Complete & Exchange** (reads and removes the pending device code from `~/.config/prism/pending-login.json` without passing the device code on CLI argv, polls GitHub, exchanges once for `prism_cli_v1.*`, and saves to `~/.config/prism/auth.json` with `0600` permissions):
     ```bash
     node skills/prism-results/scripts/prism.mjs login --complete --json
     ```
- **Interactive Human Login, Status & Revocation**:
  - `prism login`: Single-command interactive Device Flow (prints URL + code and waits until authorized).
  - `prism whoami --json`: Verifies active identity, role (`user`/`admin`), auth source, and token expiry against `GET /api/auth/cli/me`.
  - `prism logout --json`: Revokes the active token server-side (`POST /api/auth/cli/revoke`) and removes the target origin entry from `~/.config/prism/auth.json`.
- **Credential Precedence & Security Guardrails**:
  1. **`PRISM_TOKEN`**: Recommended for headless CI/automation (`Authorization: Bearer <token>`). For `prism_cli_v1.*` tokens, the CLI verifies the token's `aud` claim against the target `apiUrl` origin before sending and fails closed (`TOKEN_AUDIENCE_MISMATCH`) on mismatch.
  2. **Stored per-origin session**: `~/.config/prism/auth.json` (`0600` permissions, populated by `prism login`, sent as `Authorization: Bearer <token>`).
  3. **`PRISM_GITHUB_TOKEN`** *(deprecated)*: Kept only for backward compatibility with legacy CI scripts (emits a deprecation warning on `stderr`).
  - **`GITHUB_TOKEN` and `gh auth token` are NEVER read, executed, or forwarded.**
  - Auth headers are never sent over plaintext `http://` (except `localhost`/`127.0.0.1`/`[::1]`, unless `--allow-insecure-http` is explicitly passed), automatic HTTP redirects are disabled, and both `prism_cli_v1.*` tokens and `device_code` values are automatically scrubbed to `[REDACTED_SECRET]` by `prism scrub` and in `issueReport` diagnostics.

### Deterministic Exit Codes
Always pass `--json` when invoking `prism` programmatically:
- **`0` (`SUCCESS`)**: Command succeeded.
- **`1` (`RUNTIME_OR_AUTH_ERROR`)**: Missing/expired Prism CLI token (run `prism login`), `403 Forbidden`, or network/API error.
- **`2` (`PREFLIGHT_OR_SIGNOFF_FAILED`)**: Local preflight validation failed, `--strict` PII check found redactions, or mandatory human DCO/contribution sign-off (`--dco-signoff` + `--yes-user-approved`) was not provided. **Zero network writes occurred.**
- **`3` (`PARTIAL_BATCH_FAILURE`)**: Preflight validation passed, but $k < N$ arms in a multi-arm campaign failed during network upload. Inspect `succeededRunIds` and `failedArms`.

---

## 2. Mandatory 5-Stage Agent Workflow

Follow these 5 stages in order whenever packaging or submitting benchmark results:

> **Prerequisite for Raw Harness Outputs (`inference-perf`, `guidellm`, `vllm-benchmark`)**:
> Prism ingests **Benchmark Report v0.2 (`brv02`)** stage files (`benchmark_report_*.yaml` / `.json`). If a directory only contains raw harness outputs (such as `stage_*_lifecycle_metrics.json` from `inference-perf`), convert them to BR v0.2 first using the standalone **`llmd-benchmark-report`** package (Python $\ge 3.11$; published on PyPI and under `benchmark-report/` in [`llm-d/llm-d-benchmark`](https://github.com/llm-d/llm-d-benchmark)):
> ```bash
> pip install llmd-benchmark-report
> benchmark-report <stage_N_lifecycle_metrics.json> <benchmark_report_stage_N.yaml> -w inference-perf -b 0.2
> # Or via Python module:
> python -m llmd_benchmark_report.cli <stage_N_lifecycle_metrics.json> <benchmark_report_stage_N.yaml> -w inference-perf -b 0.2
> ```
> *(Note: Prefer `llmd-benchmark-report` / `llmd_benchmark_report.cli` over the root `llmdbenchmark` package, which requires Python $\ge 3.14$.)*
> If `prism init` is invoked on a directory without BR v0.2 stage reports, it exits with `exitCode: 2` (`error: "NO_BRV02_STAGES_FOUND"`) and prints this conversion command.

### Stage 1: Initialize & Scrub PII (`init` / `scrub`)
Scan the benchmark output directory to auto-discover single-run stage files or multi-arm subdirectories, infer hardware/model/serving-stack metadata from sibling Kubernetes manifests (`deployment.yaml`, `values.yaml`, `config.yaml`, `run_metadata.yaml`), set initial visibility (`--target-state unlisted|submitted_pending_review|public|promoted`), and run automatic PII/secret redaction:

```bash
node skills/prism-results/scripts/prism.mjs init ./benchmark_sweep \
  --experiment-label "Llama-3.1-70B PD Disaggregation Sweep" \
  --target-state unlisted \
  --baseline arm_01_baseline \
  --json
```
*(Tip: For a single-arm run, pass `--label "My Run Label"` and `--dco-signoff "Name <email@domain>"` directly to `prism init` so `experiment.yaml` needs zero manual edits. Run `prism <command> --help` anytime to inspect subcommand flags.)*

Or run standalone PII scrubbing (with `--in-place` to overwrite local files before archiving, or `--strict` to fail with exit code `2` if any secrets/PII were detected):

```bash
node skills/prism-results/scripts/prism.mjs scrub ./benchmark_sweep --json
```

**Always inspect `piiReport`** in the JSON output to verify that:
- `secret`: `prism_cli_v1.*` tokens, `prism_token` and `device_code` keys, `HF_TOKEN`, `GITHUB_TOKEN`, `ghp_*`, `AIza*`, `AKIA*`, `sk-*`, `Bearer` tokens, PEM private keys, and secret-named YAML/env keys are redacted to `[REDACTED_SECRET]`.
- `home_path`: Personal paths (`/Users/<user>/...`, `/home/<user>/...`, `/google/src/cloud/<user>/...`) are normalized to `$HOME/` or `$WORKSPACE/`.
- `internal_host` & `private_ip`: Internal corporate FQDNs (`*.corp.google.com`, `*.c.googlers.com`, `*.internal`, `*.svc.cluster.local`) and RFC1918 private IPs (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`) are redacted.
- `email`: Non-attribution email addresses are redacted to `[REDACTED_EMAIL]`.

### Stage 2: Preflight Validate & Self-Repair (`validate --json`)
Validate all discovered arms offline using the exact server-side schema and stage-consistency validator (`validatePrismUploadStructure({ isUpload: true })`):

```bash
node skills/prism-results/scripts/prism.mjs validate -f ./benchmark_sweep/experiment.yaml --json
```

- If `exitCode === 2` (`error: "PREFLIGHT_VALIDATION_FAILED"`), inspect each arm's `fieldErrors` and `remediation`:
  - Apply `remediation.experimentYamlPatch` to `experiment.yaml` or pass the suggested `remediation.cliFlags` (e.g., `--model "meta-llama/Llama-3.1-70B-Instruct" --hardware "H100" --chips 8`).
  - If a high-QPS saturation stage recorded 100% failed requests, pass `--drop-failed-stages` to exclude 100%-failed stages cleanly.
  - Re-run `validate --json` until `ok: true` (`exitCode === 0`).

### Stage 3: Mandatory Human Sign-Off Gate (CRITICAL RULE — DO NOT SKIP)
> **CRITICAL AGENT RULE**: You MUST NEVER run `prism submit` or `prism promote` with `--yes-user-approved` without first presenting a concise preflight summary to the human user and receiving their explicit approval in the conversation.

Before calling `submit`, present the user with:
1. **Campaign / Run Summary**: Experiment label, total arms, and valid stages per arm.
2. **Resolved Metadata**: `model_name`, `hardware` (`hardware_name` & `accelerator_count`), `inference_tool`, and designated baseline arm.
3. **Target Visibility State**: `unlisted`, `submitted_pending_review`, `public`, or `promoted`.
4. **PII Scrub Report**: `total_redactions` count and breakdown by category (`secret`, `home_path`, `internal_host`, `private_ip`, `email`).
5. **DCO 1.1 Sign-Off Identity**: `Signed-off-by: Name <email@domain>`.

Wait for the human user's explicit confirmation. If `prism submit` is invoked without `--yes-user-approved` in `--json` / non-TTY mode, it will deterministically abort with `exitCode: 2` (`error: "USER_SIGNOFF_REQUIRED"`) and return `preflightSummary` + `piiReport` with zero network calls.

### Stage 4: Submit / Direct-Publish & Compare (`submit` / `compare`)
Once the user explicitly approves, execute `submit`:

```bash
node skills/prism-results/scripts/prism.mjs submit \
  -f ./benchmark_sweep/experiment.yaml \
  --target-state public \
  --dco-signoff "Jane Doe <jane@example.com>" \
  --yes-user-approved \
  --json
```

- **Authentication**: Resolves `PRISM_TOKEN` (audience-checked against target `apiUrl`) $\rightarrow$ per-origin `~/.config/prism/auth.json` (`0600`, from `prism login`) sent as `Authorization: Bearer prism_cli_v1...` (with deprecated `PRISM_GITHUB_TOKEN` kept only for backward compatibility). `GITHUB_TOKEN` and `gh auth token` are **never** read or forwarded. Run `prism whoami --json` to verify your session beforehand, or run the 2-step `prism login --start --json` / `prism login --complete --json` flow if unauthenticated.
- **Two-Pass Baseline Linking**: Uploads the arm marked `is_baseline: true` first, captures its server-assigned `runId`, and sets `baseline_run_id` on all remaining arms in the campaign.
- **Direct-Publish Fallback**: When `--target-state public` (or `--publish`) or `promoted` is requested by an admin user, requests single-pass publishing on `POST /api/results?targetState=public` and automatically chains `POST /api/results/:runId/review` if connected to an older backend.

Next, generate a Markdown comparison table and unified share link across the campaign:

```bash
node skills/prism-results/scripts/prism.mjs compare \
  --experiment-id <experimentId> \
  --baseline <baselineRunId> \
  --slo-ttft-ms 200 \
  --slo-tpot-ms 50 \
  --markdown \
  --json
```

Present the Markdown comparison table and the `shareUrl` (`https://prism.llm-d.ai/?view=results-store&benchmarks=<encoded>&experimentId=...`) to the user.

### Stage 5: Failure Handling & GitHub Issue Recommendation
Whenever any `prism` command returns a non-zero exit code (`exitCode !== 0`) due to an unhandled exception, API failure, or persistent validation error that cannot be auto-remediated:
1. Inspect the returned `issueReport` object (`issueReport.newIssueUrl` and `issueReport.scrubbedDiagnostics`).
2. Present the scrubbed diagnostic block to the user (all secrets, paths, IPs, and emails are automatically redacted).
3. **Explicitly recommend that the user post a GitHub issue** on `llm-d/llm-d-prism` using the pre-populated URL:
   `https://github.com/llm-d/llm-d-prism/issues/new?...`

---

## 3. Command Quick Reference

| Command | Example | Description |
| :--- | :--- | :--- |
| `login` | `prism login --start --json` / `prism login --complete --json` | Authenticate via GitHub OAuth Device Flow (interactive `prism login` or 2-step non-blocking agent flow using `~/.config/prism/pending-login.json`) and save a scoped `prism_cli_v1.*` token (`0600`) to `~/.config/prism/auth.json`. |
| `whoami` | `prism whoami --json` | Inspect active Prism identity, permission level, auth source, and token expiry (`GET /api/auth/cli/me`). |
| `logout` | `prism logout --json` | Revoke the active Prism CLI token server-side (`POST /api/auth/cli/revoke`) and remove the origin's entry from `~/.config/prism/auth.json`. |
| `init <dir>` | `prism init ./runs --target-state unlisted -o ./runs/experiment.yaml --json` | Discover arms, infer metadata, scrub PII, and write `experiment.yaml` (`--label`, `--dco-signoff`). |
| `scrub <dirOrFile>` | `prism scrub ./runs --in-place --strict --json` | Redact secrets/PII across reports, manifests, and configs. |
| `validate [dir]` | `prism validate -f experiment.yaml --drop-failed-stages --json` | Offline 3-tier resolution, PII scrub check, and schema validation. |
| `submit [dir]` | `prism submit -f experiment.yaml --publish --dco-signoff "Name <e@d.com>" --yes-user-approved --json` | Validate, enforce user sign-off gate, upload arms, and emit share link. |
| `list` | `prism list --experiment-id <id> --status public --json` | List runs from `GET /api/results` with server/client filters. |
| `get <runId>` | `prism get <runId> --export-dir ./exported --json` | Fetch full `.v1.json` run bundle (and optionally export stage files). |
| `compare [runIds...]` | `prism compare <id1> <id2> --baseline <id1> --markdown --json` | Compute Throughput, TTFT, TPOT deltas, SLO checks, and Markdown table. |
| `promote [runId]` | `prism promote <runId> --yes-user-approved --json` | Promote owner's run (or `--experiment-id` batch) to `submitted_pending_review`. |
| `review [runId]` | `prism review <runId> --status public --feedback "LGTM" --json` | Admin review decision (`public`, `promoted`, `changes_requested`, `rejected`). |
| `fork <runId>` | `prism fork <runId> --label "Forked Run" -o forked.json --json` | Clone an existing run with `forked_from` lineage metadata. |
