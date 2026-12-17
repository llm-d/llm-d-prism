# Workload catalog in Prism 3.0 (Product spec)

- **Status**: Draft for review (prototype on `feat/workload-catalog`)
- **Follows up on**: [Next-gen framing](../next-gen-framing/product_spec.md), which unlinked the legacy dark-theme iframe catalog so it could be rebuilt in the redesigned visual system.

## Context & problem

Prism previously exposed a workload catalog by embedding an external dark-theme Cloud Run app (`workload-catalog-app`) inside an iframe. After the Prism visual refresh, that route was left unlinked because the embedded app used legacy dark styling, drifted behind upstream `kubernetes-sigs/inference-perf/workload-catalog` (missing `agentic-trace-replay` and newer SLO metadata), and introduced a separate external hosting dependency.

Users still need a straightforward way inside Prism to inspect standardized workload profiles, compare token distributions and latency targets, and grab shareable links or upstream `inference-perf` configs without cluttering the primary header.

## Proposed solution

1. **Rebuild `WorkloadCatalog` natively inside Prism** using the light editorial design system (`skills/style.md`), retiring the external iframe and its hardcoded Cloud Run URL.
2. **Cover all 7 upstream workloads** from `kubernetes-sigs/inference-perf/main/workload-catalog` (`interactive-chat`, `code-generation`, `deep-research`, `agentic-trace-replay`, `reasoning`, `batch-summarization-rag`, `batch-synthetic-data-generation`), distinguishing synthetic distribution profiles from trace-replay profiles.
3. **Sync live `config.json` metadata with bundled fallback** so the catalog renders immediately on first paint, stays usable offline, and reflects upstream numeric updates without a Prism rebuild.
4. **Link from the footer's Explore section only** for now (`Workload catalog`), leaving the primary top navigation unchanged.
5. **Preserve existing bookmarks and share links** for `?view=workload-catalog&workload=<id>`, including legacy aliases (`deep-thinking`, `batch-summarization`, `synthetic-data-generation`).

## Non-goals

- Adding Workload catalog to the top navigation bar or Prism Home.
- Adding a backend proxy endpoint or caching layer (browser fetches `raw.githubusercontent.com` directly, matching `Milestone1Dashboard.jsx`).
- Modifying upstream `kubernetes-sigs/inference-perf` configs or deleting the legacy `workload-catalog-app` repository.

## Success criteria

- Visiting Prism and clicking **Workload catalog** under **Explore** in the footer opens the native light-theme catalog.
- Visitors can filter workloads by category, compare all profiles in the summary table, open any workload's detail profile, copy a shareable URL, and navigate directly to upstream GitHub artifacts or matching Prism well-lit paths.
- Legacy `?view=workload-catalog&workload=deep-thinking` (and other old aliases) resolve to the matching profile; unknown IDs render a clear empty state with a link back to the catalog.
