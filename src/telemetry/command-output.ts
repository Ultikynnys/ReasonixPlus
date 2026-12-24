import { join } from "node:path";
import { appendJsonlLine, readJsonlLines } from "../core/jsonl.js";
import { reasonixHome } from "../reasonix-home.js";
import { countTokensBounded } from "../tokenizer.js";
import type { OutputFilterMode } from "../tools/shell/output-filter.js";

export type OutputFilterKind = "semantic" | "generic" | "none";

export interface CommandOutputMetric {
  timestamp: string;
  commandFamily: string;
  mode: OutputFilterMode;
  rawChars: number;
  shownChars: number;
  rawTokens: number;
  shownTokens: number;
  durationMs: number;
  exitCode: number | null;
  recoveryAvailable: boolean;
  recoveryComplete: boolean | null;
  /** Captured size before filtering and model-facing clipping. */
  preCapChars?: number;
  preCapTokens?: number;
  /** Complete output bytes observed before the capture ceiling. */
  totalOutputBytes?: number;
  /** Output size after filtering, before model-facing clipping. */
  filteredChars?: number;
  filteredTokens?: number;
  truncated?: boolean;
  captureTruncated?: boolean;
  ansiCharsRemoved?: number;
  progressFramesRemoved?: number;
  controlCharsRemoved?: number;
  duplicateLinesRemoved?: number;
  blankLinesRemoved?: number;
  longLinesTruncated?: number;
  filterAttempted?: boolean;
  filterKind?: OutputFilterKind;
  filterOmitted?: boolean;
  genericReduction?: boolean;
  filterWarning?: string;
  recoveryBytes?: number;
  recoveryTotalBytes?: number;
}

export interface CommandOutputSummary {
  commands: number;
  rawTokens: number;
  shownTokens: number;
  reducedTokens: number;
  recoveryAvailable: number;
  byFamily: Record<string, number>;
  byMode: Record<OutputFilterMode, number>;
  preCapTokens: number;
  filteredTokens: number;
  filterSavingsTokens: number;
  semanticSavingsTokens: number;
  genericSavingsTokens: number;
  truncationSavingsTokens: number;
  truncated: number;
  captureTruncated: number;
  filterAttempted: number;
  byFilterKind: Record<OutputFilterKind, number>;
  genericReductions: number;
  filterOmitted: number;
  ansiCharsRemoved: number;
  progressFramesRemoved: number;
  recoveryBytes: number;
  recoveryTotalBytes: number;
}

export function commandOutputTelemetryPath(homeDirOverride?: string): string {
  return join(reasonixHome(homeDirOverride), "telemetry", "command-output.jsonl");
}

export function estimateOutputTokens(text: string): number {
  return countTokensBounded(text);
}

export function appendCommandOutputMetric(
  metric: CommandOutputMetric,
  path = commandOutputTelemetryPath(),
): void {
  appendJsonlLine(path, metric);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFilterKind(value: unknown): value is OutputFilterKind {
  return value === "semantic" || value === "generic" || value === "none";
}

function isMetric(raw: unknown): raw is CommandOutputMetric {
  if (!raw || typeof raw !== "object") return false;
  const value = raw as Partial<CommandOutputMetric>;
  return (
    typeof value.commandFamily === "string" &&
    (value.mode === "filtered" || value.mode === "degraded" || value.mode === "passthrough") &&
    isFiniteNumber(value.rawTokens) &&
    isFiniteNumber(value.shownTokens)
  );
}

export function summarizeCommandOutputMetrics(
  path = commandOutputTelemetryPath(),
  opts: { since?: number } = {},
): CommandOutputSummary {
  const metrics = readJsonlLines(path, isMetric);
  const summary: CommandOutputSummary = {
    commands: 0,
    rawTokens: 0,
    shownTokens: 0,
    reducedTokens: 0,
    recoveryAvailable: 0,
    byFamily: {},
    byMode: { filtered: 0, degraded: 0, passthrough: 0 },
    preCapTokens: 0,
    filteredTokens: 0,
    filterSavingsTokens: 0,
    semanticSavingsTokens: 0,
    genericSavingsTokens: 0,
    truncationSavingsTokens: 0,
    truncated: 0,
    captureTruncated: 0,
    filterAttempted: 0,
    byFilterKind: { semantic: 0, generic: 0, none: 0 },
    genericReductions: 0,
    filterOmitted: 0,
    ansiCharsRemoved: 0,
    progressFramesRemoved: 0,
    recoveryBytes: 0,
    recoveryTotalBytes: 0,
  };
  const count = (value: unknown): number => (isFiniteNumber(value) ? value : 0);
  // `since` scopes the summary to one session's lifetime (epoch ms): the JSONL
  // is shared across sessions, and per-session consumers (the desktop statusbar
  // chip) must not aggregate other sessions' history. Metrics whose timestamp
  // is missing or unparseable are excluded from a scoped summary — they cannot
  // be attributed to this session, and including them would silently rebuild
  // the all-time aggregate this option exists to avoid.
  const since = opts.since;
  const inSession = (metric: CommandOutputMetric): boolean => {
    if (since === undefined) return true;
    const ts = Date.parse(metric.timestamp);
    return Number.isFinite(ts) && ts >= since;
  };
  for (const metric of metrics) {
    if (!inSession(metric)) continue;
    summary.commands++;
    summary.rawTokens += metric.rawTokens;
    summary.shownTokens += metric.shownTokens;
    summary.recoveryAvailable += metric.recoveryAvailable ? 1 : 0;
    summary.byFamily[metric.commandFamily] = (summary.byFamily[metric.commandFamily] ?? 0) + 1;
    summary.byMode[metric.mode]++;

    const filterKind: OutputFilterKind = isFilterKind(metric.filterKind)
      ? metric.filterKind
      : metric.genericReduction === true
        ? "generic"
        : metric.mode !== "passthrough"
          ? "semantic"
          : "none";
    summary.byFilterKind[filterKind]++;
    summary.preCapTokens += isFiniteNumber(metric.preCapTokens)
      ? metric.preCapTokens
      : metric.rawTokens;
    summary.truncated += metric.truncated === true ? 1 : 0;
    summary.captureTruncated += metric.captureTruncated === true ? 1 : 0;
    summary.filterAttempted += metric.filterAttempted === true ? 1 : 0;
    summary.genericReductions += metric.genericReduction === true ? 1 : 0;
    summary.filterOmitted += metric.filterOmitted === true ? 1 : 0;
    summary.ansiCharsRemoved += count(metric.ansiCharsRemoved);
    summary.progressFramesRemoved += count(metric.progressFramesRemoved);
    summary.recoveryBytes += count(metric.recoveryBytes);
    summary.recoveryTotalBytes += count(metric.recoveryTotalBytes);

    const metricFilteredTokens = metric.filteredTokens;
    const hasFilterSplit = isFiniteNumber(metricFilteredTokens);
    const filteredTokens = hasFilterSplit ? metricFilteredTokens : metric.shownTokens;
    summary.filteredTokens += filteredTokens;
    const totalSaved = Math.max(0, metric.rawTokens - metric.shownTokens);
    const filterSaved = hasFilterSplit
      ? Math.max(0, metric.rawTokens - filteredTokens)
      : filterKind === "none"
        ? 0
        : totalSaved;
    const truncationSaved = hasFilterSplit
      ? Math.max(0, filteredTokens - metric.shownTokens)
      : filterKind === "none"
        ? totalSaved
        : 0;
    summary.filterSavingsTokens += filterSaved;
    summary.truncationSavingsTokens += truncationSaved;
    if (filterKind === "generic") {
      summary.genericSavingsTokens += filterSaved;
    } else if (filterKind === "semantic") {
      summary.semanticSavingsTokens += filterSaved;
    }
  }
  summary.reducedTokens = Math.max(0, summary.rawTokens - summary.shownTokens);
  return summary;
}
