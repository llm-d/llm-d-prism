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

// Prism 2.0 site footer, rendered at the end of every view.
import React from 'react';
import { readSiteProfile } from '../../config/site.js';
import { NAV, REPO_URL, LLMD_URL, submitFor } from './navigation';

// The line under the wordmark: llm-d's community on llm-d Prism, your team on
// an internal Prism, nobody's brand on anyone else's.
const taglineFor = ({ brand, instance }) => {
    if (brand === 'llm-d') return 'Reproducible inference benchmarks for the llm-d community. Apache-2.0.';
    if (instance === 'internal') return 'Inference benchmarks for your team, on open-source Prism.';
    return 'Reproducible inference benchmarks. Apache-2.0.';
};

export default function SiteFooter({ onNavigate, gitCommit, gitDescribe }) {
    const site = readSiteProfile();
    const submit = submitFor(site.instance);
    const resolvedCommit = (gitCommit && gitCommit !== 'unknown')
        ? gitCommit
        : (typeof window !== 'undefined' && window.env?.GIT_COMMIT && window.env.GIT_COMMIT !== 'unknown' ? window.env.GIT_COMMIT : null);
    const resolvedDescribe = (gitDescribe && gitDescribe !== 'unknown')
        ? gitDescribe
        : (typeof window !== 'undefined' && window.env?.GIT_DESCRIBE && window.env.GIT_DESCRIBE !== 'unknown' ? window.env.GIT_DESCRIBE : null);
    const link = (view, label) => (
        <li key={view}>
            <a
                href={`?view=${view}`}
                onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                    e.preventDefault();
                    onNavigate?.(view);
                }}
                className="hover:text-zinc-900 transition-colors"
            >
                {label}
            </a>
        </li>
    );
    const ext = (href, label) => (
        <li key={href}>
            <a href={href} target="_blank" rel="noopener noreferrer" className="hover:text-zinc-900 transition-colors">{label}</a>
        </li>
    );
    const paths = NAV.find((n) => n.id === 'paths').items;
    // The header's Docs menu, item for item (How we measure, Report format, llm-d docs).
    const docs = NAV.find((n) => n.id === 'docs').items;
    // Every top-level view in the nav (Leaderboard, Results store, Regressions).
    const views = NAV.filter((n) => n.view);
    const heading = 'text-xs font-semibold uppercase tracking-kicker text-zinc-600';

    return (
        // shrink-0: main is a flex column, and overflow-hidden would otherwise
        // let the footer collapse to its 1px border when the page is long.
        <footer className="surface-light relative shrink-0 overflow-hidden border-t border-zinc-200/90 bg-white text-zinc-900 font-sans">
            <div className="mx-auto max-w-6xl px-4 sm:px-6 pt-12 pb-6 grid grid-cols-2 gap-x-6 gap-y-10 md:grid-cols-[1.4fr_1fr_1fr_1fr_1fr] text-sm">
                <div className="col-span-2 md:col-span-1">
                    <span className="text-base font-semibold">Prism</span>
                    <p className="mt-2 text-zinc-600 max-w-xs">{taglineFor(site)}</p>
                    {resolvedCommit && (
                        <p className="mt-3 text-xs font-mono text-zinc-500">
                            Revision{' '}
                            <a
                                href={`${REPO_URL}/tree/${encodeURIComponent(resolvedCommit)}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-zinc-600 underline decoration-zinc-300 underline-offset-2 hover:text-zinc-900"
                                title={resolvedDescribe || resolvedCommit}
                            >
                                {resolvedDescribe || resolvedCommit.slice(0, 7)}
                            </a>
                        </p>
                    )}
                </div>
                <div>
                    <p className={heading}>Explore</p>
                    <ul className="mt-3 space-y-2 text-zinc-600">
                        {link('home', 'Home')}
                        {views.map((v) => link(v.view, v.label))}
                        {link('workload-catalog', 'Workload catalog')}
                        {link(submit.view, submit.label)}
                    </ul>
                </div>
                <div>
                    <p className={heading}>Well-lit paths</p>
                    <ul className="mt-3 space-y-2 text-zinc-600">{paths.map((p) => link(p.view, p.label))}</ul>
                </div>
                <div>
                    <p className={heading}>Docs</p>
                    <ul className="mt-3 space-y-2 text-zinc-600">{docs.map((d) => (d.href ? ext(d.href, d.label) : link(d.view, d.label)))}</ul>
                </div>
                <div>
                    <p className={heading}>Project</p>
                    <ul className="mt-3 space-y-2 text-zinc-600">
                        {ext(REPO_URL, 'GitHub')}
                        {ext(LLMD_URL, 'llm-d.ai')}
                        {ext('https://github.com/llm-d/llm-d-benchmark', 'llm-d-benchmark')}
                        {ext(`${REPO_URL}/tree/main/users`, 'Agent skills')}
                        {ext(`${REPO_URL}/issues`, 'Report an issue')}
                    </ul>
                </div>
            </div>
            <div aria-hidden="true" className="mx-auto max-w-6xl px-4 sm:px-6 h-[0.6em] overflow-hidden select-none text-[clamp(72px,11vw,160px)] font-semibold leading-[0.8] tracking-display text-zinc-900/[0.05]">
                Prism
            </div>
        </footer>
    );
}
