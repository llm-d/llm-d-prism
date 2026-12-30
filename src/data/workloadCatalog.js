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

// Canonical workload profiles sourced from kubernetes-sigs/inference-perf.
// Bundled values match each directory's config.json so the catalog renders
// immediately on first paint and remains usable offline; live config.json
// files are fetched once per session and merged via mergeWorkloadConfig().

export const WORKLOAD_CATALOG_REPO_URL =
    'https://github.com/kubernetes-sigs/inference-perf/tree/main/workload-catalog';
export const WORKLOAD_CATALOG_BLOB_BASE_URL =
    'https://github.com/kubernetes-sigs/inference-perf/blob/main/workload-catalog';
export const WORKLOAD_CATALOG_RAW_BASE_URL =
    'https://raw.githubusercontent.com/kubernetes-sigs/inference-perf/main/workload-catalog';

export const WORKLOAD_CATEGORIES = [
    { value: 'all', label: 'All' },
    { value: 'agentic', label: 'Agentic' },
    { value: 'interactive', label: 'Interactive' },
    { value: 'reasoning', label: 'Reasoning' },
    { value: 'batch', label: 'Batch' },
];

// Maps upstream suitable_optimizations labels to Prism's well-lit path views.
export const OPTIMIZATION_PATHS = {
    'prefix aware routing': {
        view: 'inference-scheduling',
        label: 'Intelligent routing',
    },
    'kv cache offloading': {
        view: 'prefix-cache-offloading',
        label: 'Prefix cache offloading',
    },
    'p/d disaggregation': {
        view: 'pd-disaggregation',
        label: 'Prefill/decode disaggregation',
    },
};

export function pathForOptimization(name) {
    return OPTIMIZATION_PATHS[String(name ?? '').trim().toLowerCase()] || null;
}

const repoDirUrl = (dir) => `${WORKLOAD_CATALOG_REPO_URL}/${dir}`;
export const workloadFileUrl = (dir, filename) => `${WORKLOAD_CATALOG_BLOB_BASE_URL}/${dir}/${filename}`;
export const workloadRawConfigUrl = (dir) => `${WORKLOAD_CATALOG_RAW_BASE_URL}/${dir}/config.json`;

function dist(min, mean, max, stdDev, distributionType = null) {
    return { min, mean, max, stdDev, distributionType };
}

export const WORKLOAD_CATALOG = [
    {
        id: 'interactive-chat',
        dir: 'interactive-chat',
        aliases: [],
        title: 'Interactive chat',
        pattern: 'Standard multi-turn',
        category: 'interactive',
        kind: 'synthetic',
        description:
            'Human-driven multi-turn chat with long reading pauses, testing KV cache retention and P/D disaggregation under prefill-heavy conversational traffic.',
        narrative:
            'Modern chat is no longer a 1:1 token ratio. Users accumulate conversation histories averaging 4,000 tokens (up to 15,000), type short follow-ups (mean 50 new tokens), and receive concise answers (mean 300 tokens). Because people pause to read each reply (mean 45 seconds), sessions sit idle between turns and put sustained pressure on KV cache eviction.',
        models: ['Qwen3.5-397B', 'DeepSeek-V3.2', 'GLM-5'],
        datasets: [
            {
                label: 'Qwen Bailian usage traces',
                url: 'https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon',
                note: 'Anonymized real-world conversational traces from the Qwen Bailian platform.',
            },
        ],
        githubUrl: repoDirUrl('interactive-chat'),
        relatedViews: [],
        systemImpact: [
            {
                title: 'High concurrency',
                detail: 'Many simultaneous sessions compete for capacity with tight interactive latency bounds.',
            },
            {
                title: 'KV cache growth',
                detail: 'History grows across turns while idle gaps test how long prefixes stay resident.',
            },
            {
                title: 'Latency sensitivity',
                detail: 'Both first-token latency and per-token streaming speed directly affect human readers.',
            },
        ],
        multiTurn: true,
        modelTemperature: 0.8,
        typeTokenRatio: 0.35,
        prefillDecodeRatio: 13.3,
        suitableOptimizations: ['Prefix aware routing', 'P/D disaggregation'],
        params: {
            isl: dist(500, 4000, 15000, 2500, 'log_normal'),
            islPerTurn: dist(10, 50, 1000, 40, 'log_normal'),
            osl: dist(10, 300, 1000, 150, 'normal'),
            turns: dist(1, 4, 15, 2.5, 'log_normal'),
            timeBetweenTurns: dist(5, 45, 300, 40, 'log_normal'),
            systemPrompt: dist(1000, 1000, 1000, 0, 'normal'),
        },
        slos: [
            {
                key: 'ttft_p99_ms',
                metric: 'TTFT',
                percentile: 'P99',
                valueMs: 1000,
                justification:
                    'Keeps 99% of requests under 1 second so a reader does not lose their train of thought, aligned with the MLPerf interactive tier (450 to 4,500 ms).',
            },
            {
                key: 'itl_p99_ms',
                metric: 'ITL',
                percentile: 'P99',
                valueMs: 50,
                justification:
                    'Matches MLPerf interactive per-token targets (15 to 80 ms) so streaming comfortably outpaces skimming speed.',
            },
        ],
    },
    {
        id: 'code-generation',
        dir: 'code-generation',
        aliases: [],
        title: 'Code generation agent',
        pattern: 'Tree of thought',
        category: 'agentic',
        kind: 'synthetic',
        description:
            'Coding agents exploring long-running tasks over large repositories, stressing prefix-aware routing and KV offloading to avoid memory exhaustion across shared branches.',
        narrative:
            'Models IDE and autonomous coding agents running iterative edit-test-fix loops across large codebases. Input contexts average 160,000 tokens (up to 990,000) because repository maps and source files stay in the prompt. Each turn injects substantial new context (mean 1,500 tokens) while generating relatively short edits (mean 425 tokens), creating an extreme prefill-to-decode ratio.',
        models: ['GLM-5', 'Kimi K2.5', 'Qwen3-Coder'],
        datasets: [
            {
                label: 'CoderForge Preview',
                url: 'https://huggingface.co/datasets/togethercomputer/CoderForge-Preview',
                note: 'Code generation dataset with prompts and repository-scale snippets.',
            },
            {
                label: 'Qwen Bailian usage traces',
                url: 'https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon',
                note: 'Anonymized traces including coding requests.',
            },
        ],
        githubUrl: repoDirUrl('code-generation'),
        relatedViews: [{ view: 'agentic-serving', label: 'Agentic serving' }],
        systemImpact: [
            {
                title: 'High memory pressure',
                detail: 'Large repository contexts and long turn chains demand far more KV cache than accelerator HBM alone comfortably holds.',
            },
            {
                title: 'Prefix caching benefit',
                detail: 'Repeated system prompts and shared repository state reward sticky, prefix-aware routing.',
            },
            {
                title: 'Compute-bound prefill',
                detail: 'Very large inputs paired with short edits make prefill throughput the primary bottleneck.',
            },
        ],
        multiTurn: true,
        modelTemperature: 0.2,
        typeTokenRatio: 0.03,
        prefillDecodeRatio: 376.47,
        suitableOptimizations: ['Prefix aware routing', 'KV cache offloading'],
        params: {
            isl: dist(10000, 160000, 990000, 233600, 'log_normal'),
            islPerTurn: dist(100, 1500, 10000, 1200, 'log_normal'),
            osl: dist(50, 425, 10000, 825, 'log_normal'),
            turns: dist(1, 540, 3000, 48600, 'log_normal'),
            timeBetweenTurns: dist(1, 15, 1000, 55, 'log_normal'),
            systemPrompt: dist(3000, 3000, 3000, 0, 'normal'),
        },
        slos: [
            {
                key: 'ttft_p95_ms',
                metric: 'TTFT',
                percentile: 'P95',
                valueMs: 30000,
                justification:
                    'Contexts can reach 990,000 tokens, so a 30-second ceiling at P95 accounts for large initial loads that coding tools cover with a progress indicator.',
            },
            {
                key: 'itl_p99_ms',
                metric: 'ITL',
                percentile: 'P99',
                valueMs: 100,
                justification:
                    'Sits within the MLPerf server tier (80 to 200 ms per token) enforced at the 99th percentile.',
            },
        ],
    },
    {
        id: 'deep-research',
        dir: 'deep-research',
        aliases: [],
        title: 'Deep research agent',
        pattern: 'Sequential ReAct',
        category: 'agentic',
        kind: 'synthetic',
        description:
            'Autonomous research agents running sequential tool calls, testing KV cache retention and prefix reuse across causally dependent wait periods as context swells.',
        narrative:
            'Simulates an autonomous agent looping through multi-step web and document research (mean 15 turns, up to 50). The 25-second mean pause between turns represents external API and search latency rather than human reading. Context grows rapidly (mean 45,000 tokens, up to 150,000) as each step appends roughly 3,000 new tokens of tool output before producing a final report.',
        models: ['Kimi K2.5', 'MiMo-V2-Flash', 'Devstral 2'],
        datasets: [
            {
                label: 'Mind2Web-Live',
                url: 'https://huggingface.co/datasets/iMeanAI/Mind2Web-Live',
                note: 'Real-world web agent interaction traces.',
            },
        ],
        githubUrl: repoDirUrl('deep-research'),
        relatedViews: [{ view: 'agentic-serving', label: 'Agentic serving' }],
        systemImpact: [
            {
                title: 'Rapid KV cache growth',
                detail: 'Exponential input length growth quickly fills accelerator KV cache memory.',
            },
            {
                title: 'KV cache offloading',
                detail: 'Offloading keeps session context warm across 25-second tool waits without wasting HBM.',
            },
            {
                title: 'Bimodal output load',
                detail: 'Sessions alternate between short tool calls and occasional long synthesis reports.',
            },
        ],
        multiTurn: true,
        modelTemperature: 0.1,
        typeTokenRatio: 0.08,
        prefillDecodeRatio: 150.0,
        suitableOptimizations: ['Prefix aware routing', 'KV cache offloading'],
        params: {
            isl: dist(2000, 45000, 150000, 35000, 'exponential'),
            islPerTurn: dist(500, 3000, 15000, 2500, 'log_normal'),
            osl: dist(50, 300, 4000, 850, 'bimodal'),
            turns: dist(2, 15, 50, 8.5, 'normal'),
            timeBetweenTurns: dist(5, 25, 60, 12, 'normal'),
            systemPrompt: dist(2000, 2000, 2000, 0, 'normal'),
        },
        slos: [
            {
                key: 'ttft_p90_ms',
                metric: 'TTFT',
                percentile: 'P90',
                valueMs: 10000,
                justification:
                    'Research prompts grow up to 150,000 tokens, so first-token latency is looser than interactive chat and measured at P90.',
            },
            {
                key: 'itl_p99_ms',
                metric: 'ITL',
                percentile: 'P99',
                valueMs: 100,
                justification:
                    'Aligned with the MLPerf server tier (80 to 200 ms per token); intermediate turns are consumed by the model rather than a human reader.',
            },
        ],
    },
    {
        id: 'agentic-trace-replay',
        dir: 'agentic-trace-replay',
        aliases: [],
        title: 'Agentic trace replay',
        pattern: 'Recorded OpenTelemetry traces',
        category: 'agentic',
        kind: 'trace-replay',
        description:
            'Replays real OpenTelemetry agent traces, preserving causal tool-call chains, mixed conversational and stateless calls, and growing shared-prefix patterns.',
        narrative:
            'Instead of sampling from synthetic distributions, this workload replays 10,056 recorded OpenTelemetry traces covering coding, browsing, and support agents across six benchmarks and five harnesses. Each call waits for the previous call and substitutes its actual tool output back into the prompt, exposing real control flow, forced tool-choice schemas, and interleaved standalone classification calls.',
        models: ['Qwen2.5-72B-Instruct (default config)'],
        datasets: [
            {
                label: 'Exgentic agent-llm-traces-v2',
                url: 'https://huggingface.co/datasets/Exgentic/agent-llm-traces-v2',
                note: '10,056 OpenTelemetry traces across AppWorld, BrowseCompPlus, SWE-bench, and TAU2.',
            },
        ],
        githubUrl: repoDirUrl('agentic-trace-replay'),
        relatedViews: [{ view: 'agentic-serving', label: 'Agentic serving' }],
        systemImpact: [
            {
                title: 'Causally dependent calls',
                detail: 'Call N cannot start until call N-1 completes and returns its tool result, spanning 1 to 300 calls per session.',
            },
            {
                title: 'Mixed prefix behavior',
                detail: '92% of calls share a prefix with earlier calls, while some harnesses inject standalone stateless calls mid-session.',
            },
            {
                title: 'Tool-call overhead',
                detail: 'Recorded tool calls replay with original tool schemas and forced tool choice, adding validation cost.',
            },
        ],
        multiTurn: true,
        modelTemperature: null,
        typeTokenRatio: null,
        prefillDecodeRatio: 74.52,
        suitableOptimizations: ['Prefix aware routing', 'KV cache offloading', 'P/D disaggregation'],
        replayNote:
            'Values below are observed corpus statistics rather than synthetic sampling targets. During replay, inter-call gaps are capped by max_wait_ms (default 15,000 ms) so recorded multi-hour pauses do not stall a benchmark.',
        params: {
            isl: dist(0, 49141.36907104073, 3403502, 138889.17673037984),
            osl: dist(0, 659.4164118408796, 146112, 3072.701911706664),
            turns: dist(1, 21.88593874303898, 300, 23.41381768880812),
            timeBetweenTurns: dist(0.001, 13.028349060174717, 7199.569, 176.44644604066423),
            sharedPrefixTokens: dist(0, 44636.407774269035, 3306363, 135279.49297253875),
            cacheableTokens: dist(0, 45122.07362609901, 3314419, 136580.50439731946),
            sessionDurationSec: dist(0, 405.6700053699284, 7777.925, 997.5749029776471),
        },
        agenticCharacteristics: {
            avgToolCallsPerSession: 20.51,
            sessionsWithToolCallsRatio: 0.659,
            sessionsWithToolDefinitionsRatio: 0.765,
            toolCallTurnRatio: 0.617,
            toolWaitCallRatio: 0.538,
            sharedPrefixRatio: 0.92,
            sessionsWithIndependentCallsRatio: 0.088,
        },
        slos: [],
    },
    {
        id: 'reasoning',
        dir: 'reasoning',
        aliases: ['deep-thinking'],
        title: 'Reasoning',
        pattern: 'Chain of thought',
        category: 'reasoning',
        kind: 'synthetic',
        description:
            'Step-by-step reasoning with long uninterrupted generation, acting as a decode-heavy stress test that benefits from P/D disaggregation.',
        narrative:
            'Represents chain-of-thought reasoning models tackling math and logic problems. A concise prompt (mean 1,000 tokens, up to 5,000) triggers a long, uninterrupted generation phase averaging 8,000 tokens (up to 32,000) with no multi-turn pauses or external tool calls. Nearly all request time is spent decoding.',
        models: ['GLM-5 (Reasoning)', 'Kimi K2.5 (Reasoning)', 'DeepSeek-V3.2 Speciale'],
        datasets: [
            {
                label: 'AIME 2025',
                url: 'https://huggingface.co/datasets/opencompass/AIME2025',
                note: 'Competition math problems requiring multi-step reasoning.',
            },
        ],
        githubUrl: repoDirUrl('reasoning'),
        relatedViews: [],
        systemImpact: [
            {
                title: 'Decode-dominated execution',
                detail: 'Long uninterrupted thinking phases dominate runtime and memory bandwidth.',
            },
            {
                title: 'Low prefill/decode ratio',
                detail: 'At 0.125x, separating prefill and decode pools prevents long generations from starving short prompts.',
            },
            {
                title: 'Speculative decoding upside',
                detail: 'Extended single-turn output streams are a strong candidate for speculative decoding.',
            },
        ],
        multiTurn: false,
        modelTemperature: 0.6,
        typeTokenRatio: 0.5,
        prefillDecodeRatio: 0.125,
        suitableOptimizations: ['P/D disaggregation'],
        params: {
            isl: dist(100, 1000, 5000, 800, 'log_normal'),
            islPerTurn: null,
            osl: dist(500, 8000, 32000, 6500, 'exponential'),
            turns: dist(1, 1, 1, 0, 'normal'),
            timeBetweenTurns: null,
            systemPrompt: dist(250, 250, 250, 0, 'normal'),
        },
        slos: [
            {
                key: 'ttft_p99_ms',
                metric: 'TTFT',
                percentile: 'P99',
                valueMs: 2000,
                justification:
                    'Short inputs (up to 5,000 tokens) make prefill fast, so this sits at the tight end of the MLPerf server tier (2,000 to 6,000 ms).',
            },
            {
                key: 'itl_p99_ms',
                metric: 'ITL',
                percentile: 'P99',
                valueMs: 100,
                justification:
                    'Hidden thinking tokens are not constrained by reading speed; matches the MLPerf server tier (80 to 200 ms per token).',
            },
        ],
    },
    {
        id: 'batch-summarization-rag',
        dir: 'batch-summarization-rag',
        aliases: ['batch-summarization'],
        title: 'Batch summarization',
        pattern: 'Stateless RAG',
        category: 'batch',
        kind: 'synthetic',
        description:
            'Single-turn batch jobs summarizing long, distinct documents or retrieved context, serving as a prefill-heavy stress test with shared system prompts.',
        narrative:
            'Processes retrieved documents and full-length corporate files in single-turn requests, producing compact summaries (mean 500 tokens, up to 2,000). Input length is bimodal (mean 15,000 tokens, up to 80,000), spanning short retrieval QA and full-document reads. Because requests are stateless, per-document KV cache is discarded immediately after completion.',
        models: ['Qwen3-8B', 'Gemma 4 31B', 'Devstral Small 2'],
        datasets: [
            {
                label: 'LongBench-Pro',
                url: 'https://huggingface.co/datasets/caskcsg/LongBench-Pro',
                note: 'Long-context benchmark for RAG and document summarization.',
            },
        ],
        githubUrl: repoDirUrl('batch-summarization-rag'),
        relatedViews: [],
        systemImpact: [
            {
                title: 'Heavy prefill load',
                detail: 'Large inputs on full-document reads make prefill compute the primary cost.',
            },
            {
                title: 'Prefix-aware routing',
                detail: 'Deduplicates shared system prompts and frequently retrieved documents across requests.',
            },
            {
                title: 'KV cache offloading',
                detail: 'Protects against out-of-memory failures when many long-context jobs run concurrently.',
            },
        ],
        multiTurn: false,
        modelTemperature: 0.0,
        typeTokenRatio: 0.2,
        prefillDecodeRatio: 30.0,
        suitableOptimizations: ['Prefix aware routing', 'KV cache offloading'],
        params: {
            isl: dist(1000, 15000, 80000, 22000, 'bimodal'),
            islPerTurn: null,
            osl: dist(50, 500, 2000, 300, 'normal'),
            turns: dist(1, 1, 1, 0, 'normal'),
            timeBetweenTurns: null,
            systemPrompt: dist(500, 500, 500, 0, 'normal'),
        },
        slos: [
            {
                key: 'ttft_p90_ms',
                metric: 'TTFT',
                percentile: 'P90',
                valueMs: 15000,
                justification:
                    'Offline batch execution with inputs up to 80,000 tokens allows a looser 15-second ceiling at P90.',
            },
            {
                key: 'itl_p95_ms',
                metric: 'ITL',
                percentile: 'P95',
                valueMs: 150,
                justification:
                    'Within the MLPerf server tier (80 to 200 ms per token), relaxed to P95 for offline batch jobs.',
            },
            {
                key: 'e2e_p99_ms',
                metric: 'E2E',
                percentile: 'P99',
                valueMs: 630000,
                justification:
                    'Worst-case 15s TTFT plus 2,000 output tokens at 150 ms (~315s), doubled for queueing headroom on a busy server.',
            },
        ],
    },
    {
        id: 'batch-synthetic-data-generation',
        dir: 'batch-synthetic-data-generation',
        aliases: ['synthetic-data-generation'],
        title: 'Synthetic data generation',
        pattern: 'High-throughput batch',
        category: 'batch',
        kind: 'synthetic',
        description:
            'Large-scale asynchronous batch jobs generating synthetic training data, focused on sustained decode throughput and fault-tolerant queueing.',
        narrative:
            'Models high-volume offline pipelines that generate synthetic training examples, conversations, or code from seed prompts. Most prompts are tiny and structured (mean 500 tokens, with a tail up to 15,000 when injecting full source documents), while outputs are uniformly long (mean 4,000 tokens, up to 8,000). Throughput matters far more than interactive latency.',
        models: ['Qwen3-Coder-480B', 'DeepSeek-V3.2', 'GLM-5'],
        datasets: [
            {
                label: 'Cosmopedia',
                url: 'https://huggingface.co/datasets/HuggingFaceTB/cosmopedia',
                note: 'Large-scale synthetic textbooks, stories, and web-style posts.',
            },
            {
                label: 'The Stack v2',
                url: 'https://huggingface.co/datasets/bigcode/the-stack-v2',
                note: 'Source code corpus used as seed material for synthetic code generation.',
            },
        ],
        githubUrl: repoDirUrl('batch-synthetic-data-generation'),
        relatedViews: [],
        systemImpact: [
            {
                title: 'High decode throughput',
                detail: 'Continuous long-output generation drives utilization toward batch decode capacity.',
            },
            {
                title: 'KV cache pressure',
                detail: 'Sustained concurrent 4k to 8k token outputs require careful memory management and offloading.',
            },
            {
                title: 'Fault tolerance',
                detail: 'Long-running asynchronous jobs rely on durable queueing and wide expert parallelism for large MoE models.',
            },
        ],
        multiTurn: false,
        modelTemperature: 0.7,
        typeTokenRatio: 0.5,
        prefillDecodeRatio: 0.125,
        suitableOptimizations: [
            'Prefix aware routing',
            'KV cache offloading',
            'Wide Expert Parallelism',
            'Fault-tolerant queueing',
        ],
        params: {
            isl: dist(50, 500, 15000, 1200, 'log_normal'),
            islPerTurn: null,
            osl: dist(500, 4000, 8000, 2500, 'uniform'),
            turns: dist(1, 1, 1, 0, 'normal'),
            timeBetweenTurns: null,
            systemPrompt: dist(2000, 2000, 2000, 0, 'normal'),
        },
        slos: [
            {
                key: 'e2e_p99_ms',
                metric: 'E2E',
                percentile: 'P99',
                valueMs: 2080000,
                justification:
                    'Runaway backstop for an offline job: 8,000 max output tokens at 200 ms (1,600s) plus 30% headroom for queueing and scheduling.',
            },
        ],
    },
];

const ID_LOOKUP = new Map();
for (const entry of WORKLOAD_CATALOG) {
    ID_LOOKUP.set(entry.id.toLowerCase(), entry.id);
    for (const alias of entry.aliases || []) {
        ID_LOOKUP.set(alias.toLowerCase(), entry.id);
    }
}

/** Resolves a canonical workload id or legacy workload-catalog-app alias. */
export function resolveWorkloadId(rawId) {
    const normalized = String(rawId ?? '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!normalized) return null;
    return ID_LOOKUP.get(normalized) || null;
}

export function formatDistribution(name) {
    if (!name) return '-';
    return String(name)
        .split('_')
        .filter(Boolean)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
}

export function formatTokens(value, { compact = false } = {}) {
    if (value == null || !Number.isFinite(Number(value))) return '-';
    const n = Number(value);
    if (compact) {
        if (Math.abs(n) >= 1_000_000) return `${trimDecimals(n / 1_000_000, 1)}M`;
        if (Math.abs(n) >= 1_000) return `${trimDecimals(n / 1_000, n >= 10_000 ? 0 : 1)}k`;
    }
    return Math.round(n).toLocaleString('en-US');
}

export function formatCount(value) {
    if (value == null || !Number.isFinite(Number(value))) return '-';
    const n = Number(value);
    if (Math.abs(n - Math.round(n)) < 0.05) return Math.round(n).toLocaleString('en-US');
    return trimDecimals(n, 1);
}

export function formatDurationSeconds(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return '-';
    const s = Number(seconds);
    if (s === 0) return '0s';
    if (s < 1) return `${Math.round(s * 1000)} ms`;
    if (s < 60) return `${trimDecimals(s, s < 10 ? 1 : 0)}s`;
    if (s < 3600) {
        const mins = s / 60;
        return `${trimDecimals(mins, 1)} min`;
    }
    const hrs = s / 3600;
    return `${trimDecimals(hrs, 1)} hr`;
}

export function formatLatencyMs(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '-';
    const v = Number(ms);
    if (v < 1000) return `${Math.round(v)} ms`;
    return formatDurationSeconds(v / 1000);
}

export function formatRatio(value) {
    if (value == null || !Number.isFinite(Number(value))) return '-';
    const n = Number(value);
    if (n >= 100) return `${Math.round(n)}x`;
    if (n >= 10) return `${trimDecimals(n, 1)}x`;
    if (n >= 1) return `${trimDecimals(n, 2)}x`;
    return `${trimDecimals(n, 3)}x`;
}

export function formatPercent(ratio) {
    if (ratio == null || !Number.isFinite(Number(ratio))) return '-';
    return `${trimDecimals(Number(ratio) * 100, 1)}%`;
}

function trimDecimals(n, maxDigits) {
    return Number(n.toFixed(maxDigits)).toString();
}

export function formatSloKey(key) {
    const match = String(key ?? '').match(/^([a-z0-9]+)_p(\d+)_ms$/i);
    if (!match) return { metric: String(key ?? '').toUpperCase(), percentile: null };
    return {
        metric: match[1].toUpperCase(),
        percentile: `P${match[2]}`,
    };
}

function parseDistBlock(block) {
    if (!block || typeof block !== 'object') return null;
    if (block.mean == null && block.max == null && block.min == null) return null;
    return {
        min: block.min ?? null,
        mean: block.mean ?? null,
        max: block.max ?? null,
        stdDev: block.standard_deviation ?? null,
        distributionType: block.distribution_type ?? null,
    };
}

function isNonZeroDist(block) {
    const parsed = parseDistBlock(block);
    if (!parsed) return false;
    return Number(parsed.mean ?? 0) > 0 || Number(parsed.max ?? 0) > 0;
}

function parseSlos(rawSlos, fallbackSlos = []) {
    if (!rawSlos || typeof rawSlos !== 'object') return fallbackSlos;
    const fallbackByKey = new Map(fallbackSlos.map((s) => [s.key, s]));
    const parsed = [];
    for (const [key, value] of Object.entries(rawSlos)) {
        if (key.endsWith('_justification') || typeof value !== 'number') continue;
        const { metric, percentile } = formatSloKey(key);
        const fallback = fallbackByKey.get(key);
        const justification =
            fallback && fallback.valueMs === value && fallback.justification
                ? fallback.justification
                : (rawSlos[`${key}_justification`] || fallback?.justification || '');
        parsed.push({ key, metric, percentile, valueMs: value, justification });
    }
    return parsed.length > 0 ? parsed : fallbackSlos;
}

/**
 * Merges a live upstream inference-perf config.json onto a bundled workload entry.
 */
export function mergeWorkloadConfig(workload, config) {
    if (!config || typeof config !== 'object') return workload;
    const params = { ...workload.params };

    const isl = parseDistBlock(config.input_sequence_length);
    if (isl) params.isl = isl;

    const osl = parseDistBlock(config.output_sequence_length);
    if (osl) params.osl = osl;

    const turns = parseDistBlock(config.number_of_turns);
    if (turns) params.turns = turns;

    if ('time_between_turns' in config) {
        params.timeBetweenTurns = isNonZeroDist(config.time_between_turns)
            ? parseDistBlock(config.time_between_turns)
            : null;
    }

    if ('system_prompt' in config) {
        params.systemPrompt = isNonZeroDist(config.system_prompt)
            ? parseDistBlock(config.system_prompt)
            : null;
    }

    if ('input_sequence_length_per_turn' in config) {
        params.islPerTurn = isNonZeroDist(config.input_sequence_length_per_turn)
            ? parseDistBlock(config.input_sequence_length_per_turn)
            : null;
    }

    if (config.shared_prefix_tokens_per_call) {
        params.sharedPrefixTokens = parseDistBlock(config.shared_prefix_tokens_per_call);
    }
    if (config.cacheable_tokens_per_call) {
        params.cacheableTokens = parseDistBlock(config.cacheable_tokens_per_call);
    }
    if (config.session_duration_sec) {
        params.sessionDurationSec = parseDistBlock(config.session_duration_sec);
    }

    const meta = config.metadata && typeof config.metadata === 'object' ? config.metadata : {};
    const agentic = meta.agentic_characteristics && typeof meta.agentic_characteristics === 'object'
        ? {
              avgToolCallsPerSession: meta.agentic_characteristics.avg_tool_calls_per_session,
              sessionsWithToolCallsRatio: meta.agentic_characteristics.sessions_with_tool_calls_ratio,
              sessionsWithToolDefinitionsRatio: meta.agentic_characteristics.sessions_with_tool_definitions_ratio,
              toolCallTurnRatio: meta.agentic_characteristics.tool_call_turn_ratio,
              toolWaitCallRatio: meta.agentic_characteristics.tool_wait_call_ratio,
              sharedPrefixRatio: meta.agentic_characteristics.shared_prefix_ratio,
              sessionsWithIndependentCallsRatio: meta.agentic_characteristics.sessions_with_independent_calls_ratio,
          }
        : workload.agenticCharacteristics;

    const multiTurn = typeof config.multi_turn === 'boolean'
        ? config.multi_turn
        : (params.turns?.max != null ? params.turns.max > 1 : workload.multiTurn);

    return {
        ...workload,
        multiTurn,
        typeTokenRatio: typeof config.input_sequence_type_token_ratio === 'number'
            ? config.input_sequence_type_token_ratio
            : workload.typeTokenRatio,
        prefillDecodeRatio: typeof meta.prefill_decode_ratio === 'number'
            ? meta.prefill_decode_ratio
            : workload.prefillDecodeRatio,
        suitableOptimizations: Array.isArray(meta.suitable_optimizations) && meta.suitable_optimizations.length > 0
            ? meta.suitable_optimizations
            : workload.suitableOptimizations,
        params,
        agenticCharacteristics: agentic,
        slos: parseSlos(meta.slos, workload.slos),
    };
}

let cachedCatalog = null;
let inflightCatalog = null;

/**
 * Fetches live config.json files for all workloads once per session,
 * merging any successful responses onto WORKLOAD_CATALOG.
 */
export async function loadLiveWorkloadCatalog(fetchImpl = globalThis.fetch) {
    if (cachedCatalog) return cachedCatalog;
    if (inflightCatalog) return inflightCatalog;
    if (typeof fetchImpl !== 'function') {
        return { workloads: WORKLOAD_CATALOG, syncedCount: 0, total: WORKLOAD_CATALOG.length };
    }

    inflightCatalog = (async () => {
        let syncedCount = 0;
        const workloads = await Promise.all(
            WORKLOAD_CATALOG.map(async (entry) => {
                try {
                    const res = await fetchImpl(workloadRawConfigUrl(entry.dir));
                    if (!res || !res.ok) return entry;
                    const config = await res.json();
                    syncedCount += 1;
                    return mergeWorkloadConfig(entry, config);
                } catch {
                    return entry;
                }
            })
        );
        const result = { workloads, syncedCount, total: WORKLOAD_CATALOG.length };
        if (syncedCount > 0) cachedCatalog = result;
        inflightCatalog = null;
        return result;
    })();

    return inflightCatalog;
}

export function resetWorkloadCatalogCache() {
    cachedCatalog = null;
    inflightCatalog = null;
}
