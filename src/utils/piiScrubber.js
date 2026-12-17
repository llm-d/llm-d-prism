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

/**
 * Isomorphic PII and Sensitive Data Scrubber for Prism Results Store bundles.
 *
 * Redacts API/cloud/HF/GitHub tokens, PEM private keys, user home directory paths,
 * corporate/internal hostnames, RFC1918 private IPv4 addresses, and email addresses
 * across raw text, nested JSON/YAML objects, and base64-encoded Data-URI manifests.
 */

const EXPLICIT_SENSITIVE_KEY_PATTERN =
    /(?:^|_|-)(?:secret|password|passwd|api_key|apikey|access_key|private_key|credentials|authorization|cookie|hf_token|access_token|refresh_token|client_secret|secret_key|auth_token|bearer_token|aws_secret_access_key|openai_api_key|github_token|gitlab_token|id_token|session_token|oauth_token|prism_token|prism_github_token|device_code)(?:$|_|-)/i;

const GENERIC_TOKEN_KEY_PATTERN = /(?:^|_|-)(?:token)(?:$|_|-)/i;

const NON_SECRET_TOKEN_METRIC_PATTERN =
    /(?:^|_|-)(?:input|output|total|max|min|prompt|completion|per|num|count|izer|rate|mean|p50|p90|p99|time|latency|throughput|first|inter|cached|reasoning)(?:$|_|-)|tokenizer|tokens/i;

function isSensitivePropertyKey(key) {
    if (!key || typeof key !== 'string') return false;
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    if (EXPLICIT_SENSITIVE_KEY_PATTERN.test(normalized)) {
        return true;
    }
    if (GENERIC_TOKEN_KEY_PATTERN.test(normalized) && !NON_SECRET_TOKEN_METRIC_PATTERN.test(normalized)) {
        return true;
    }
    return false;
}

const REDACTION_MARKER_PATTERN = /^\[REDACTED_(?:SECRET|PRIVATE_KEY)\]$/;

function isRedactedOrEmpty(value) {
    const trimmed = value.trim();
    return trimmed === '' || REDACTION_MARKER_PATTERN.test(trimmed);
}

/** Unquoted YAML / JSON null (`null`, `~`): nothing to redact, and an unquoted marker would break JSON.parse. */
function isPlainNull(scalar) {
    return !scalar.quote && /^(?:null|Null|NULL|~)$/.test(scalar.value.trim());
}

/**
 * Reads one YAML / JSON scalar starting at `start`: double-quoted (backslash escapes),
 * single-quoted ('' escapes, may span lines) or plain (up to a stop char, end of line or ` #` comment).
 */
function readScalar(text, start, stopChars = '') {
    const quote = text[start];
    if (quote === '"' || quote === "'") {
        let i = start + 1;
        while (i < text.length) {
            if (quote === '"' && text[i] === '\\') {
                i += 2;
                continue;
            }
            if (text[i] === quote) {
                if (quote === "'" && text[i + 1] === "'") {
                    i += 2;
                    continue;
                }
                return { start, end: i + 1, value: text.slice(start + 1, i), quote };
            }
            i += 1;
        }
        return { start, end: text.length, value: text.slice(start + 1), quote };
    }
    let i = start;
    while (
        i < text.length &&
        text[i] !== '\n' &&
        text[i] !== '\r' &&
        !stopChars.includes(text[i]) &&
        !(text[i] === '#' && i > start && /\s/.test(text[i - 1]))
    ) {
        i += 1;
    }
    let end = i;
    while (end > start && /[ \t]/.test(text[end - 1])) end -= 1;
    return { start, end, value: text.slice(start, end), quote: '' };
}

function skipInlineSpace(text, pos) {
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
    return pos;
}

const YAML_LINE_LEAD = /^([ \t]*)(-[ \t]+)?/;
const YAML_ENV_KEY = /^([ \t]*)(-[ \t]+)?(["']?)(name|value)\3[ \t]*:(?=[ \t\r]|$)/;

function yamlLineShape(line) {
    const m = YAML_LINE_LEAD.exec(line);
    const lead = m[1].length;
    const body = line.slice(m[0].length).replace(/\r$/, '');
    return {
        lead,
        keyCol: lead + (m[2] ? m[2].length : 0),
        hasDash: Boolean(m[2]),
        skip: body.trim() === '' || (!m[2] && body.trimStart().startsWith('#')),
    };
}

/** Index after the last non-blank line indented deeper than `col`, starting at `from`. */
function yamlContinuationEnd(lines, from, col) {
    let end = from;
    for (let j = from; j < lines.length; j += 1) {
        const shape = yamlLineShape(lines[j]);
        if (shape.skip && lines[j].trim() === '') continue;
        if (shape.lead <= col) break;
        end = j + 1;
    }
    return end;
}

/**
 * Redacts the `value:` sibling of a block-style YAML `name:` key whose name is a secret,
 * whatever the key order, inline comments, quoting or block-scalar style. Returns lines removed.
 */
function redactYamlEnvValue(lines, valueIdx, col, record) {
    const line = lines[valueIdx];
    const cr = line.endsWith('\r') ? '\r' : '';
    const m = YAML_ENV_KEY.exec(line);
    const pos = skipInlineSpace(line, m[0].length);
    const rest = line.slice(pos).replace(/\r$/, '');

    if (rest === '' || rest.startsWith('#') || /^[|>][-+0-9]*[ \t]*(?:#.*)?$/.test(rest)) {
        // Block scalar (`|`, `|-`, `>` ...) or a value on the following indented lines.
        const end = yamlContinuationEnd(lines, valueIdx + 1, col);
        const body = lines.slice(valueIdx + 1, end);
        if (body.length === 0 || isRedactedOrEmpty(body.join('\n'))) return 0;
        const first = body.find((l) => l.trim() !== '');
        const indent = YAML_LINE_LEAD.exec(first)[1];
        record(body.join('\n').trim());
        lines.splice(valueIdx + 1, body.length, `${indent}[REDACTED_SECRET]${cr}`);
        return body.length - 1;
    }

    // Quoted (possibly multi-line) or plain scalar; plain scalars may continue on deeper lines.
    const joined = lines.slice(valueIdx).join('\n');
    const scalar = readScalar(joined, pos);
    if (isRedactedOrEmpty(scalar.value) || isPlainNull(scalar)) return 0;
    let consumed = joined.slice(0, scalar.end).split('\n').length - 1;
    let lastLine = valueIdx + consumed;
    let tail = lines[lastLine].slice(scalar.end - (joined.lastIndexOf('\n', scalar.end - 1) + 1));
    if (!scalar.quote) {
        const end = yamlContinuationEnd(lines, valueIdx + 1, col);
        if (end > valueIdx + 1) {
            lastLine = end - 1;
            consumed = lastLine - valueIdx;
            tail = cr;
        }
    }
    record(scalar.value);
    const replacement = `${line.slice(0, pos)}${scalar.quote}[REDACTED_SECRET]${scalar.quote}${tail}`;
    lines.splice(valueIdx, consumed + 1, replacement);
    return consumed;
}

function redactYamlBlockEnvEntries(text, record) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
        const m = YAML_ENV_KEY.exec(lines[i]);
        if (!m || m[4] !== 'name') continue;
        const nameScalar = readScalar(lines[i], skipInlineSpace(lines[i], m[0].length));
        if (!isSensitivePropertyKey(nameScalar.value)) continue;
        const { keyCol: col, hasDash } = yamlLineShape(lines[i]);

        // Sibling keys of the same mapping: back to the item's `- ` line, forward to the next item.
        let start = i;
        if (!hasDash) {
            for (let j = i - 1; j >= 0; j -= 1) {
                const shape = yamlLineShape(lines[j]);
                if (shape.skip || shape.lead > col) continue;
                if (shape.keyCol !== col) break;
                start = j;
                if (shape.hasDash) break;
            }
        }
        let valueIdx = -1;
        for (let j = start; j < lines.length; j += 1) {
            const shape = yamlLineShape(lines[j]);
            if (j > i && !shape.skip && (shape.lead < col || (shape.hasDash && shape.lead <= col))) break;
            if (j > start && j !== i && shape.hasDash && shape.keyCol === col) break;
            if (shape.keyCol !== col || shape.skip) continue;
            const km = YAML_ENV_KEY.exec(lines[j]);
            if (km && km[4] === 'value') {
                valueIdx = j;
                break;
            }
        }
        if (valueIdx < 0) continue;
        const removed = redactYamlEnvValue(lines, valueIdx, col, record);
        if (valueIdx < i) i -= removed;
    }
    return lines.join('\n');
}

/** Redacts `value` in flow mappings / JSON objects (`{name: HF_TOKEN, value: ...}`), in either key order. */
function redactFlowEnvEntry(objText, record) {
    const keyRe = /([{,]\s*)(["']?)(name|value)\2\s*:[ \t]*/g;
    const found = {};
    let m;
    while ((m = keyRe.exec(objText)) !== null) {
        const key = m[3];
        if (found[key]) return objText;
        found[key] = readScalar(objText, m.index + m[0].length, ',}');
        keyRe.lastIndex = Math.max(keyRe.lastIndex, found[key].end);
    }
    const { name, value } = found;
    if (!name || !value || !isSensitivePropertyKey(name.value) || isRedactedOrEmpty(value.value) || isPlainNull(value)) {
        return objText;
    }
    record(value.value);
    return `${objText.slice(0, value.start)}${value.quote}[REDACTED_SECRET]${value.quote}${objText.slice(value.end)}`;
}

function redactSecretEnvEntries(text, record) {
    const afterBlock = redactYamlBlockEnvEntries(text, record);
    return afterBlock.replace(/\{[^{}]*\}/g, (objText) => redactFlowEnvEntry(objText, record));
}

const DEFAULT_ALLOW_EMAIL_PATHS = [
    'dco_signoff',
    'dco_signoff.signed_off_by',
    'github_author',
    'requested_reviewers',
];

function decodeBase64Utf8(base64Str) {
    if (typeof globalThis !== 'undefined' && typeof globalThis.Buffer !== 'undefined') {
        return globalThis.Buffer.from(base64Str, 'base64').toString('utf-8');
    }
    return decodeURIComponent(escape(atob(base64Str)));
}

function encodeBase64Utf8(text) {
    if (typeof globalThis !== 'undefined' && typeof globalThis.Buffer !== 'undefined') {
        return globalThis.Buffer.from(text, 'utf-8').toString('base64');
    }
    return btoa(unescape(encodeURIComponent(text)));
}

function makePreview(matchStr) {
    const s = String(matchStr || '');
    if (s.length <= 8) return '***';
    return `${s.slice(0, 4)}...${s.slice(-2)}`;
}

function isEmailAllowedAtPath(pathStr, allowEmailPaths = DEFAULT_ALLOW_EMAIL_PATHS) {
    if (!pathStr) return false;
    const normalized = pathStr.replace(/\[\d+\]/g, '');
    for (const allowed of allowEmailPaths) {
        if (
            normalized === allowed ||
            normalized.startsWith(`${allowed}.`) ||
            normalized.endsWith(`.${allowed}`) ||
            normalized.includes(`.${allowed}.`)
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Scrubs sensitive secrets and PII from a plain string.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {boolean} [options.allowEmails=false]
 * @returns {{ text: string, findings: Array<{ category: string, matchPreview: string, count: number }> }}
 */
export function scrubTextPii(text, options = {}) {
    if (typeof text !== 'string' || text.length === 0) {
        return { text: typeof text === 'string' ? text : '', findings: [] };
    }

    const { allowEmails = false } = options;
    let current = text;
    const categoryStats = new Map();

    const recordMatch = (category, matchStr) => {
        const existing = categoryStats.get(category);
        if (existing) {
            existing.count += 1;
        } else {
            categoryStats.set(category, {
                category,
                matchPreview: makePreview(matchStr),
                count: 1,
            });
        }
    };

    // 1. Secret rules
    // 1a. PEM private keys
    current = current.replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
        (match) => {
            recordMatch('secret', match);
            return '[REDACTED_PRIVATE_KEY]';
        }
    );

    // 1b. HuggingFace tokens
    current = current.replace(/\bhf_[A-Za-z0-9]{16,}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });

    // 1c. GitHub tokens (classic ghp/gho/ghu/ghs/ghr & fine-grained github_pat_)
    current = current.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });
    current = current.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });

    // 1c-2. Prism CLI tokens (prism_cli_v1.<payload>.<sig>)
    current = current.replace(
        /(?<![A-Za-z0-9])prism_cli_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g,
        (match) => {
            recordMatch('secret', match);
            return '[REDACTED_SECRET]';
        }
    );

    // 1d. GitLab tokens (glpat-)
    current = current.replace(/\bglpat-[A-Za-z0-9\-_]{20,}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });

    // 1e. Google API keys & OAuth tokens
    current = current.replace(/\bAIza[0-9A-Za-z\-_]{35}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });
    current = current.replace(/\bya29\.[0-9A-Za-z\-_]{20,}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });

    // 1f. AWS Access Key IDs
    current = current.replace(/\bAKIA[0-9A-Z]{16}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });

    // 1g. OpenAI / Anthropic / generic sk- tokens
    current = current.replace(/\bsk-[A-Za-z0-9\-_]{20,}\b/g, (match) => {
        recordMatch('secret', match);
        return '[REDACTED_SECRET]';
    });

    // 1h. Bearer tokens in Authorization headers
    current = current.replace(
        /Bearer\s+(?!\[REDACTED_SECRET\])([A-Za-z0-9\-._~+/]+=*)/g,
        (match, tokenPart) => {
            recordMatch('secret', tokenPart);
            return 'Bearer [REDACTED_SECRET]';
        }
    );

    // 1i. Inline key-value secret assignments in YAML / JSON / env / CLI flags
    current = current.replace(
        /((?:HF_TOKEN|GITHUB_TOKEN|PRISM_TOKEN|PRISM_GITHUB_TOKEN|PRISM_CLI_TOKEN_SECRET|GITHUB_CLIENT_SECRET|DEVICE_CODE|API_KEY|SECRET_KEY|ACCESS_TOKEN|PASSWORD|PRIVATE_KEY|AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY)["']?\s*[:=]\s*["']?)([^\s"'\n&,}\]]+)(["']?)/gi,
        (match, prefix, secretVal, suffix) => {
            if (secretVal === '[REDACTED_SECRET]' || secretVal === '[REDACTED_PRIVATE_KEY]') {
                return match;
            }
            recordMatch('secret', secretVal);
            return `${prefix}[REDACTED_SECRET]${suffix}`;
        }
    );

    // 1j. HTTP basic-auth credentials in URLs (run before email redaction so user:pass@host is caught as a secret)
    current = current.replace(
        /(https?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi,
        (match, prefix, secretVal, suffix) => {
            if (secretVal === '[REDACTED_SECRET]') {
                return match;
            }
            recordMatch('secret', secretVal);
            return `${prefix}[REDACTED_SECRET]${suffix}`;
        }
    );

    // 1k. Sensitive URL query parameters (?token=..., &api_key=..., etc.)
    current = current.replace(
        /([?&](?:token|access_token|auth_token|api_key|apikey|secret|key|password|auth|hf_token|client_secret)=)([^&\s"']+)/gi,
        (match, prefix, secretVal) => {
            if (secretVal === '[REDACTED_SECRET]' || secretVal === '[REDACTED_PRIVATE_KEY]') {
                return match;
            }
            recordMatch('secret', secretVal);
            return `${prefix}[REDACTED_SECRET]`;
        }
    );

    // 1l. Kubernetes env entries whose name is a secret (name: HF_TOKEN / value: ...): block YAML in any
    // key order (comments, quoted and block-scalar values) plus flow mappings and JSON objects
    current = redactSecretEnvEntries(current, (secretVal) => recordMatch('secret', secretVal));

    // 2. Home & workspace paths
    current = current.replace(/\/google\/src\/cloud\/[A-Za-z0-9._-]+\//g, (match) => {
        recordMatch('home_path', match);
        return '$WORKSPACE/';
    });
    current = current.replace(/\/Users\/[A-Za-z0-9._-]+\//g, (match) => {
        recordMatch('home_path', match);
        return '$HOME/';
    });
    current = current.replace(/\/home\/[A-Za-z0-9._-]+\//g, (match) => {
        recordMatch('home_path', match);
        return '$HOME/';
    });

    // 5. Email addresses (run before internal_host so user@corp.google.com is redacted as a complete email)
    if (!allowEmails) {
        current = current.replace(
            /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
            (match) => {
                recordMatch('email', match);
                return '[REDACTED_EMAIL]';
            }
        );
    }

    // 3. Internal corporate / cluster hostnames
    current = current.replace(
        /\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:corp\.google\.com|c\.googlers\.com|googleplex\.com|svc\.cluster\.local|pod\.cluster\.local|internal)\b/gi,
        (match) => {
            if (allowEmails) {
                return match;
            }
            recordMatch('internal_host', match);
            return '[REDACTED_INTERNAL_HOST]';
        }
    );

    // 4. RFC1918 Private IPv4 addresses
    // Use lookbehind/lookahead so version strings like v10.0.0.1 or 1.10.0.0.1 aren't matched
    current = current.replace(
        /(?<![0-9A-Za-z.])(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[0-1])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))(?![0-9.])/g,
        (match) => {
            recordMatch('private_ip', match);
            return '[REDACTED_PRIVATE_IP]';
        }
    );

    return {
        text: current,
        findings: Array.from(categoryStats.values()),
    };
}

/**
 * Deep-clones and recursively scrubs an object or array for PII and sensitive secrets.
 *
 * @param {any} obj
 * @param {object} [options]
 * @param {string[]} [options.allowEmailPaths]
 * @param {boolean} [options.allowEmails=false]
 * @returns {{
 *   data: any,
 *   piiReport: {
 *     scrubbed: boolean,
 *     scrubbed_at: string,
 *     scrubbedAt: string,
 *     total_redactions: number,
 *     totalRedactions: number,
 *     categories: Record<string, number>,
 *     findings: Array<{ category: string, path: string, count: number, matchPreview?: string }>
 *   }
 * }}
 */
export function scrubObjectPii(obj, options = {}) {
    const allowEmailPaths = Array.isArray(options.allowEmailPaths)
        ? [...DEFAULT_ALLOW_EMAIL_PATHS, ...options.allowEmailPaths]
        : DEFAULT_ALLOW_EMAIL_PATHS;

    const categories = {};
    const findings = [];
    let totalRedactions = 0;
    const seen = new WeakSet();

    const addFinding = (category, pathStr, count, matchPreview) => {
        if (!count || count <= 0) return;
        totalRedactions += count;
        categories[category] = (categories[category] || 0) + count;
        findings.push({
            category,
            path: pathStr || '$',
            count,
            ...(matchPreview ? { matchPreview } : {}),
        });
    };

    const traverse = (value, currentPath, parentKey = '') => {
        if (value === null || value === undefined) {
            return value;
        }

        if (typeof value === 'string') {
            // Check if parent property key is a sensitive secret key
            if (
                parentKey &&
                isSensitivePropertyKey(parentKey) &&
                value.trim() !== '' &&
                value !== '[REDACTED_SECRET]' &&
                value !== '[REDACTED_PRIVATE_KEY]'
            ) {
                addFinding('secret', currentPath, 1, makePreview(value));
                return '[REDACTED_SECRET]';
            }

            // Check if string is a base64 Data-URI (e.g. data:text/yaml;base64,...)
            if (value.startsWith('data:') && value.includes(';base64,')) {
                const commaIdx = value.indexOf(',');
                if (commaIdx !== -1) {
                    const header = value.slice(0, commaIdx); // e.g., data:text/yaml;base64
                    const rawB64 = value.slice(commaIdx + 1);
                    try {
                        const decoded = decodeBase64Utf8(rawB64);
                        const allowEmailsHere = Boolean(options.allowEmails) || isEmailAllowedAtPath(currentPath, allowEmailPaths);
                        const scrubbedRes = scrubTextPii(decoded, { ...options, allowEmails: allowEmailsHere });
                        if (scrubbedRes.findings.length > 0) {
                            for (const f of scrubbedRes.findings) {
                                addFinding(f.category, currentPath, f.count, f.matchPreview);
                            }
                            const reencoded = encodeBase64Utf8(scrubbedRes.text);
                            return `${header},${reencoded}`;
                        }
                        return value;
                    } catch {
                        // Fall through to normal text scrubbing if invalid base64
                    }
                }
            }

            // Also handle percent-encoded Data-URIs (e.g. data:application/x-yaml;charset=utf-8,...)
            if (value.startsWith('data:') && !value.includes(';base64,')) {
                const commaIdx = value.indexOf(',');
                if (commaIdx !== -1) {
                    const header = value.slice(0, commaIdx);
                    const rawPayload = value.slice(commaIdx + 1);
                    try {
                        const decoded = decodeURIComponent(rawPayload);
                        const allowEmailsHere = Boolean(options.allowEmails) || isEmailAllowedAtPath(currentPath, allowEmailPaths);
                        const scrubbedRes = scrubTextPii(decoded, { ...options, allowEmails: allowEmailsHere });
                        if (scrubbedRes.findings.length > 0) {
                            for (const f of scrubbedRes.findings) {
                                addFinding(f.category, currentPath, f.count, f.matchPreview);
                            }
                            return `${header},${encodeURIComponent(scrubbedRes.text)}`;
                        }
                        return value;
                    } catch {
                        // Fall through
                    }
                }
            }

            const allowEmailsHere = Boolean(options.allowEmails) || isEmailAllowedAtPath(currentPath, allowEmailPaths);
            const scrubbedRes = scrubTextPii(value, { ...options, allowEmails: allowEmailsHere });
            if (scrubbedRes.findings.length > 0) {
                for (const f of scrubbedRes.findings) {
                    addFinding(f.category, currentPath, f.count, f.matchPreview);
                }
            }
            return scrubbedRes.text;
        }

        if (Array.isArray(value)) {
            if (seen.has(value)) {
                return '[Circular]';
            }
            seen.add(value);
            return value.map((item, idx) => {
                const itemPath = currentPath ? `${currentPath}[${idx}]` : `[${idx}]`;
                return traverse(item, itemPath, '');
            });
        }

        if (typeof value === 'object') {
            if (value instanceof Date) {
                return new Date(value.getTime());
            }
            if (value instanceof RegExp) {
                return new RegExp(value.source, value.flags);
            }
            if (seen.has(value)) {
                return '[Circular]';
            }
            seen.add(value);
            // Kubernetes env entry ({ name: 'HF_TOKEN', value: '...' }): the secret sits under the generic `value` key
            const isSecretEnvEntry =
                typeof value.name === 'string' &&
                typeof value.value === 'string' &&
                isSensitivePropertyKey(value.name);
            const out = {};
            for (const [k, v] of Object.entries(value)) {
                if (k === 'pii_scrub_summary') {
                    out[k] = v;
                    continue;
                }
                const nextPath = currentPath ? `${currentPath}.${k}` : k;
                if (
                    k === 'value' &&
                    isSecretEnvEntry &&
                    v.trim() !== '' &&
                    v !== '[REDACTED_SECRET]' &&
                    v !== '[REDACTED_PRIVATE_KEY]'
                ) {
                    addFinding('secret', nextPath, 1, makePreview(v));
                    out[k] = '[REDACTED_SECRET]';
                    continue;
                }
                out[k] = traverse(v, nextPath, k);
            }
            return out;
        }

        return value;
    };

    const scrubbedClone = traverse(obj, '', '');
    const scrubbedAt = new Date().toISOString();

    return {
        data: scrubbedClone,
        piiReport: {
            scrubbed: true,
            scrubbed_at: scrubbedAt,
            scrubbedAt,
            total_redactions: totalRedactions,
            totalRedactions,
            categories,
            findings,
        },
    };
}

/**
 * Scrubs a full Prism Run Bundle payload and attaches `bundle.pii_scrub_summary`.
 *
 * @param {object} bundle
 * @param {object} [options]
 * @returns {{ bundle: object, piiReport: object }}
 */
export function scrubBundlePii(bundle, options = {}) {
    if (!bundle || typeof bundle !== 'object') {
        const now = new Date().toISOString();
        const emptyReport = {
            scrubbed: true,
            scrubbed_at: now,
            scrubbedAt: now,
            total_redactions: 0,
            totalRedactions: 0,
            categories: {},
            findings: [],
        };
        return { bundle, piiReport: emptyReport };
    }

    const { data: scrubbedBundle, piiReport } = scrubObjectPii(bundle, options);
    scrubbedBundle.pii_scrub_summary = {
        scrubbed: true,
        scrubbed_at: piiReport.scrubbed_at,
        total_redactions: piiReport.total_redactions,
        categories: piiReport.categories,
    };

    return {
        bundle: scrubbedBundle,
        piiReport,
    };
}
