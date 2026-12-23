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

import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import {
    AcceleratorCountSchema,
    AgentProvenanceSchema,
    AgentToolingManifestSchema,
    ApiErrorResponseSchema,
    DcoSignoffSchema,
    DeleteResultsResponseSchema,
    ExportResultsQuerySchema,
    ForkDetailSchema,
    PiiScrubSummarySchema,
    PrismResultPayloadSchema,
    PrismStageEntrySchema,
    PrismSubmissionStateSchema,
    PromoteResultsRequestSchema,
    PromoteResultsResponseSchema,
    ResultsGetResponseSchema,
    ResultsListItemSchema,
    ResultsListQuerySchema,
    ResultsListResponseSchema,
    ResultsSubmitQuerySchema,
    ResultsSubmitRequestSchema,
    ResultsSubmitResponseSchema,
    ResultsSubmitTargetStateSchema,
    ReviewDecisionStateSchema,
    ReviewResultsRequestSchema,
    ReviewResultsResponseSchema,
    StorageErrorBodySchema,
} from './api.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const OPENAPI_SPEC_PATH = path.resolve(__dirname, './openapi.json');
export const OPENAPI_MARKDOWN_PATH = path.resolve(__dirname, '../../docs/results-api.md');
export const OPENAPI_VERSION = '0.1.0';

/**
 * Alias routes mounted on resultsRouter mapped to their canonical OpenAPI operation key.
 * Verified by server/results/openapi.test.ts so no route is skipped without an error.
 */
export const OPENAPI_ROUTE_ALIASES: Record<string, string> = {
    'GET /api/results/agent/skill.md': 'GET /api/results/agent/SKILL.md',
    'GET /SKILL.md': 'GET /api/results/agent/SKILL.md',
    'GET /.well-known/skills/prism-results/SKILL.md': 'GET /api/results/agent/SKILL.md',
    'GET /.well-known/agent.json': 'GET /api/results/agent',
    'GET /.well-known/skills/index.json': 'GET /api/results/agent',
    'GET /api/results/openapi.json': 'GET /openapi.json',
};

const COMPONENT_SCHEMAS: Record<string, z.ZodType> = {
    PrismSubmissionState: PrismSubmissionStateSchema,
    ResultsSubmitTargetState: ResultsSubmitTargetStateSchema,
    ReviewDecisionState: ReviewDecisionStateSchema,
    PrismStageEntry: PrismStageEntrySchema,
    ForkDetail: ForkDetailSchema,
    AgentProvenance: AgentProvenanceSchema,
    DcoSignoff: DcoSignoffSchema,
    PiiScrubSummary: PiiScrubSummarySchema,
    PrismResultPayload: PrismResultPayloadSchema,
    StorageErrorBody: StorageErrorBodySchema,
    ApiErrorResponse: ApiErrorResponseSchema,
    ResultsListItem: ResultsListItemSchema,
    ResultsListResponse: ResultsListResponseSchema,
    ResultsSubmitRequest: ResultsSubmitRequestSchema,
    ResultsSubmitResponse: ResultsSubmitResponseSchema,
    ResultsGetResponse: ResultsGetResponseSchema,
    PromoteResultsRequest: PromoteResultsRequestSchema,
    PromoteResultsResponse: PromoteResultsResponseSchema,
    ReviewResultsRequest: ReviewResultsRequestSchema,
    ReviewResultsResponse: ReviewResultsResponseSchema,
    DeleteResultsResponse: DeleteResultsResponseSchema,
    AgentToolingManifest: AgentToolingManifestSchema,
};

function toComponentSchemas(): Record<string, Record<string, unknown>> {
    const registry = z.registry<{ id: string }>();
    for (const [id, schema] of Object.entries(COMPONENT_SCHEMAS)) {
        registry.add(schema, { id });
    }

    const generated = z.toJSONSchema(registry, {
        target: 'draft-2020-12',
        unrepresentable: 'any',
        uri: (id) => `#/components/schemas/${id}`,
        override: (ctx) => {
            if (ctx.zodSchema === AcceleratorCountSchema) {
                ctx.jsonSchema.type = 'number';
                ctx.jsonSchema.minimum = 1;
                ctx.jsonSchema.description = 'Total count of accelerator chips used (must be at least 1).';
            }
        },
    });

    const schemas: Record<string, Record<string, unknown>> = {};
    for (const [id, raw] of Object.entries(generated.schemas)) {
        const copy = { ...(raw as Record<string, unknown>) };
        delete copy.$schema;
        delete copy.$id;
        schemas[id] = copy;
    }
    return schemas;
}

function queryParamsFromSchema(schema: z.ZodObject<Record<string, z.ZodType>>): Array<Record<string, unknown>> {
    const json = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
        unrepresentable: 'any',
    }) as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
    const required = new Set(json.required || []);
    return Object.entries(json.properties || {}).map(([name, prop]) => {
        const { description, ...propSchema } = prop;
        return {
            name,
            in: 'query',
            required: required.has(name),
            ...(typeof description === 'string' ? { description } : {}),
            schema: propSchema,
        };
    });
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (name: string) => ({ 'application/json': { schema: schemaRef(name) } });
const textResponse = (description: string, mediaType: string) => ({
    description,
    content: { [mediaType]: { schema: { type: 'string' } } },
});
const errorResponse = (description: string, schemaName = 'ApiErrorResponse') => ({
    description,
    content: jsonContent(schemaName),
});

const RUN_ID_PARAM = {
    name: 'runId',
    in: 'path',
    required: true,
    description: 'UUID (v1 to v5) of the benchmark run.',
    schema: { type: 'string', format: 'uuid' },
};

const REQUIRED_AUTH = [{ prismCliBearer: [] }, { githubToken: [] }];
const OPTIONAL_AUTH = [{}, { prismCliBearer: [] }, { githubToken: [] }];

const SPEC_DESCRIPTION = [
    'Current internal v0 HTTP contract for the Prism Results Store, generated from the Zod schemas in `server/results/api.ts`.',
    '',
    'Status: `0.x` (internal/legacy contract). `POST /api/results` accepts Prism\'s `PrismResultPayload` envelope rather than raw Benchmark Report v0.2 files, and this contract may be replaced by a future `/v1` API.',
    '',
    'Notes:',
    '- **Upstream stage reports:** `entries[].raw_report` follows [Benchmark Report v0.2](https://github.com/llm-d/llm-d-benchmark/blob/main/llmdbenchmark/analysis/benchmark_report/README.md) (treated as partial on ingestion). Additional imperative validation rules (such as stage-level model/hardware consistency and positive metric checks) run in `validatePrismUploadStructure`.',
    '- **Authentication:** Pass either `Authorization: Bearer prism_cli_v1...` (minted via GitHub OAuth Device Flow at `POST /api/auth/cli/exchange`) or `X-Prism-Github-Token` (Web UI and deprecated legacy CLI). When `RESULTS_STORE_PLAYGROUND_MODE` is enabled, authentication is bypassed and callers receive admin permissions.',
    '- **Storage backends:** Supported on both Google Cloud Storage (default) and S3-compatible stores (`RESULTS_STORE_BACKEND=s3`).',
].join('\n');

export function buildResultsOpenApiSpec(): Record<string, unknown> {
    return {
        openapi: '3.1.0',
        info: {
            title: 'Prism Results Store API (v0)',
            version: OPENAPI_VERSION,
            description: SPEC_DESCRIPTION,
            license: {
                name: 'Apache-2.0',
                url: 'https://www.apache.org/licenses/LICENSE-2.0',
            },
        },
        servers: [
            { url: 'https://prism.llm-d.ai', description: 'Public Prism instance' },
            { url: 'http://localhost:3000', description: 'Local development server' },
        ],
        tags: [
            { name: 'Results', description: 'Benchmark run CRUD, lifecycle transitions, and BR v0.2 export.' },
            { name: 'Discovery', description: 'Hosted OpenAPI specification, llms.txt, and zero-clone agent skill/CLI artifacts.' },
        ],
        components: {
            securitySchemes: {
                prismCliBearer: {
                    type: 'http',
                    scheme: 'bearer',
                    bearerFormat: 'prism_cli_v1',
                    description: 'Short-lived, origin-bound HMAC-SHA256 Prism CLI token obtained from POST /api/auth/cli/exchange.',
                },
                githubToken: {
                    type: 'apiKey',
                    in: 'header',
                    name: 'X-Prism-Github-Token',
                    description: 'GitHub OAuth user token used by the Web UI and deprecated legacy CLI scripts.',
                },
            },
            schemas: toComponentSchemas(),
        },
        paths: {
            '/api/results': {
                get: {
                    operationId: 'listResults',
                    tags: ['Results'],
                    summary: 'List benchmark runs',
                    description: 'Returns paginated run summaries (without stage `entries`). Admins and Playground Mode callers see all states. Standard users and guests see `public` and `promoted` runs plus their own runs in any state.',
                    security: OPTIONAL_AUTH,
                    parameters: queryParamsFromSchema(ResultsListQuerySchema),
                    responses: {
                        '200': { description: 'Paginated run summaries.', content: jsonContent('ResultsListResponse') },
                        '403': errorResponse('Server credentials lack list permission on the backing bucket.', 'StorageErrorBody'),
                        '500': errorResponse('Failed to list results.', 'StorageErrorBody'),
                        '503': errorResponse('S3 results store is selected but not configured.', 'StorageErrorBody'),
                    },
                },
                post: {
                    operationId: 'submitResult',
                    tags: ['Results'],
                    summary: 'Submit a benchmark run bundle',
                    description: 'Stages, normalizes units, validates synchronously via `validatePrismUploadStructure`, and stores a benchmark run bundle. Requires an allowlisted `user` or `admin` (or Playground Mode). Server-side UUIDv4 values replace client-supplied `runId` and `entries[].run_id`. Setting `targetState` to `public` or `promoted` requires `admin` (or Playground Mode).',
                    security: REQUIRED_AUTH,
                    parameters: queryParamsFromSchema(ResultsSubmitQuerySchema),
                    requestBody: {
                        required: true,
                        content: jsonContent('ResultsSubmitRequest'),
                    },
                    responses: {
                        '201': { description: 'Benchmark run validated and stored.', content: jsonContent('ResultsSubmitResponse') },
                        '400': errorResponse('Missing payload or validation failed; staged upload dropped.'),
                        '401': errorResponse('Missing, invalid, or expired authentication token.'),
                        '403': errorResponse('Caller is not allowlisted, attempted direct publish without admin role, or server lacks bucket write permission.'),
                        '502': errorResponse('Failed to store or process result in the storage backend.'),
                        '503': errorResponse('S3 results store is selected but not configured.'),
                    },
                },
            },
            '/api/results/{runId}': {
                get: {
                    operationId: 'getResult',
                    tags: ['Results'],
                    summary: 'Get a benchmark run bundle',
                    description: 'Returns the full run bundle including stage `entries` and `submission_state` injected from storage metadata. Anyone with the UUID can read `public`, `promoted`, and `unlisted` runs; other states require the owning submitter, an admin, or Playground Mode.',
                    security: OPTIONAL_AUTH,
                    parameters: [RUN_ID_PARAM],
                    responses: {
                        '200': { description: 'Full benchmark run bundle.', content: jsonContent('ResultsGetResponse') },
                        '400': errorResponse('Invalid runId format.', 'StorageErrorBody'),
                        '403': errorResponse('Caller lacks permission to view this run, or server lacks bucket read permission.', 'StorageErrorBody'),
                        '404': errorResponse('Result not found.', 'StorageErrorBody'),
                        '500': errorResponse('Failed to retrieve result details.', 'StorageErrorBody'),
                        '503': errorResponse('S3 results store is selected but not configured.', 'StorageErrorBody'),
                    },
                },
                delete: {
                    operationId: 'deleteResult',
                    tags: ['Results'],
                    summary: 'Withdraw or permanently delete a benchmark run',
                    description: 'Double-delete flow for the owning submitter or an admin (or Playground Mode). Permanently deletes runs already in `unlisted` or `rejected` state; withdraws or unlists all other states back to `unlisted`.',
                    security: REQUIRED_AUTH,
                    parameters: [RUN_ID_PARAM],
                    responses: {
                        '200': { description: 'Run withdrawn to unlisted or permanently deleted.', content: jsonContent('DeleteResultsResponse') },
                        '400': errorResponse('Invalid runId format.'),
                        '401': errorResponse('Missing, invalid, or expired authentication token.'),
                        '403': errorResponse('Caller is neither owner nor admin, or server lacks bucket access.'),
                        '404': errorResponse('Result not found.'),
                        '500': errorResponse('Failed to process deletion.'),
                        '503': errorResponse('S3 results store is selected but not configured.'),
                    },
                },
            },
            '/api/results/{runId}/promote': {
                post: {
                    operationId: 'promoteResult',
                    tags: ['Results'],
                    summary: 'Promote or resubmit a benchmark run (owner only)',
                    description: 'Moves a run upward in its lifecycle: `unlisted` or `submitted_pending_processing` to `submitted_pending_review`, or `rejected`/`changes_requested` to `submitted_pending_processing` (re-running synchronous validation) or `submitted_pending_review`. Restricted to the owning submitter (even admins cannot promote another user\'s run) unless Playground Mode is enabled.',
                    security: REQUIRED_AUTH,
                    parameters: [RUN_ID_PARAM],
                    requestBody: {
                        required: false,
                        content: jsonContent('PromoteResultsRequest'),
                    },
                    responses: {
                        '200': { description: 'Run promoted or resubmitted.', content: jsonContent('PromoteResultsResponse') },
                        '400': errorResponse('Invalid runId, disallowed state transition, or resubmission validation failure.'),
                        '401': errorResponse('Missing, invalid, or expired authentication token.'),
                        '403': errorResponse('Caller is not the owning submitter.'),
                        '404': errorResponse('Result not found.'),
                        '500': errorResponse('Failed to promote submission.'),
                        '503': errorResponse('S3 results store is selected but not configured.'),
                    },
                },
            },
            '/api/results/{runId}/review': {
                post: {
                    operationId: 'reviewResult',
                    tags: ['Results'],
                    summary: 'Record an admin review decision',
                    description: 'Transitions a run to `public`, `promoted`, `rejected`, or `changes_requested` and appends to `review.history`. Restricted to admins (or Playground Mode).',
                    security: REQUIRED_AUTH,
                    parameters: [RUN_ID_PARAM],
                    requestBody: {
                        required: true,
                        content: jsonContent('ReviewResultsRequest'),
                    },
                    responses: {
                        '200': { description: 'Review status updated.', content: jsonContent('ReviewResultsResponse') },
                        '400': errorResponse('Invalid runId, missing status, or unsupported review status.'),
                        '401': errorResponse('Missing, invalid, or expired authentication token.'),
                        '403': errorResponse('Caller is not an admin, or server lacks bucket write permission.'),
                        '404': errorResponse('Result not found.'),
                        '500': errorResponse('Failed to update review status.'),
                        '503': errorResponse('S3 results store is selected but not configured.'),
                    },
                },
            },
            '/api/results/{runId}/export': {
                get: {
                    operationId: 'exportResult',
                    tags: ['Results'],
                    summary: 'Export a run as BR v0.2 YAML or ZIP',
                    description: 'Downloads the run\'s stage reports with run metadata synced back as a ZIP archive, or as a single YAML file when `format=yaml` and the run has exactly one stage. Same visibility rules as `GET /api/results/{runId}`.',
                    security: OPTIONAL_AUTH,
                    parameters: [RUN_ID_PARAM, ...queryParamsFromSchema(ExportResultsQuerySchema)],
                    responses: {
                        '200': {
                            description: 'ZIP archive of BR v0.2 YAML files, or a single YAML file for single-stage runs with `format=yaml`.',
                            content: {
                                'application/zip': { schema: { type: 'string', format: 'binary' } },
                                'application/x-yaml': { schema: { type: 'string' } },
                            },
                        },
                        '400': errorResponse('Invalid runId or run contains no stage entries.'),
                        '403': errorResponse('Caller lacks permission to export this run.'),
                        '404': errorResponse('Result not found.'),
                        '500': errorResponse('Failed to export benchmark run.'),
                        '503': errorResponse('S3 results store is selected but not configured.'),
                    },
                },
            },
            '/api/results/{runId}/entries/{entryIndex}/download': {
                get: {
                    operationId: 'downloadResultEntry',
                    tags: ['Results'],
                    summary: 'Download a single stage entry as BR v0.2 YAML',
                    description: 'Downloads one stage report from a run bundle by zero-based index as a standalone BR v0.2 YAML file. Same visibility rules as `GET /api/results/{runId}`.',
                    security: OPTIONAL_AUTH,
                    parameters: [
                        RUN_ID_PARAM,
                        {
                            name: 'entryIndex',
                            in: 'path',
                            required: true,
                            description: 'Zero-based index into `entries`.',
                            schema: { type: 'integer', minimum: 0 },
                        },
                    ],
                    responses: {
                        '200': textResponse('Standalone BR v0.2 YAML stage report.', 'application/x-yaml'),
                        '400': errorResponse('Invalid runId or entryIndex.'),
                        '403': errorResponse('Caller lacks permission to export this run.'),
                        '404': errorResponse('Result or stage entry index not found.'),
                        '500': errorResponse('Failed to download stage entry.'),
                        '503': errorResponse('S3 results store is selected but not configured.'),
                    },
                },
            },
            '/openapi.json': {
                get: {
                    operationId: 'getOpenApiSpec',
                    tags: ['Discovery'],
                    summary: 'Get the generated v0 OpenAPI specification',
                    description: 'Serves the generated OpenAPI 3.1.0 document for the Results Store API. Also available at `/api/results/openapi.json`.',
                    responses: {
                        '200': {
                            description: 'OpenAPI 3.1.0 JSON document.',
                            content: { 'application/json': { schema: { type: 'object' } } },
                        },
                        '404': errorResponse('Generated OpenAPI spec file not found on server.'),
                        '500': errorResponse('Failed to read OpenAPI spec.'),
                    },
                },
            },
            '/llms.txt': {
                get: {
                    operationId: 'getLlmsTxt',
                    tags: ['Discovery'],
                    summary: 'Get the llms.txt discovery index',
                    responses: {
                        '200': textResponse('Plain-text discovery index.', 'text/plain'),
                        '500': errorResponse('Failed to serve llms.txt.'),
                    },
                },
            },
            '/api/results/agent': {
                get: {
                    operationId: 'getAgentToolingManifest',
                    tags: ['Discovery'],
                    summary: 'Get agent tooling discovery manifest',
                    description: 'Returns URLs for the hosted skill, standalone CLI bundle, OpenAPI spec, and Device Flow auth configuration. Also served at `/.well-known/agent.json` and `/.well-known/skills/index.json`.',
                    responses: {
                        '200': { description: 'Discovery manifest.', content: jsonContent('AgentToolingManifest') },
                        '500': errorResponse('Failed to build agent tooling manifest.'),
                    },
                },
            },
            '/api/results/agent/SKILL.md': {
                get: {
                    operationId: 'getAgentSkillMd',
                    tags: ['Discovery'],
                    summary: 'Get the hosted prism-results SKILL.md',
                    description: 'Also served at `/api/results/agent/skill.md`, `/SKILL.md`, and `/.well-known/skills/prism-results/SKILL.md`.',
                    responses: {
                        '200': textResponse('Markdown skill instructions with host-specific bootstrap block.', 'text/markdown'),
                        '404': errorResponse('Agent SKILL.md not found.'),
                        '500': errorResponse('Failed to serve SKILL.md.'),
                    },
                },
            },
            '/api/results/agent/prism.mjs': {
                get: {
                    operationId: 'getAgentCliBundle',
                    tags: ['Discovery'],
                    summary: 'Download the standalone prism.mjs CLI bundle',
                    responses: {
                        '200': {
                            description: 'Standalone ESM CLI bundle (Node >= 20). Includes `X-Prism-CLI-SHA256` header.',
                            headers: {
                                'X-Prism-CLI-SHA256': {
                                    description: 'Hex-encoded SHA-256 digest of the returned bundle.',
                                    schema: { type: 'string' },
                                },
                            },
                            content: { 'application/javascript': { schema: { type: 'string' } } },
                        },
                        '404': errorResponse('Bundled prism.mjs CLI not found.'),
                        '500': errorResponse('Failed to serve prism.mjs bundle.'),
                    },
                },
            },
            '/api/results/agent/experiment.yaml': {
                get: {
                    operationId: 'getAgentExampleManifest',
                    tags: ['Discovery'],
                    summary: 'Download the example multi-arm experiment.yaml manifest',
                    responses: {
                        '200': textResponse('Reference experiment.yaml template.', 'text/yaml'),
                        '404': errorResponse('Reference experiment.yaml not found.'),
                        '500': errorResponse('Failed to serve reference experiment.yaml.'),
                    },
                },
            },
            '/api/results/agent/install.sh': {
                get: {
                    operationId: 'getAgentInstallScript',
                    tags: ['Discovery'],
                    summary: 'Download the prism-results skill installer script',
                    responses: {
                        '200': textResponse('Bash installer script with embedded SHA-256 verification.', 'text/x-shellscript'),
                        '500': errorResponse('Failed to generate install.sh script.'),
                    },
                },
            },
        },
    };
}

export function serializeResultsOpenApiSpec(): string {
    return `${JSON.stringify(buildResultsOpenApiSpec(), null, 2)}\n`;
}

type JsonSchemaObj = Record<string, unknown>;

const SCHEMA_MD_BASE: Record<string, { base: string; omit?: string[] }> = {
    ResultsSubmitRequest: { base: 'PrismResultPayload' },
    ResultsGetResponse: { base: 'PrismResultPayload' },
    ResultsListItem: { base: 'PrismResultPayload', omit: ['entries'] },
};

const HTTP_METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

function mdCell(value: string | undefined): string {
    return (value || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function ghAnchor(heading: string): string {
    return heading.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');
}

function formatSchemaType(schema: JsonSchemaObj | undefined): string {
    if (!schema) return 'any';
    if (typeof schema.$ref === 'string') {
        const name = schema.$ref.split('/').pop() || schema.$ref;
        return `[${name}](#${ghAnchor(name)})`;
    }
    if ('const' in schema) {
        return `\`${JSON.stringify(schema.const)}\``;
    }
    if (Array.isArray(schema.enum)) {
        return schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(' \\| ');
    }
    if (Array.isArray(schema.anyOf)) {
        return schema.anyOf.map((s) => formatSchemaType(s as JsonSchemaObj)).join(' \\| ');
    }
    if (Array.isArray(schema.oneOf)) {
        return schema.oneOf.map((s) => formatSchemaType(s as JsonSchemaObj)).join(' \\| ');
    }
    const t = schema.type;
    if (t === 'array') {
        const items = formatSchemaType(schema.items as JsonSchemaObj | undefined);
        const suffix = typeof schema.minItems === 'number' && schema.minItems > 0 ? ` (min ${schema.minItems})` : '';
        return `array of ${items}${suffix}`;
    }
    if (t === 'object') {
        if (!schema.properties && schema.additionalProperties && typeof schema.additionalProperties === 'object') {
            const valType = formatSchemaType(schema.additionalProperties as JsonSchemaObj);
            return `map&lt;string, ${valType}&gt;`;
        }
        return 'object';
    }
    if (t === 'string') {
        return typeof schema.format === 'string' ? `string (${schema.format})` : 'string';
    }
    if (t === 'number' || t === 'integer') {
        const bounds: string[] = [];
        if (typeof schema.minimum === 'number' && schema.minimum !== Number.MIN_SAFE_INTEGER) bounds.push(`>= ${schema.minimum}`);
        if (typeof schema.maximum === 'number' && schema.maximum !== Number.MAX_SAFE_INTEGER) bounds.push(`<= ${schema.maximum}`);
        return bounds.length ? `${t} (${bounds.join(', ')})` : t;
    }
    if (typeof t === 'string') return t;
    return 'any';
}

function formatAuth(security: Array<Record<string, unknown>> | undefined): string {
    if (!security || security.length === 0) return 'None';
    const optional = security.some((entry) => Object.keys(entry).length === 0);
    const schemes = [...new Set(security.flatMap((entry) => Object.keys(entry)))];
    if (schemes.length === 0) return 'None';
    return `${optional ? 'Optional' : 'Required'} (${schemes.map((s) => `\`${s}\``).join(' or ')})`;
}

function formatContentSummary(content: Record<string, { schema?: JsonSchemaObj }> | undefined): { mediaTypes: string; schema: string } {
    if (!content) return { mediaTypes: 'none', schema: 'none' };
    const entries = Object.entries(content);
    if (entries.length === 0) return { mediaTypes: 'none', schema: 'none' };
    return {
        mediaTypes: entries.map(([mt]) => `\`${mt}\``).join(', '),
        schema: entries.map(([, val]) => formatSchemaType(val.schema)).join(', '),
    };
}

export function serializeResultsApiMarkdown(): string {
    const spec = buildResultsOpenApiSpec() as {
        openapi: string;
        info: { title: string; version: string; description: string };
        servers: Array<{ url: string; description: string }>;
        tags: Array<{ name: string; description: string }>;
        components: {
            securitySchemes: Record<string, { type: string; scheme?: string; name?: string; in?: string; description?: string }>;
            schemas: Record<string, JsonSchemaObj>;
        };
        paths: Record<string, Record<string, {
            operationId?: string;
            tags?: string[];
            summary?: string;
            description?: string;
            security?: Array<Record<string, unknown>>;
            parameters?: Array<{ name: string; in: string; required?: boolean; description?: string; schema?: JsonSchemaObj }>;
            requestBody?: { required?: boolean; content?: Record<string, { schema?: JsonSchemaObj }> };
            responses: Record<string, { description?: string; content?: Record<string, { schema?: JsonSchemaObj }> }>;
        }>>;
    };

    const lines: string[] = [
        '<!-- Generated by `npm run generate:openapi` from `server/results/openapi.ts` and `server/results/api.ts`. Do not edit by hand. -->',
        '',
        `# ${spec.info.title}`,
        '',
        `OpenAPI \`${spec.openapi}\` | Version \`${spec.info.version}\` | Raw spec: [\`server/results/openapi.json\`](../server/results/openapi.json) (served at \`GET /openapi.json\` and \`GET /api/results/openapi.json\`)`,
        '',
        spec.info.description,
        '',
        '## Authentication',
        '',
    ];

    for (const [name, scheme] of Object.entries(spec.components.securitySchemes)) {
        const location = scheme.type === 'http'
            ? `\`Authorization: ${scheme.scheme === 'bearer' ? 'Bearer <token>' : scheme.scheme}\``
            : `\`${scheme.name}\` (${scheme.in})`;
        lines.push(`- **\`${name}\`** (${location}): ${scheme.description || ''}`);
    }

    const operations: Array<{
        method: string;
        routePath: string;
        tag: string;
        op: (typeof spec.paths)[string][string];
    }> = [];
    for (const [routePath, pathItem] of Object.entries(spec.paths)) {
        for (const method of HTTP_METHOD_ORDER) {
            if (pathItem[method]) {
                const op = pathItem[method];
                operations.push({ method: method.toUpperCase(), routePath, tag: op.tags?.[0] || 'Other', op });
            }
        }
    }

    lines.push(
        '',
        '## Endpoints',
        '',
        '| Method | Path | Auth | Summary |',
        '| :--- | :--- | :--- | :--- |',
    );
    for (const { method, routePath, op } of operations) {
        const heading = `${method} \`${routePath}\``;
        lines.push(`| \`${method}\` | [\`${routePath}\`](#${ghAnchor(heading)}) | ${mdCell(formatAuth(op.security))} | ${mdCell(op.summary)} |`);
    }

    for (const tag of spec.tags) {
        const tagOps = operations.filter((item) => item.tag === tag.name);
        if (tagOps.length === 0) continue;
        lines.push('', `### ${tag.name}`, '', tag.description);
        for (const { method, routePath, op } of tagOps) {
            lines.push('', `#### ${method} \`${routePath}\``, '');
            lines.push(`- **Operation ID:** \`${op.operationId || ''}\``);
            lines.push(`- **Auth:** ${formatAuth(op.security)}`);
            if (op.summary) lines.push(`- **Summary:** ${op.summary}`);
            if (op.description) {
                lines.push('', op.description);
            }
            if (op.parameters && op.parameters.length > 0) {
                lines.push(
                    '',
                    '**Parameters**',
                    '',
                    '| Name | In | Required | Type | Description |',
                    '| :--- | :--- | :--- | :--- | :--- |',
                );
                for (const param of op.parameters) {
                    lines.push(`| \`${param.name}\` | \`${param.in}\` | ${param.required ? 'Yes' : 'No'} | ${formatSchemaType(param.schema)} | ${mdCell(param.description)} |`);
                }
            }
            if (op.requestBody) {
                const body = formatContentSummary(op.requestBody.content);
                lines.push('', `**Request body** (${op.requestBody.required ? 'required' : 'optional'}): ${body.mediaTypes} (${body.schema})`);
            }
            lines.push(
                '',
                '**Responses**',
                '',
                '| Status | Content-Type | Schema | Description |',
                '| :--- | :--- | :--- | :--- |',
            );
            for (const [status, resp] of Object.entries(op.responses)) {
                const body = formatContentSummary(resp.content);
                lines.push(`| \`${status}\` | ${body.mediaTypes} | ${body.schema} | ${mdCell(resp.description)} |`);
            }
        }
    }

    lines.push('', '## Schemas');
    for (const [name, schema] of Object.entries(spec.components.schemas)) {
        lines.push('', `### ${name}`);
        if (typeof schema.description === 'string' && schema.description.trim()) {
            lines.push('', schema.description.trim());
        }
        if (Array.isArray(schema.enum)) {
            lines.push('', `Values: ${schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(', ')}`);
            continue;
        }
        const props = (schema.properties || {}) as Record<string, JsonSchemaObj>;
        const required = new Set((schema.required as string[] | undefined) || []);
        const baseInfo = SCHEMA_MD_BASE[name];
        const baseSchema = baseInfo ? spec.components.schemas[baseInfo.base] : undefined;
        const baseProps = (baseSchema?.properties || {}) as Record<string, JsonSchemaObj>;
        const baseRequired = new Set((baseSchema?.required as string[] | undefined) || []);

        let entries = Object.entries(props);
        if (baseInfo && baseSchema) {
            const omitNote = baseInfo.omit && baseInfo.omit.length > 0
                ? `, omitting ${baseInfo.omit.map((f) => `\`${f}\``).join(', ')}`
                : '';
            lines.push('', `Inherits all fields from [${baseInfo.base}](#${ghAnchor(baseInfo.base)})${omitNote}. Added or overridden fields:`);
            entries = entries.filter(([field, prop]) => {
                if (!(field in baseProps)) return true;
                if (required.has(field) !== baseRequired.has(field)) return true;
                return JSON.stringify(prop) !== JSON.stringify(baseProps[field]);
            });
        }
        if (entries.length === 0) continue;
        lines.push(
            '',
            '| Field | Type | Required | Description |',
            '| :--- | :--- | :--- | :--- |',
        );
        const describeProp = (prop: JsonSchemaObj): string => {
            if (typeof prop.description === 'string' && prop.description.trim()) return prop.description;
            if (typeof prop.$ref === 'string') {
                const refName = prop.$ref.split('/').pop() || '';
                const refDesc = spec.components.schemas[refName]?.description;
                if (typeof refDesc === 'string') return refDesc;
            }
            return '';
        };
        const emitObjectRows = (prefix: string, fieldEntries: Array<[string, JsonSchemaObj]>, reqSet: Set<string>, parentRequired: boolean) => {
            for (const [field, prop] of fieldEntries) {
                const fullName = prefix ? `${prefix}.${field}` : field;
                const isReq = parentRequired && reqSet.has(field);
                lines.push(`| \`${fullName}\` | ${formatSchemaType(prop)} | ${isReq ? 'Yes' : 'No'} | ${mdCell(describeProp(prop))} |`);
                const nested = prop.type === 'object'
                    ? prop
                    : (Array.isArray(prop.anyOf)
                        ? (prop.anyOf.find((s) => (s as JsonSchemaObj).type === 'object' && (s as JsonSchemaObj).properties) as JsonSchemaObj | undefined)
                        : undefined);
                if (nested && nested.properties && typeof nested.properties === 'object' && !prefix.includes('.')) {
                    const nestedProps = Object.entries(nested.properties as Record<string, JsonSchemaObj>);
                    const nestedReq = new Set((nested.required as string[] | undefined) || []);
                    emitObjectRows(fullName, nestedProps, nestedReq, isReq && nested === prop);
                }
            }
        };
        emitObjectRows('', entries, required, true);
    }

    lines.push('');
    return lines.join('\n');
}

/**
 * GET /openapi.json
 * GET /api/results/openapi.json
 * Serves the committed OpenAPI 3.1.0 specification generated from server/results/api.ts.
 */
export function getOpenApiSpecHandler(_req: Request, res: Response) {
    try {
        if (!fs.existsSync(OPENAPI_SPEC_PATH)) {
            return res.status(404).json({ error: 'Generated OpenAPI spec not found on server.' });
        }
        const content = fs.readFileSync(OPENAPI_SPEC_PATH, 'utf8');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.status(200).send(content);
    } catch (error: unknown) {
        const details = error instanceof Error ? error.message : String(error);
        return res.status(500).json({ error: 'Failed to serve OpenAPI spec.', details });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const checkOnly = process.argv.includes('--check');
    const outputs: Array<{ filePath: string; label: string; content: string }> = [
        { filePath: OPENAPI_SPEC_PATH, label: 'server/results/openapi.json', content: serializeResultsOpenApiSpec() },
        { filePath: OPENAPI_MARKDOWN_PATH, label: 'docs/results-api.md', content: serializeResultsApiMarkdown() },
    ];
    if (checkOnly) {
        const stale = outputs.filter(({ filePath, content }) => {
            const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
            return current !== content;
        });
        if (stale.length > 0) {
            console.error(`Out of date: ${stale.map((s) => s.label).join(', ')}. Run: npm run generate:openapi`);
            process.exit(1);
        }
        console.log('Generated OpenAPI spec and Markdown reference are up to date.');
    } else {
        for (const { filePath, content } of outputs) {
            fs.writeFileSync(filePath, content, 'utf8');
            console.log(`Wrote ${filePath}`);
        }
    }
}
