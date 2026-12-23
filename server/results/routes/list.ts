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
import { validateGitHubToken } from '../../oauth.ts';
import { resolveRequestIdentity } from '../../cliAuth.ts';
import { isPlaygroundMode } from '../../iam.ts';
import { listResults, ListResultsResult as ResultsListResponse } from '../gcs.ts';
import { getResultsStoreBucket } from '../../buckets.js';
import { isS3ResultsStore } from '../backend.ts';
import { storageFailure, StorageErrorBody } from '../errors.ts';
import type { ResultsListQuery } from '../api.ts';

export type { ResultsListQuery };

/** GET /api/results. Contract is defined in server/results/openapi.ts (docs/results-api.md). */
export async function listResultsHandler(
    req: Request<Record<string, never>, ResultsListResponse | StorageErrorBody, Record<string, never>, ResultsListQuery>,
    res: Response<ResultsListResponse | StorageErrorBody>
) {
    // 1. Authenticate user
    let username: string | null = null;
    let permission = isPlaygroundMode() ? 'admin' : 'none';

    try {
        const authResult = await resolveRequestIdentity(req, validateGitHubToken, { cached: true });
        if (authResult) {
            username = authResult.username;
            permission = authResult.permission;
        }
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn('[Results API] Invalid session token:', msg);
    }

    if (isPlaygroundMode()) {
        permission = 'admin';
    }

    // 2. Parse pagination options & filters
    const limit = Math.min(parseInt(req.query.limit || '', 10) || 10, 100);
    const pageTokenParam = req.query.pageToken || '';
    const statusFilter = req.query.status || null;
    const ownFilter = req.query.own === 'true';
    const experimentIdParam = req.query.experimentId ? String(req.query.experimentId).trim() : null;

    try {
        const results = await listResults({
            limit,
            pageToken: pageTokenParam,
            statusFilter,
            ownFilter,
            experimentId: experimentIdParam,
            username,
            permission
        });
        res.json(results);
    } catch (error: unknown) {
        // The server's credentials can't list the bucket: 403 with the bucket
        // and permission (configuration, not a crash). Anything else is a 500.
        const bucket = isS3ResultsStore() ? (process.env.RESULTS_STORE_BUCKET || 's3') : getResultsStoreBucket();
        const failure = storageFailure(error, { bucket, action: 'list', fallbackMessage: 'Failed to list results' });
        const errMsg = error instanceof Error ? error.message : String(error);
        if (failure.status === 403) console.warn('[Results List API]', failure.body.error, errMsg);
        else console.error('[Results List API Error]', error);
        res.status(failure.status).json(failure.body);
    }
}
