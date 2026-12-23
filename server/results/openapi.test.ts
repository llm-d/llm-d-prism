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

import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import type { Request, Response } from 'express';

vi.mock('../oauth.ts', () => ({
    validateGitHubToken: vi.fn(),
}));

vi.mock('../iam.ts', () => ({
    isPlaygroundMode: vi.fn(() => false),
}));

import { resultsRouter } from './index.ts';
import {
    OPENAPI_MARKDOWN_PATH,
    OPENAPI_ROUTE_ALIASES,
    OPENAPI_SPEC_PATH,
    buildResultsOpenApiSpec,
    serializeResultsApiMarkdown,
    serializeResultsOpenApiSpec,
} from './openapi.ts';

function expressPathToOpenApi(routePath: string): string {
    return routePath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function getMountedRouterOperations(): Set<string> {
    const ops = new Set<string>();
    const stack = (resultsRouter as unknown as {
        stack: Array<{ route?: { path: string | string[]; methods: Record<string, boolean> } }>;
    }).stack;

    for (const layer of stack) {
        if (!layer.route) continue;
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
            const openApiPath = expressPathToOpenApi(p);
            for (const [method, enabled] of Object.entries(layer.route.methods)) {
                if (enabled && method !== '_all') {
                    ops.add(`${method.toUpperCase()} ${openApiPath}`);
                }
            }
        }
    }
    return ops;
}

function getDocumentedOperations(spec: Record<string, unknown>): Set<string> {
    const ops = new Set<string>();
    const paths = (spec.paths || {}) as Record<string, Record<string, unknown>>;
    const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
    for (const [p, item] of Object.entries(paths)) {
        for (const method of Object.keys(item)) {
            if (httpMethods.has(method.toLowerCase())) {
                ops.add(`${method.toUpperCase()} ${p}`);
            }
        }
    }
    return ops;
}

function dispatchGet(url: string) {
    const headers: Record<string, string> = {};
    const res = {
        statusCode: 200,
        body: null as unknown,
        setHeader(name: string, value: string) {
            headers[name.toLowerCase()] = value;
            return this;
        },
        getHeader(name: string) {
            return headers[name.toLowerCase()];
        },
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        json(payload: unknown) {
            this.body = payload;
            return this;
        },
        send(payload: unknown) {
            this.body = payload;
            return this;
        },
    };
    const req = {
        method: 'GET',
        url,
        originalUrl: url,
        headers: { host: 'prism.llm-d.ai' },
        get: (name: string) => (name.toLowerCase() === 'host' ? 'prism.llm-d.ai' : undefined),
    };
    resultsRouter.handle(req as unknown as Request, res as unknown as Response, () => {});
    return res;
}

describe('Results Store OpenAPI specification', () => {
    it('keeps committed server/results/openapi.json and docs/results-api.md in sync with generator output', () => {
        expect(fs.existsSync(OPENAPI_SPEC_PATH)).toBe(true);
        expect(fs.readFileSync(OPENAPI_SPEC_PATH, 'utf8'), 'Run `npm run generate:openapi` to refresh server/results/openapi.json').toBe(serializeResultsOpenApiSpec());

        expect(fs.existsSync(OPENAPI_MARKDOWN_PATH)).toBe(true);
        const committedMd = fs.readFileSync(OPENAPI_MARKDOWN_PATH, 'utf8');
        expect(committedMd, 'Run `npm run generate:openapi` to refresh docs/results-api.md').toBe(serializeResultsApiMarkdown());
        expect(committedMd).toContain('Do not edit by hand.');
        expect(committedMd).toContain('#### POST `/api/results`');
    });

    it('emits an OpenAPI 3.1.0 v0 document with auth schemes and typed accelerator_count', () => {
        const spec = buildResultsOpenApiSpec() as {
            openapi: string;
            info: { version: string; description: string };
            components: {
                securitySchemes: Record<string, unknown>;
                schemas: {
                    PrismResultPayload: {
                        properties: {
                            hardware: {
                                properties: {
                                    accelerator_count: { type?: string; minimum?: number; description?: string };
                                };
                            };
                        };
                    };
                };
            };
        };

        expect(spec.openapi).toBe('3.1.0');
        expect(spec.info.version.startsWith('0.')).toBe(true);
        expect(spec.info.description).toContain('v0');
        expect(spec.components.securitySchemes).toHaveProperty('prismCliBearer');
        expect(spec.components.securitySchemes).toHaveProperty('githubToken');

        const acc = spec.components.schemas.PrismResultPayload.properties.hardware.properties.accelerator_count;
        expect(acc.type).toBe('number');
        expect(acc.minimum).toBe(1);
        expect(acc.description).toBeTruthy();

        const refs: string[] = [];
        const collectRefs = (node: unknown) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                node.forEach(collectRefs);
                return;
            }
            for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
                if (k === '$ref' && typeof v === 'string') refs.push(v);
                else collectRefs(v);
            }
        };
        collectRefs(spec);
        const defined = new Set(Object.keys(spec.components.schemas));
        const unresolved = refs.filter((ref) => !ref.startsWith('#/components/schemas/') || !defined.has(ref.slice('#/components/schemas/'.length)));
        expect(unresolved).toEqual([]);
    });

    it('covers every route mounted on resultsRouter without undocumented routes or stale aliases', () => {
        const mounted = getMountedRouterOperations();
        const documented = getDocumentedOperations(buildResultsOpenApiSpec());

        const missingFromSpec = [...mounted].filter(
            (op) => !documented.has(op) && !(op in OPENAPI_ROUTE_ALIASES)
        );
        expect(missingFromSpec, 'Document new resultsRouter routes in server/results/openapi.ts').toEqual([]);

        const ghostDocumented = [...documented].filter((op) => !mounted.has(op));
        expect(ghostDocumented, 'Remove OpenAPI operations no longer mounted on resultsRouter').toEqual([]);

        for (const [alias, canonical] of Object.entries(OPENAPI_ROUTE_ALIASES)) {
            expect(mounted.has(alias), `Alias ${alias} is no longer mounted on resultsRouter`).toBe(true);
            expect(documented.has(canonical), `Alias ${alias} points to undocumented route ${canonical}`).toBe(true);
        }
    });

    it('serves the OpenAPI document at /openapi.json and /api/results/openapi.json before /api/results/:runId', () => {
        for (const route of ['/openapi.json', '/api/results/openapi.json']) {
            const res = dispatchGet(route);
            expect(res.statusCode).toBe(200);
            expect(res.getHeader('content-type')).toContain('application/json');
            expect(res.getHeader('cache-control')).toBe('public, max-age=300');
            const parsed = JSON.parse(String(res.body));
            expect(parsed.openapi).toBe('3.1.0');
            expect(parsed.paths).toHaveProperty('/api/results');
        }
    });
});
