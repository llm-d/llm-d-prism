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

import { z } from 'zod';

// Schema and field descriptions live in .describe() so they flow directly into
// server/results/openapi.json and docs/results-api.md without duplicate JSDoc.

export const AcceleratorCountSchema = z.preprocess(
    (val) => (val === null || val === undefined || val === '' ? null : Number(val)),
    z.custom<number>((val) => typeof val === 'number' && !isNaN(val) && val >= 1, {
        message: "Missing accelerator chip count."
    })
).describe('Total count of accelerator chips used (must be at least 1).');

export const PrismStageEntrySchema = z.object({
    run_id: z.string().uuid().describe('Unique UUIDv4 for the stage. Regenerated server-side on submit.'),
    run_description: z.string().optional().describe('Human-friendly run label matching the parent run.'),
    filename: z.string().describe('Original filename of the benchmark stage report.'),
    prism_stage_index: z.number().int().nonnegative().optional().describe('Sequential zero-based stage index within the run bundle.'),
    raw_report: z.record(z.string(), z.unknown()).describe('Parsed Benchmark Report v0.2 object (treated as partial; see upstream BR v0.2 schema).'),
}).describe('Individual benchmark stage entry nested inside a run bundle.');

export const PrismSubmissionStateSchema = z.enum([
    'staged',
    'submitted_pending_processing',
    'unlisted',
    'submitted_pending_review',
    'changes_requested',
    'public',
    'promoted',
    'rejected',
]).describe('Lifecycle state of a benchmark submission.');

export const ForkDetailSchema = z.object({
    original_run_id: z.string().describe('UUID of the source benchmark run that was forked.'),
    original_run_label: z.string().describe('Label or description of the source benchmark run.'),
    original_author: z.union([
        z.object({
            username: z.string(),
            name: z.string().optional(),
            email: z.string().optional(),
            playground: z.boolean().optional(),
        }).passthrough(),
        z.string(),
    ]).nullable().optional().describe('Original author or submitter of the source benchmark.'),
    source_bucket: z.string().describe('Source storage bucket or prefix of the original benchmark.'),
    forked_at: z.string().describe('ISO 8601 timestamp when the fork was created.'),
}).passthrough().describe('Provenance details for a forked benchmark run.');

export const AgentProvenanceSchema = z.object({
    agent_name: z.string().optional().describe('Identifier of the agent or CLI tool that packaged the submission.'),
    tool_version: z.string().optional().describe('CLI or skill version used to submit.'),
    harness: z.string().optional().describe('Benchmark harness name if reported.'),
    harness_version: z.string().optional().describe('Benchmark harness version if reported.'),
    commit_sha: z.string().optional().describe('Git commit SHA of the benchmark harness or workload repository.'),
    job_url: z.string().optional().describe('CI or cluster job URL or capsule identifier.'),
}).passthrough().describe('Provenance metadata describing the agent or CLI that packaged and submitted a run.');

export const DcoSignoffSchema = z.object({
    signed_off_by: z.string().min(3).describe('Full "Name <email@domain>" DCO 1.1 sign-off line.'),
    signed_at: z.string().describe('ISO 8601 timestamp when sign-off was asserted.'),
    source: z.enum(['cli-flag', 'experiment-manifest', 'web-wizard']).optional().describe('How the sign-off was provided.'),
}).describe('Developer Certificate of Origin (DCO 1.1) sign-off record.');

export const PiiScrubSummarySchema = z.object({
    scrubbed: z.boolean().describe('Whether automated PII scrubbing ran on the bundle before upload.'),
    scrubbed_at: z.string().describe('ISO 8601 timestamp when PII scrubbing ran.'),
    total_redactions: z.number().int().nonnegative().describe('Total redactions applied across stages, manifests, and metadata.'),
    categories: z.record(z.string(), z.number()).optional().describe('Redaction counts keyed by category.'),
}).describe('Summary of pre-upload PII and sensitive data scrubbing.');

export const PrismResultPayloadSchema = z.object({
    runId: z.string().uuid().describe('Unique UUIDv4 for the run. Regenerated server-side on submit.'),
    runLabel: z.string().min(1, "Missing benchmark run name.").describe('Human-readable label for the run.'),
    model_name: z.string()
        .min(1, "Missing model name.")
        .refine(val => val !== 'Unknown', { message: "Model name cannot be 'Unknown'" })
        .describe('Canonical name of the evaluated model. Must not be "Unknown".'),
    hardware: z.object({
        hardware_name: z.string()
            .min(1, "Missing hardware specification.")
            .refine(val => val !== 'Unknown' && val !== 'Unknown Hardware', { message: "Hardware specification cannot be 'Unknown'" })
            .describe('Normalized accelerator name (for example "H100" or "TPU v6e"). Must not be "Unknown" or "Unknown Hardware".'),
        accelerator_count: AcceleratorCountSchema,
    }).describe('Accelerator hardware metadata for the run.'),
    format: z.literal("brv02").describe('Upload schema format identifier. Must be "brv02".'),
    forked_from: z.union([
        ForkDetailSchema,
        z.array(ForkDetailSchema)
    ]).nullable().optional().describe('Single ForkDetail or array of ForkDetails for forked or coalesced runs.'),
    forked: z.boolean().optional().describe('Whether this run was forked from an existing run.'),
    github_author: z.object({
        username: z.string().describe('GitHub username of the contributor.'),
        playground: z.boolean().optional().describe('Whether the submission was created in Playground Mode.'),
    }).nullable().optional().describe('Author metadata populated server-side from the authenticated caller.'),
    submitted_at: z.string().datetime().nullable().optional().describe('ISO 8601 submission timestamp set server-side.'),
    well_lit_path: z.string().nullable().optional().describe('Well-Lit Path classification (for example "optimized-baseline").'),
    tags: z.array(z.string()).nullable().optional().describe('Free-form keywords used to group and filter runs.'),
    inference_tool: z.string().nullable().optional().describe('Primary inference engine name (for example "vllm" or "sglang").'),
    inference_tool_version: z.string().nullable().optional().describe('Version of the primary inference engine.'),
    benchmark_harness: z.string().nullable().optional().describe('Load generator or benchmark harness name.'),
    benchmark_harness_version: z.string().nullable().optional().describe('Version of the benchmark harness.'),
    other_tools: z.record(z.string(), z.string()).nullable().optional().describe('Secondary tools mapped to their versions.'),
    manifests: z.record(z.string(), z.string()).nullable().optional().describe('Deployment manifest names mapped to URLs or embedded contents.'),
    evidence: z.record(z.string(), z.string()).nullable().optional().describe('Verification logs or evidence mapped to URLs or embedded contents.'),
    run_metadata: z.record(z.string(), z.unknown()).nullable().optional().describe('Raw parsed dictionary harvested from run_metadata.yaml if present.'),
    metadata: z.record(z.string(), z.unknown()).nullable().optional().describe('Custom JSON metadata dictionary.'),
    feedback: z.string().nullable().optional().describe('Reviewer feedback for rejection or change requests.'),
    requested_reviewers: z.array(z.string()).nullable().optional().describe('GitHub usernames requested to review this submission.'),
    experiment_id: z.string().min(1).max(128).nullable().optional().describe('Shared campaign or experiment identifier grouping multi-arm runs.'),
    experiment_label: z.string().min(1).max(256).nullable().optional().describe('Human-readable campaign or experiment label.'),
    baseline_run_id: z.string().uuid().nullable().optional().describe('UUID of the baseline run within a multi-arm campaign.'),
    dco_signoff: DcoSignoffSchema.nullable().optional().describe('DCO 1.1 sign-off metadata.'),
    agent_provenance: AgentProvenanceSchema.nullable().optional().describe('Provenance metadata when submitted by an agent or CLI.'),
    pii_scrub_summary: PiiScrubSummarySchema.nullable().optional().describe('Summary of pre-upload PII scrubbing.'),
    review: z.object({
        reviewer: z.string().optional(),
        reviewedAt: z.string().datetime().optional(),
        feedback: z.string().nullable().optional(),
        history: z.array(z.object({
            status: z.string(),
            changedAt: z.string().datetime(),
            by: z.string(),
            feedback: z.string().nullable().optional(),
        })).optional(),
    }).nullable().optional().describe('Review metadata and lifecycle transition history.'),
    entries: z.array(PrismStageEntrySchema).nonempty().describe('Non-empty list of stage-level benchmark entries.'),
}).describe('Current internal v0 benchmark run bundle payload validated by validatePrismUploadStructure.');

const ContextValueSchema = z.object({ value: z.string() });

/**
 * Describes the custom object contexts attached to a benchmark result file on Google Cloud Storage.
 */
export const PrismResultContextSchema = z.object({
    submission_state: ContextValueSchema,
    github_user: ContextValueSchema,
    run_id: ContextValueSchema,
    hardware_name: ContextValueSchema,
    accelerator_count: ContextValueSchema.optional(),
    model_name: ContextValueSchema,
    run_label: ContextValueSchema,
    feedback: ContextValueSchema.optional(),
    requested_reviewers: ContextValueSchema.optional(),
    well_lit_path: ContextValueSchema.optional(),
    playground_submitted: ContextValueSchema.optional(),
    forked: ContextValueSchema.optional(),
    experiment_id: ContextValueSchema.optional(),
    experiment_label: ContextValueSchema.optional(),
    baseline_run_id: ContextValueSchema.optional(),
}).describe('Custom object context metadata stored alongside a run object on GCS.');

export const ResultsSubmitTargetStateSchema = z.enum([
    'unlisted',
    'submitted_pending_review',
    'public',
    'promoted',
]).describe('Desired visibility state after submission validation. `public` and `promoted` require admin role or Playground Mode.');

export const ReviewDecisionStateSchema = z.enum([
    'public',
    'promoted',
    'rejected',
    'changes_requested',
]).describe('Allowed review decision status.');

export const StorageErrorBodySchema = z.object({
    error: z.string().describe('Human-readable error message.'),
    code: z.literal('storage_access_denied').optional().describe('Present when server credentials cannot access the backing bucket.'),
    bucket: z.string().optional().describe('Backing bucket name when reporting a storage access error.'),
    permission: z.string().optional().describe('Missing storage permission when reporting a storage access error.'),
    details: z.string().optional().describe('Additional error detail string.'),
}).describe('Error response body returned on storage failures.');

export const ApiErrorResponseSchema = z.object({
    error: z.string().describe('Human-readable error message.'),
    details: z.unknown().optional().describe('Validation error list or diagnostic details.'),
    warnings: z.unknown().optional().describe('Non-fatal validation warnings when applicable.'),
    state: PrismSubmissionStateSchema.optional().describe('Submission state when applicable.'),
    code: z.literal('storage_access_denied').optional().describe('Present when server credentials cannot access the backing bucket.'),
    bucket: z.string().optional().describe('Backing bucket name when reporting a storage access error.'),
    permission: z.string().optional().describe('Missing storage permission when reporting a storage access error.'),
}).describe('Standard JSON error response from Results Store endpoints.');

export const ResultsListQuerySchema = z.object({
    limit: z.string().optional().describe('Maximum number of runs to return (integer, default 10, max 100).'),
    pageToken: z.string().optional().describe('Opaque pagination token returned as nextPageToken by a previous list call.'),
    status: PrismSubmissionStateSchema.optional().describe('Filter runs by submission state.'),
    own: z.string().optional().describe('Set to "true" to return only the authenticated caller\'s submissions.'),
    experimentId: z.string().optional().describe('Filter runs by multi-arm campaign or experiment ID.'),
});

export const ResultsListItemSchema = PrismResultPayloadSchema.omit({ entries: true, forked_from: true }).extend({
    state: PrismSubmissionStateSchema.describe('Current submission state loaded from object metadata.'),
    forked_from: z.union([
        ForkDetailSchema,
        z.array(ForkDetailSchema),
        z.boolean(),
    ]).nullable().optional().describe('Fork provenance details or boolean indicator.'),
    revision: z.string().optional().describe('S3 store only: opaque revision tag that changes on every write to the run.'),
}).describe('Summary representation of a run returned in GET /api/results listings (omits entries).');

export const ResultsListResponseSchema = z.object({
    items: z.array(ResultsListItemSchema).describe('Matching benchmark run summaries for the current page.'),
    nextPageToken: z.string().nullable().describe('Cursor token for the next page, or null when no further results exist.'),
}).describe('Paginated list of benchmark run summaries.');

export const ResultsSubmitQuerySchema = z.object({
    targetState: ResultsSubmitTargetStateSchema.optional().describe('Desired visibility state after validation. Defaults to submitted_pending_review.'),
});

export const ResultsSubmitRequestSchema = PrismResultPayloadSchema.extend({
    targetState: ResultsSubmitTargetStateSchema.optional().describe('Optional alternative to the targetState query parameter; stripped before storage.'),
}).describe('Request body for POST /api/results. Client-supplied runId and entries[].run_id are regenerated server-side.');

export const ResultsSubmitResponseSchema = z.object({
    success: z.boolean().describe('Whether the submission succeeded.'),
    runId: z.string().uuid().describe('Server-generated UUIDv4 assigned to the stored run.'),
    oldRunId: z.string().optional().describe('Client-supplied runId sent in the request payload, if any.'),
    state: PrismSubmissionStateSchema.describe('Final submission state after synchronous validation.'),
    message: z.string().describe('Human-readable confirmation message.'),
}).describe('Confirmation response returned when a run is submitted.');

export const ResultsGetResponseSchema = PrismResultPayloadSchema.extend({
    submission_state: PrismSubmissionStateSchema.optional().describe('Current submission state injected from object storage metadata.'),
}).describe('Full benchmark run bundle returned by GET /api/results/{runId}.');

export const PromoteResultsRequestSchema = z.object({
    status: PrismSubmissionStateSchema.optional().describe('Optional target state. Defaults to submitted_pending_review from unlisted or submitted_pending_processing, or submitted_pending_processing from rejected or changes_requested.'),
}).describe('Optional request body for owner-initiated promotion.');

export const PromoteResultsResponseSchema = z.object({
    success: z.boolean().describe('Whether the promotion succeeded.'),
    state: PrismSubmissionStateSchema.optional().describe('Resulting submission state.'),
    message: z.string().optional().describe('Human-readable status message.'),
    updatedData: z.unknown().optional().describe('Updated run payload with appended review history.'),
}).describe('Response returned by POST /api/results/{runId}/promote.');

export const ReviewResultsRequestSchema = z.object({
    status: ReviewDecisionStateSchema,
    feedback: z.string().optional().describe('Optional reviewer feedback recorded on the run.'),
    reviewer: z.string().optional().describe('Optional reviewer display name override; defaults to the authenticated admin username.'),
}).describe('Admin review decision request body.');

export const ReviewResultsResponseSchema = z.object({
    success: z.boolean().describe('Whether the review update succeeded.'),
    state: PrismSubmissionStateSchema.optional().describe('Resulting submission state.'),
    message: z.string().optional().describe('Human-readable status message.'),
    updatedData: z.unknown().optional().describe('Updated run payload including review metadata and history.'),
}).describe('Response returned by POST /api/results/{runId}/review.');

export const DeleteResultsResponseSchema = z.object({
    success: z.boolean().describe('Whether the withdrawal or deletion succeeded.'),
    message: z.string().describe('Human-readable status message.'),
}).describe('Response returned by DELETE /api/results/{runId}.');

export const ExportResultsQuerySchema = z.object({
    format: z.enum(['zip', 'yaml']).optional().describe('Pass "yaml" to download a single BR v0.2 YAML file when the run has exactly one stage; otherwise returns a ZIP archive.'),
});

export const AgentToolingManifestSchema = z.object({
    name: z.literal('prism-results'),
    version: z.string(),
    baseUrl: z.string().url(),
    openapi: z.string().url().describe('URL of the generated v0 OpenAPI 3.1.0 specification.'),
    endpoints: z.object({
        skillMd: z.string().url(),
        cliBundle: z.string().url(),
        exampleManifest: z.string().url(),
        installScript: z.string().url(),
    }),
    auth: z.object({
        method: z.literal('github-device-flow'),
        deviceFlowEnabled: z.boolean(),
        githubClientId: z.string().nullable(),
        configEndpoint: z.string().url(),
        exchangeEndpoint: z.string().url(),
        meEndpoint: z.string().url(),
        revokeEndpoint: z.string().url(),
    }),
    sha256: z.object({
        prismMjs: z.string().nullable(),
    }),
    quickStart: z.object({
        agentPrompt: z.string(),
        zeroCloneCli: z.string(),
        installSkill: z.string(),
    }),
}).describe('Machine-readable discovery manifest for the hosted Prism agent skill, CLI bundle, and OpenAPI spec.');

// TypeScript type inference definitions
export type ForkDetail = z.infer<typeof ForkDetailSchema>;
export type AgentProvenance = z.infer<typeof AgentProvenanceSchema>;
export type DcoSignoff = z.infer<typeof DcoSignoffSchema>;
export type PiiScrubSummary = z.infer<typeof PiiScrubSummarySchema>;
export type PrismStageEntry = z.infer<typeof PrismStageEntrySchema>;
export type PrismSubmissionState = z.infer<typeof PrismSubmissionStateSchema>;
export type PrismResultPayload = z.infer<typeof PrismResultPayloadSchema>;
export type PrismResultContext = z.infer<typeof PrismResultContextSchema>;
export type StorageErrorBody = z.infer<typeof StorageErrorBodySchema>;
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
export type ResultsListQuery = z.infer<typeof ResultsListQuerySchema>;
export type ResultsListItem = z.infer<typeof ResultsListItemSchema>;
export type ListResultsResult = z.infer<typeof ResultsListResponseSchema>;
export type ResultsSubmitQuery = z.infer<typeof ResultsSubmitQuerySchema>;
export type ResultsSubmitRequest = z.infer<typeof ResultsSubmitRequestSchema>;
export type ResultsSubmitResponse = z.infer<typeof ResultsSubmitResponseSchema>;
export type ResultsGetResponse = z.infer<typeof ResultsGetResponseSchema>;
export type PromoteResultsRequest = z.infer<typeof PromoteResultsRequestSchema>;
export type PromoteResultsResponse = z.infer<typeof PromoteResultsResponseSchema>;
export type ReviewResultsRequest = z.infer<typeof ReviewResultsRequestSchema>;
export type ReviewResultsResponse = z.infer<typeof ReviewResultsResponseSchema>;
export type DeleteResultsResponse = z.infer<typeof DeleteResultsResponseSchema>;
export type ExportResultsQuery = z.infer<typeof ExportResultsQuerySchema>;
