# Prism Cloud Benchmark Upload Notes (Background)

> [!NOTE]
>
> **Canonical HTTP contract:** The generated files below are the source of truth
> for the current internal `v0` Results Store endpoints, payloads, lifecycle
> transitions, and auth headers (do not duplicate them here; run
> `npm run generate:openapi` after editing `server/results/api.ts` or
> `server/results/openapi.ts`):
>
> - Human-readable reference: [`docs/results-api.md`](../../../../docs/results-api.md)
> - OpenAPI 3.1.0 JSON: [`server/results/openapi.json`](../../../../server/results/openapi.json) (`GET /openapi.json`, `GET /api/results/openapi.json`)
> - GitHub App setup: [`docs/github-oauth-setup.md`](../../../../docs/github-oauth-setup.md)
> - Non-Results-Store routes: OAuth and CLI Device Flow live in [`server/oauth.ts`](../../../../server/oauth.ts); dashboard and proxy routes (`/api/config`, `/api/regressions`, `/api/giq/*`, `/api/gcs/*`, `/api/local/*`) live in [`server/server.js`](../../../../server/server.js).
>
> Earlier duplicated tables for the payload schema, submission state machine,
> GCS context keys, IAM rules, WIP database notes, and endpoint catalog were
> removed from this file to stop drift with code (they remain in git history).

## 1. Benchmark Report v0.2 Reference & Companion Specs

The `entries[].raw_report` field holds a parsed Benchmark Report v0.2 object.
Rather than duplicating that schema here, refer to the upstream repository:

- **Documentation:** [Benchmark Report README](https://github.com/llm-d/llm-d-benchmark/blob/main/llmdbenchmark/analysis/benchmark_report/README.md)
- **JSON Schema:** [br_v0_2_json_schema.json](https://github.com/llm-d/llm-d-benchmark/blob/main/llmdbenchmark/analysis/benchmark_report/br_v0_2_json_schema.json) (treated as partial on ingestion so missing or incomplete metrics do not fail parsing).
- **Canonical Example:** [br_v0_2_example.yaml](https://github.com/llm-d/llm-d-benchmark/blob/main/llmdbenchmark/analysis/benchmark_report/br_v0_2_example.yaml)

Historical companion specs in this directory:

- [parser_and_data_model.md](parser_and_data_model.md): parsing, grouping, normalization, and fallback enrichment.
- [unit_handling.md](unit_handling.md): latency and throughput unit conversion.
- [auto_log_handling.md](auto_log_handling.md): auto-detection, `data:` URI encoding, and ZIP export unpacking.
- [iam.md](iam.md): allowlist layout and management background.
- [frontend.md](frontend.md): frontend staging and UI notes.

## 2. Imperative Ingestion & Validation Rules

In addition to the Zod schema checks in [`server/results/api.ts`](../../../../server/results/api.ts) (captured in the OpenAPI spec), `validateFormat` and `validatePrismUploadStructure` enforce rules that JSON Schema alone does not express:

- **Format check (`validateFormat`):** accepts files with `version` starting with `0.2`, `schema: "v0.2"`, or top-level `run`, `scenario`, and `metrics` or `results`.
- **Stage consistency (`validatePrismUploadStructure`):** verifies each stage's parsed model and hardware match the root `model_name` and `hardware.hardware_name`, and that `run.uid` matches `entry.run_uid` when present.
- **Metric integrity:** rejects stages with zero or negative performance metrics (such as throughput or end-to-end latency).
- **Client-side enrichment:** when staging a directory, `run_metadata.yaml`, `config.yaml`, and the first valid stage's component stack are used to backfill missing hardware, engine, and tool fields before upload.
- **ID strategy:** `parseReportV02.js` keeps each report's original `run.uid` untouched during parsing; `POST /api/results` does not trust client-supplied IDs and assigns fresh server-side UUIDv4 values for `runId` and every `entries[].run_id`.

## 3. Storage Layout & GCS Listing Notes

For `RESULTS_STORE_BUCKET` and S3-compatible configuration (`RESULTS_STORE_BACKEND=s3`), see the root [README](../../../../README.md).

- **Object pathing:** runs are stored as single JSON files at `<prefix><runId>.v1.json` (default prefix `prism-results-store/`).
- **Metadata contexts (GCS):** submission state and filterable summary fields are stored in GCS custom object contexts (capped at 50 keys per object). Non-ASCII-safe string values are base64url-encoded with a leading `e` prefix (see `encodeContextValue` in [`server/results/gcs.ts`](../../../../server/results/gcs.ts)); the authoritative list of context keys is `PrismResultContextSchema` in [`server/results/api.ts`](../../../../server/results/api.ts).
- **GCS listing workaround:** GCS native object-context filtering does not support combining predicates with logical `AND` or `OR`, so the backend maps a single filter (`own=true` or `status=...`) to GCS query parameters, and the dashboard issues separate list requests when combining a user's own runs with public runs.
