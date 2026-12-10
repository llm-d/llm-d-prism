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

// Deployment topology extraction (aggregated vs. disaggregated, xPyD replica
// splits, and per-role parallelism) shared across BRv0.2 parsing, Results Store
// tooltips, and Benchmark Browser tooltips.

const KNOWN_INFERENCE_TOOLS = new Set([
    'vllm',
    'vllm-tpu',
    'tgi',
    'tensorrt',
    'tensorrt_llm',
    'trt-llm',
    'sglang',
    'ollama',
    'maxtext',
    'jetstream',
]);

const SERVING_ROLES = new Set(['prefill', 'decode', 'aggregate', 'aggregated', 'prefill_decode', 'replica']);

const posInt = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n);
};

export function formatParallelism(par) {
    if (!par || typeof par !== 'object') return '';
    const tp = posInt(par.tp ?? par.tp_size);
    const pp = posInt(par.pp ?? par.pp_size);
    const dp = posInt(par.dp ?? par.dp_local ?? par.dp_size);
    const ep = posInt(par.ep ?? par.ep_size);

    const parts = [];
    if (tp !== null) parts.push(`TP${tp}`);
    if (pp !== null && pp > 1) parts.push(`PP${pp}`);
    if (dp !== null && dp > 1) parts.push(`DP${dp}`);
    if (ep !== null && ep > 1) parts.push(`EP${ep}`);
    return parts.join('·');
}

const uniqueNonEmpty = (values) => {
    const out = [];
    for (const v of values) {
        if (v && !out.includes(v)) out.push(v);
    }
    return out;
};

/**
 * Inspect all inference-serving components in a BRv0.2 `scenario.stack[]`
 * array and derive structured deployment topology metadata plus a concise
 * human-readable summary string.
 *
 * Examples of `summary`:
 *   - "Disaggregated · 2P1D (P: TP4, D: TP8)"
 *   - "Disaggregated · 1P3D (TP4)"
 *   - "Disaggregated · 2P4D (P: TP4·EP8, D: TP4·DP2·EP8)"
 *   - "Aggregated · 4× TP4"
 *   - "Aggregated · TP8"
 *   - "Aggregated"
 */
export function extractStackTopology(stack) {
    if (!Array.isArray(stack) || stack.length === 0) return null;

    const engines = [];
    for (const comp of stack) {
        if (!comp || typeof comp !== 'object') continue;
        const std = comp.standardized || {};
        const kind = String(std.kind || '').trim().toLowerCase();
        const rawRole = String(std.role || '').trim().toLowerCase();
        const tool = String(std.tool || '').trim().toLowerCase();

        const isInference =
            kind === 'inference_engine' ||
            SERVING_ROLES.has(rawRole) ||
            KNOWN_INFERENCE_TOOLS.has(tool);
        if (!isInference) continue;

        let role = 'aggregate';
        if (rawRole === 'prefill') role = 'prefill';
        else if (rawRole === 'decode') role = 'decode';
        else if (rawRole === 'aggregate' || rawRole === 'aggregated' || rawRole === 'prefill_decode' || rawRole === 'replica' || rawRole === '') role = 'aggregate';
        else role = rawRole;

        const explicitReplicas = posInt(std.replicas);
        const parObj = std.accelerator?.parallelism || std.parallelism || {};
        const tp = posInt(parObj.tp ?? parObj.tp_size);
        const pp = posInt(parObj.pp ?? parObj.pp_size);
        const dp = posInt(parObj.dp ?? parObj.dp_local ?? parObj.dp_size);
        const ep = posInt(parObj.ep ?? parObj.ep_size);
        const parallelism = formatParallelism(parObj);

        engines.push({
            role,
            replicas: explicitReplicas ?? 1,
            hasExplicitReplicas: explicitReplicas !== null,
            tp,
            pp,
            dp,
            ep,
            parallelism,
        });
    }

    if (engines.length === 0) return null;

    const prefillComps = engines.filter((e) => e.role === 'prefill');
    const decodeComps = engines.filter((e) => e.role === 'decode');
    const aggComps = engines.filter((e) => e.role === 'aggregate');

    // Disaggregated when prefill is present (either P+D pair or prefill-only).
    if (prefillComps.length > 0) {
        const prefillReplicas = prefillComps.reduce((sum, e) => sum + e.replicas, 0);
        const decodeReplicas = decodeComps.reduce((sum, e) => sum + e.replicas, 0);
        const prefillTp = prefillComps.find((e) => e.tp !== null)?.tp ?? null;
        const decodeTp = decodeComps.find((e) => e.tp !== null)?.tp ?? null;
        const prefillPar = uniqueNonEmpty(prefillComps.map((e) => e.parallelism)).join('+') || null;
        const decodePar = uniqueNonEmpty(decodeComps.map((e) => e.parallelism)).join('+') || null;

        const pdRatio = decodeReplicas > 0 ? `${prefillReplicas}P${decodeReplicas}D` : `${prefillReplicas}P`;
        const pdRatioColon = decodeReplicas > 0 ? `${prefillReplicas}:${decodeReplicas}` : `${prefillReplicas}:0`;

        let parDetail = '';
        if (prefillPar && decodePar) {
            parDetail = prefillPar === decodePar ? ` (${prefillPar})` : ` (P: ${prefillPar}, D: ${decodePar})`;
        } else if (prefillPar) {
            parDetail = decodeReplicas > 0 ? ` (P: ${prefillPar})` : ` (${prefillPar})`;
        } else if (decodePar) {
            parDetail = ` (D: ${decodePar})`;
        }

        const roles = [
            { type: 'prefill', count: prefillReplicas, ...(prefillTp !== null ? { tp: prefillTp } : {}), ...(prefillPar ? { parallelism: prefillPar } : {}) },
        ];
        if (decodeReplicas > 0) {
            roles.push({ type: 'decode', count: decodeReplicas, ...(decodeTp !== null ? { tp: decodeTp } : {}), ...(decodePar ? { parallelism: decodePar } : {}) });
        }

        return {
            mode: 'disaggregated',
            prefillReplicas,
            decodeReplicas,
            totalReplicas: prefillReplicas + decodeReplicas,
            pdRatio,
            pdRatioColon,
            prefillTp,
            decodeTp,
            prefillParallelism: prefillPar,
            decodeParallelism: decodePar,
            tp: decodeTp ?? prefillTp,
            roles,
            summary: `Disaggregated · ${pdRatio}${parDetail}`,
        };
    }

    // Aggregated deployment (standard single-role / non-disaggregated serving).
    if (aggComps.length > 0) {
        const totalReplicas = aggComps.reduce((sum, e) => sum + e.replicas, 0);
        const anyExplicitReplicas = aggComps.some((e) => e.hasExplicitReplicas);
        const firstTp = aggComps.find((e) => e.tp !== null)?.tp ?? null;
        const uniquePars = uniqueNonEmpty(aggComps.map((e) => e.parallelism));

        let detail = '';
        if (aggComps.length > 1 && uniquePars.length > 1) {
            detail = aggComps
                .map((e) => {
                    if (e.parallelism) return e.hasExplicitReplicas ? `${e.replicas}× ${e.parallelism}` : e.parallelism;
                    return e.hasExplicitReplicas ? `${e.replicas} ${e.replicas === 1 ? 'replica' : 'replicas'}` : null;
                })
                .filter(Boolean)
                .join(' + ');
        } else {
            const par = uniquePars[0] || '';
            if (anyExplicitReplicas && par) detail = `${totalReplicas}× ${par}`;
            else if (par) detail = par;
            else if (anyExplicitReplicas) detail = `${totalReplicas} ${totalReplicas === 1 ? 'replica' : 'replicas'}`;
        }

        return {
            mode: 'aggregated',
            replicas: anyExplicitReplicas ? totalReplicas : null,
            totalReplicas,
            tp: firstTp,
            parallelism: uniquePars.join('+') || null,
            roles: [
                {
                    type: 'aggregate',
                    count: totalReplicas,
                    ...(firstTp !== null ? { tp: firstTp } : {}),
                    ...(uniquePars.length ? { parallelism: uniquePars.join('+') } : {}),
                },
            ],
            summary: detail ? `Aggregated · ${detail}` : 'Aggregated',
        };
    }

    // Single decode-only entry (without a prefill entry): keep architecture as
    // 'decode' and only synthesize a concise shape when replicas/parallelism
    // were actually recorded so incomplete single-entry reports aren't mislabelled.
    const totalReplicas = decodeComps.reduce((sum, e) => sum + e.replicas, 0);
    const anyExplicitReplicas = decodeComps.some((e) => e.hasExplicitReplicas);
    const firstTp = decodeComps.find((e) => e.tp !== null)?.tp ?? null;
    const par = uniqueNonEmpty(decodeComps.map((e) => e.parallelism)).join('+') || null;

    let summary = null;
    if (anyExplicitReplicas && par) summary = `${totalReplicas}× ${par}`;
    else if (par) summary = par;
    else if (anyExplicitReplicas) summary = `${totalReplicas} ${totalReplicas === 1 ? 'replica' : 'replicas'}`;

    return {
        mode: 'decode',
        replicas: anyExplicitReplicas ? totalReplicas : null,
        totalReplicas,
        tp: firstTp,
        parallelism: par,
        roles: [
            {
                type: 'decode',
                count: totalReplicas,
                ...(firstTp !== null ? { tp: firstTp } : {}),
                ...(par ? { parallelism: par } : {}),
            },
        ],
        summary,
    };
}

/**
 * Resolve a concise topology string (e.g. "Disaggregated · 2P1D (P: TP4, D: TP8)"
 * or "Aggregated · 4× TP4") from any Prism entry (BRv0.2 submission, raw report,
 * or legacy archive JSON). Returns null when the entry does not record topology.
 */
export function resolveEntryTopology(d) {
    if (!d || typeof d !== 'object') return null;
    const meta = d.metadata || {};

    // 1. Pre-extracted structured topology or summary string.
    if (typeof meta.topology?.summary === 'string' && meta.topology.summary.trim()) {
        return meta.topology.summary.trim();
    }
    if (typeof d.topology === 'string' && d.topology.trim()) {
        return d.topology.trim();
    }
    if (typeof d.topology?.summary === 'string' && d.topology.summary.trim()) {
        return d.topology.summary.trim();
    }

    // 2. Raw BRv0.2 report stack.
    const stack = d.rawReport?.scenario?.stack || d.raw_report?.scenario?.stack;
    if (Array.isArray(stack) && stack.length > 0) {
        const extracted = extractStackTopology(stack);
        if (extracted?.summary) return extracted.summary;
    }

    // 3. Explicit prefill/decode counts or roles metadata.
    let pCount = posInt(meta.prefill_node_count ?? d.prefill_node_count);
    let dCount = posInt(meta.decode_node_count ?? d.decode_node_count);
    let pTp = posInt(meta.prefill_tp ?? d.prefill_tp);
    let dTp = posInt(meta.decode_tp ?? d.decode_tp);

    if (!pCount && !dCount && Array.isArray(meta.roles) && meta.roles.length > 0) {
        for (const r of meta.roles) {
            const kind = String(r?.type || r?.role || '').trim().toLowerCase();
            if (kind === 'prefill') {
                pCount = (pCount || 0) + (posInt(r.count ?? r.replicas) || 0);
                if (!pTp) pTp = posInt(r.tp);
            } else if (kind === 'decode') {
                dCount = (dCount || 0) + (posInt(r.count ?? r.replicas) || 0);
                if (!dTp) dTp = posInt(r.tp);
            }
        }
    }

    // 4. Archive configuration strings ("4: 1P-TP4 3D-TP4", "2P-TP4 1D-TP8", "2 TP4", "2 Nodes (TP4)").
    const rawCfg = String(d._raw?.configuration || d._raw?.metadata?.configuration || d.configuration || meta.configuration || '').trim();
    const cleanedCfg = rawCfg.replace(/^\d+\s*:\s*/, '').trim();
    if (!pCount && !dCount && cleanedCfg) {
        const pdCfg = cleanedCfg.match(/(\d+)\s*P(?:[-_\s]*TP(\d+))?\s+(\d+)\s*D(?:[-_\s]*TP(\d+))?/i);
        if (pdCfg) {
            pCount = posInt(pdCfg[1]);
            pTp = pTp || posInt(pdCfg[2]);
            dCount = posInt(pdCfg[3]);
            dTp = dTp || posInt(pdCfg[4]);
        }
    }

    // 5. pd_ratio ("1:3", "2P1D").
    const rawPdRatio = String(d.pd_ratio || meta.pd_ratio || '').trim();
    if (!pCount && !dCount && rawPdRatio) {
        const colonMatch = rawPdRatio.match(/^(\d+)\s*:\s*(\d+)$/);
        const pdMatch = rawPdRatio.match(/^(\d+)\s*P\s*(\d+)\s*D$/i);
        if (colonMatch) {
            pCount = posInt(colonMatch[1]);
            dCount = posInt(colonMatch[2]);
        } else if (pdMatch) {
            pCount = posInt(pdMatch[1]);
            dCount = posInt(pdMatch[2]);
        }
    }

    if (pCount || dCount) {
        const ratio = pCount && dCount ? `${pCount}P${dCount}D` : pCount ? `${pCount}P` : `${dCount}D`;
        let parDetail = '';
        if (pTp && dTp) {
            parDetail = pTp === dTp ? ` (TP${pTp})` : ` (P: TP${pTp}, D: TP${dTp})`;
        } else if (pTp) {
            parDetail = ` (P: TP${pTp})`;
        } else if (dTp) {
            parDetail = ` (D: TP${dTp})`;
        }
        return `Disaggregated · ${ratio}${parDetail}`;
    }

    // 6. Aggregated archive or metadata shapes.
    const aggCfg = cleanedCfg.match(/^(\d+)\s+TP(\d+)$/i) || cleanedCfg.match(/^(\d+)\s+Nodes?\s*\(TP(\d+)\)$/i);
    if (aggCfg) {
        const reps = posInt(aggCfg[1]);
        const tp = posInt(aggCfg[2]);
        if (reps && tp) return `Aggregated · ${reps}× TP${tp}`;
    }

    const arch = String(d.architecture || meta.architecture || '').trim().toLowerCase();
    if (arch === 'disaggregated') return 'Disaggregated';

    const isAggregated = arch === 'aggregated' || arch === 'aggregate' || rawPdRatio.toLowerCase() === 'aggregated';
    if (isAggregated) {
        const reps = posInt(meta.node_count ?? meta.replicas ?? d.replicas);
        const tp = posInt(meta.tp ?? meta.tensor_parallelism ?? d.tp ?? d.tensor_parallelism);
        if (reps && tp) return `Aggregated · ${reps}× TP${tp}`;
        if (tp) return `Aggregated · TP${tp}`;
        if (reps) return `Aggregated · ${reps} ${reps === 1 ? 'replica' : 'replicas'}`;
        return 'Aggregated';
    }

    return null;
}

/**
 * Split a topology summary string into its two display lines:
 *   - `modeLabel`: "Disaggregated" or "Aggregated" (or null if unknown)
 *   - `detail`: topology description such as "2P1D (P: TP4, D: TP8)" or "4× TP4"
 */
export function splitTopologySummary(summary) {
    if (typeof summary !== 'string') return null;
    const trimmed = summary.trim();
    if (!trimmed) return null;

    const match = trimmed.match(/^(Disaggregated|Aggregated)(?:\s*[·•]\s*(.+))?$/i);
    if (match) {
        const modeLabel = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
        const detail = match[2] ? match[2].trim() : null;
        return { modeLabel, detail };
    }
    return { modeLabel: null, detail: trimmed };
}

const PURE_TOPOLOGY_SEGMENT_RE = new RegExp(
    '^(?:' +
        '(?:\\d+\\s*:\\s*)?' +
        '(?:' +
            '\\d+\\s*P(?:[-_\\s]*TP\\d+)?(?:\\s+\\d+\\s*D(?:[-_\\s]*TP\\d+)?)?' +
            '|\\d+\\s*P\\s*\\d+\\s*D(?:\\s*\\([^)]*\\))?' +
            '|\\d+\\s*(?:×|x)?\\s*TP\\d+(?:[·•](?:PP|DP|EP)\\d+)*' +
            '|\\d+\\s+Nodes?\\s*\\(TP\\d+\\)' +
            '|TP\\d+(?:[·•](?:PP|DP|EP)\\d+)*' +
        ')' +
        '(?:\\s*\\+\\s*(?:\\d+\\s*(?:×|x)?\\s*)?TP\\d+)*' +
    ')$',
    'i'
);

/**
 * Remove pure topology shape segments (e.g. "1P-TP4 3D-TP4", "2 TP4") from a
 * series name so hover tooltips don't repeat topology details in the top title
 * when topology lines are displayed underneath concurrency.
 */
export function stripTopologyFromSeriesName(name, { allowEmpty = false } = {}) {
    if (typeof name !== 'string' || !name.trim()) return name;
    const segments = name.split(/\s+·\s+/);
    const cleaned = [];
    for (const seg of segments) {
        const s = seg.trim();
        if (!s) continue;
        if (PURE_TOPOLOGY_SEGMENT_RE.test(s)) continue;

        // Strip trailing parenthetical pure-topology detail like "llm-d-KV-Events (2 TP4)".
        const parenMatch = s.match(/^(.+?)\s*\(([^()]+)\)$/);
        if (parenMatch) {
            const base = parenMatch[1].trim();
            const inside = parenMatch[2].trim();
            if (PURE_TOPOLOGY_SEGMENT_RE.test(inside)) {
                if (base && !PURE_TOPOLOGY_SEGMENT_RE.test(base)) cleaned.push(base);
                continue;
            }
            if (PURE_TOPOLOGY_SEGMENT_RE.test(base)) {
                // Keep a non-topology disambiguator (e.g. "(Run)") attached to the previous segment.
                if (cleaned.length > 0) {
                    cleaned[cleaned.length - 1] = `${cleaned[cleaned.length - 1]} (${inside})`;
                } else {
                    cleaned.push(inside);
                }
                continue;
            }
        }
        cleaned.push(s);
    }
    const result = cleaned.join(' · ').trim();
    if (!result) return allowEmpty ? '' : name;
    return result;
}
