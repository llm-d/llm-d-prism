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

// Chart chrome colors resolved from the CSS variables in src/index.css, so the
// grid/axis ink tracks the active theme. SVG presentation attributes can't
// consume var() directly, so values are read from the computed root style at
// render time, with dark-theme fallbacks for non-DOM contexts.

const FALLBACKS = {
    '--chart-grid': '#e4e4e7',
    '--chart-axis': '#3f3f46',
    '--chart-surface': '#ffffff',
    '--text-secondary': '#3f3f46',
    '--text-muted': '#52525b',
    '--text-primary': '#18181b',
    '--color-accent-600': '#7f317f',
};

function cssVar(name) {
    if (typeof window === 'undefined' || !document?.documentElement) return FALLBACKS[name];
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || FALLBACKS[name];
}

// Theme-resolved chart chrome. Use these instead of hex literals:
//   grid     — CartesianGrid stroke (see gridProps())
//   axis     — axis lines
//   tick     — tick labels, crosshair cursors, neutral reference lines
//   muted    — de-emphasised marks ("other" series, disabled dots)
//   label    — axis titles / annotation ink
//   surface  — card background (mark outlines, halo rings behind dots)
//   accent   — brand accent (selected / highlighted mark)
export function getChartTheme() {
    return {
        grid: cssVar('--chart-grid'),
        axis: cssVar('--chart-axis'),
        tick: cssVar('--text-secondary'),
        muted: cssVar('--text-muted'),
        label: cssVar('--text-primary'),
        surface: cssVar('--chart-surface'),
        accent: cssVar('--color-accent-600'),
    };
}

// Spread into <CartesianGrid {...gridProps()} />.
export function gridProps() {
    return { stroke: getChartTheme().grid, strokeDasharray: '3 3' };
}

// Dashed crosshair cursor for line/scatter tooltips:
//   <Tooltip cursor={cursorProps()} ... />
export function cursorProps() {
    return { stroke: getChartTheme().tick, strokeWidth: 1, strokeDasharray: '4 4' };
}

// Spread into recharts <Tooltip {...tooltipProps()} content={<... />} />:
// the standard hover cursor wash, no animation, and a wrapper that beats
// the chart chrome's stacking context.
export function tooltipProps() {
    return {
        isAnimationActive: false,
        wrapperStyle: { outline: 'none', zIndex: 100 },
        cursor: { fill: 'rgba(113, 113, 122, 0.08)' },
    };
}

// As tooltipProps, but for line/area charts, where the hover cursor reads as a
// vertical rule on the active x position rather than a band fill.
export function lineTooltipProps() {
    return {
        ...tooltipProps(),
        cursor: { stroke: getChartTheme().axis, strokeWidth: 1, strokeDasharray: '4 4' },
    };
}
