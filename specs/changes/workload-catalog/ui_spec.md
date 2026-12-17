# Workload catalog (UI/UX spec)

Conforms strictly to `skills/style.md` (editorial light theme, `surface-light`, `zinc-*` neutrals, `accent-*` brand plum, `max-w-6xl` container, `rounded-2xl`/`rounded-3xl` panels, `rounded-full` pill controls, shared `src/components/ui/` primitives).

## Entry point

- **Footer (`SiteFooter.jsx`)**: Under the **Explore** column, add **Workload catalog** (`?view=workload-catalog`) alongside the existing view links and before `Submit a run` / `Upload runs`. No changes to `SiteHeader` or `PrismHome`.

## Catalog overview (`?view=workload-catalog`)

- **Header**: `PageHeader` with kicker `Reference workloads`, title `Workload catalog`, concise subtitle referencing `kubernetes-sigs/inference-perf`, `<- Home` back button, `View on GitHub` secondary pill button, and `ShareLinkButton`.
- **Filter bar**: `ToggleGroup` for category (`All`, `Agentic`, `Interactive`, `Reasoning`, `Batch`) with item counts, paired with a quiet sync note (`Synced N of 7 configs from inference-perf` or `Showing bundled snapshot`).
- **Card grid**: 1 / 2 / 3 responsive columns matching `PrismHome`'s toolkit card styling (monochrome icon tile transitioning to `accent-*` on hover, no rainbow icons). Each card displays:
  - Kind `Badge` (`Synthetic` neutral, `Trace replay` brand).
  - Pattern kicker, title (stretched link to detail view for native open-in-new-tab and keyboard access), and short description.
  - 4-column compact metric strip (`ISL`, `OSL`, `P/D`, `Turns`) in `font-mono tabular-nums` with full mean/max tooltips.
  - Footer row with external `Source` link to GitHub and `View profile ->` cue.
- **Comparison table**: Editorial `rounded-2xl` horizontal-scroll table with workloads as rows and single-line headers (`Workload`, `Type`, `Sys prompt`, `ISL (mean / max)`, `OSL (mean / max)`, `P/D ratio`, `Turns`, `Wait / turn`, `Target SLOs`).

## Workload detail (`?view=workload-catalog&workload=<id>`)

- **Header**: `PageHeader` with kind kicker, workload title, description, pattern `Badge`, `<- Workload catalog` back button (via `backLabel="Workload catalog"`), `Source` secondary pill button, and `ShareLinkButton`.
- **Source path**: Subtle monospace upstream directory path (`kubernetes-sigs/inference-perf/workload-catalog/<dir>`) above the KPI strip.
- **Hero KPI strip**: 4 `KpiTile` cards (`ISL (mean / max)`, `OSL (mean / max)`, `Prefill / decode`, `Turns (mean)` / `Calls / session`).
- **Overview & optimization map**: Two-column `Panel variant="editorial"` layout with narrative + system impact bullets on the left, and `suitable_optimizations` on the right (interactive links to matching Prism well-lit path views where available, plus `Agentic serving` on agentic workloads).
- **Configuration variables**: Full `min / mean / max / std dev` (and `distribution` for synthetic profiles) table plus scalar metadata row (`Multi-turn`, `Model temperature`, `Type-token ratio`, `Schema kind`). Trace-replay profiles include a concise replay-cap caveat and an **Agentic characteristics** panel covering the 7 corpus ratios/averages.
- **Recommended SLOs**: Shown when `metadata.slos` is present, displaying metric, percentile, threshold, and concise justification.
- **Models, datasets & repository artifacts**: Two-column editorial panels listing representative models, labeled reference dataset links, direct links to `config.json`, `inference-perf.yaml`, and `README.md`, and a copyable `inference-perf --config_file inference-perf.yaml` command snippet.
- **Unknown ID**: Renders `EmptyState` with a primary `Browse all workloads` button.
