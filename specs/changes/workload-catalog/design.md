# Workload catalog (Engineering design)

## Backend & storage

None. No backend routes, GCS buckets, or database schemas are added or changed.

## Frontend modules

- **`src/data/workloadCatalog.js`**
  - Exports static `WORKLOAD_CATALOG` containing all 7 upstream workloads synced to `kubernetes-sigs/inference-perf/main/workload-catalog` so the initial render is instant and offline-safe.
  - Supports both upstream schemas (`synthetic` and `trace-replay`) via `mergeWorkloadConfig(workload, config)`.
  - Exports `resolveWorkloadId(rawId)` to normalize canonical directory slugs and legacy `workload-catalog-app` aliases (`deep-thinking` -> `reasoning`, `batch-summarization` -> `batch-summarization-rag`, `synthetic-data-generation` -> `batch-synthetic-data-generation`).
  - Exports `loadLiveWorkloadCatalog(fetchImpl)` with in-memory session caching and in-flight deduplication across parallel fetches to `raw.githubusercontent.com/kubernetes-sigs/inference-perf/main/workload-catalog/<dir>/config.json`.
  - Exports deterministic display formatters (`formatTokens`, `formatCount`, `formatDurationSeconds`, `formatLatencyMs`, `formatRatio`, `formatPercent`, `formatDistribution`, `formatSloKey`) and `OPTIMIZATION_PATHS` / `pathForOptimization`.
- **`src/components/WorkloadCatalog.jsx`**
  - Replaces the legacy iframe wrapper. Lazily loaded via existing `React.lazy` import in `src/App.jsx` so the landing bundle stays untouched.
  - Reads `selectedWorkload` passed from `App.jsx` (`navigationParams.workload`) and delegates navigation to `onNavigate('workload-catalog', { workload })` so `history.pushState`, browser Back/Forward, and scroll-to-top all stay unified.
- **`src/components/layout/navigation.js` & `src/App.jsx`**
  - Adds `workload` to `readNavigationParams`.
  - Adds an explicit `to === 'workload-catalog'` branch in `planNavigation` so opening a profile writes `?workload=<id>` and clicking **Workload catalog** from a detail page clears `?workload=`.
  - Leaving `workload-catalog` continues to strip `workload` via `LEADERBOARD_PARAMS`.
- **`src/components/layout/SiteFooter.jsx`**
  - Adds `{link('workload-catalog', 'Workload catalog')}` to the **Explore** column.

## Verification

- Unit tests in `src/data/workloadCatalog.test.js` and `src/components/layout/navigation.test.js`.
- `npm run type-check`, `npx eslint` on touched files, `npm test`, and `npm run build`.
- Style contract ratchet greps from `skills/style.md`.
- Visual inspection in headless Chrome across Home (footer link), catalog overview (desktop + mobile), category filtering, synthetic detail view, and `agentic-trace-replay` detail view.
