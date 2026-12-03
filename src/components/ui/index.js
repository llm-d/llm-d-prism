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

// Prism UI primitives. The contract for using (and extending) these lives in
// skills/style.md — read it before adding UI.

export { Button } from './Button';
export { Badge, StatusChip, VisibilityChip } from './Badge';
export { Modal } from './Modal';
export { useFocusTrap, focusableWithin } from './useFocusTrap';
export { Input, Select, Textarea, Checkbox, Label } from './FormControls';
export { Panel } from './Panel';
export { StatCard } from './StatCard';
export { Spinner, LoadingState } from './Spinner';
export { EmptyState } from './EmptyState';
export { PageHeader, ShareLinkButton } from './PageHeader';
export { WellLitHeader } from './WellLitHeader';
export { ToggleGroup } from './ToggleGroup';
export { StatPills } from './StatPills';
export { SectionLabel } from './SectionLabel';
export { FactCell } from './FactCell';
export { GoogleMark } from './BrandMarks';
export { InlineSelect } from './InlineSelect';
export { Tabs, TabPanel } from './Tabs';
export { FilterPill } from './FilterPill';
export { Switch } from './Switch';

export {
    ChartContainer,
    ChartFilterRow,
    ChartFilterGroup,
    ChartCapControl,
} from './charts/ChartContainer';
export { ChartTooltip, ChartTooltipRow } from './charts/ChartTooltip';
export {
    ChartLegend,
    SeriesMarkerSvg,
    SeriesLineSwatch,
    SeriesPercentileLegend,
    CustomSeriesDot,
    PercentileLegendKey,
    getSeriesShape,
} from './charts/ChartLegend';
export { ChartXAxis, ChartYAxis } from './charts/Axis';
export { SafeResponsiveContainer } from './charts/SafeResponsiveContainer';
export { TimeSeriesLineChart, MAX_SERIES } from './charts/TimeSeriesLineChart';
export { CHART_SERIES, seriesColor, CHART_SERIES_OTHER, CHART_STATUS, resolveSeriesColor } from './charts/palette';
export { getChartTheme, gridProps, cursorProps, tooltipProps, lineTooltipProps } from './charts/theme';
export { getAxisConfig } from './charts/utils';
