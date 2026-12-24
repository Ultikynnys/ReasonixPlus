import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendCommandOutputMetric,
  estimateOutputTokens,
  summarizeCommandOutputMetrics,
} from "../src/telemetry/command-output.js";
import { countTokensBounded } from "../src/tokenizer.js";

describe("command output telemetry", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reasonix-command-output-"));
    path = join(dir, "metrics.jsonl");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("delegates bounded estimation to the project tokenizer", () => {
    for (const output of ["", "hello world", "x".repeat(10_000)]) {
      expect(estimateOutputTokens(output)).toBe(countTokensBounded(output));
    }
  });

  it("aggregates reductions without persisting raw output", () => {
    appendCommandOutputMetric(
      {
        timestamp: new Date(0).toISOString(),
        commandFamily: "vitest",
        mode: "filtered",
        rawChars: 1000,
        shownChars: 100,
        rawTokens: 250,
        shownTokens: 25,
        durationMs: 12,
        exitCode: 0,
        recoveryAvailable: true,
        recoveryComplete: true,
      },
      path,
    );
    appendCommandOutputMetric(
      {
        timestamp: new Date(1).toISOString(),
        commandFamily: "typescript",
        mode: "degraded",
        rawChars: 100,
        shownChars: 120,
        rawTokens: 20,
        shownTokens: 22,
        durationMs: 2,
        exitCode: 1,
        recoveryAvailable: false,
        recoveryComplete: null,
      },
      path,
    );
    expect(summarizeCommandOutputMetrics(path)).toEqual({
      commands: 2,
      rawTokens: 270,
      shownTokens: 47,
      reducedTokens: 223,
      recoveryAvailable: 1,
      byFamily: { vitest: 1, typescript: 1 },
      byMode: { filtered: 1, degraded: 1, passthrough: 0 },
      preCapTokens: 270,
      filteredTokens: 47,
      filterSavingsTokens: 225,
      semanticSavingsTokens: 225,
      genericSavingsTokens: 0,
      truncationSavingsTokens: 0,
      truncated: 0,
      captureTruncated: 0,
      filterAttempted: 0,
      byFilterKind: { semantic: 2, generic: 0, none: 0 },
      genericReductions: 0,
      filterOmitted: 0,
      ansiCharsRemoved: 0,
      progressFramesRemoved: 0,
      recoveryBytes: 0,
      recoveryTotalBytes: 0,
    });
  });

  it("attributes legacy passthrough savings to truncation and ignores invalid filter kinds", () => {
    appendCommandOutputMetric(
      {
        timestamp: new Date(1).toISOString(),
        commandFamily: "node",
        mode: "passthrough",
        rawChars: 400,
        shownChars: 160,
        rawTokens: 100,
        shownTokens: 40,
        durationMs: 3,
        exitCode: 0,
        recoveryAvailable: false,
        recoveryComplete: null,
        filterKind: "invalid" as never,
      },
      path,
    );
    const summary = summarizeCommandOutputMetrics(path);
    expect(summary.commands).toBe(1);
    expect(summary.byFilterKind).toEqual({ semantic: 0, generic: 0, none: 1 });
    expect(summary.filterSavingsTokens).toBe(0);
    expect(summary.semanticSavingsTokens).toBe(0);
    expect(summary.genericSavingsTokens).toBe(0);
    expect(summary.truncationSavingsTokens).toBe(60);
  });

  it("scopes a since-windowed summary to metrics appended inside that window", () => {
    appendCommandOutputMetric(
      {
        timestamp: new Date(1_000).toISOString(),
        commandFamily: "vitest",
        mode: "filtered",
        rawChars: 1000,
        shownChars: 100,
        rawTokens: 250,
        shownTokens: 25,
        durationMs: 12,
        exitCode: 0,
        recoveryAvailable: true,
        recoveryComplete: true,
      },
      path,
    );
    appendCommandOutputMetric(
      {
        timestamp: new Date(2_000).toISOString(),
        commandFamily: "typescript",
        mode: "filtered",
        rawChars: 500,
        shownChars: 50,
        rawTokens: 100,
        shownTokens: 10,
        durationMs: 5,
        exitCode: 0,
        recoveryAvailable: false,
        recoveryComplete: null,
      },
      path,
    );
    appendCommandOutputMetric(
      {
        // Unparseable timestamps cannot be attributed to the session and are
        // excluded rather than silently re-aggregated.
        timestamp: "not-a-date",
        commandFamily: "git-status",
        mode: "passthrough",
        rawChars: 10,
        shownChars: 10,
        rawTokens: 5,
        shownTokens: 5,
        durationMs: 1,
        exitCode: 0,
        recoveryAvailable: false,
        recoveryComplete: null,
      },
      path,
    );

    // All-time (no window): every metric counts.
    expect(summarizeCommandOutputMetrics(path).commands).toBe(3);
    // Window anchored between the first and second metric: only the second.
    expect(summarizeCommandOutputMetrics(path, { since: 1_500 })).toEqual({
      commands: 1,
      rawTokens: 100,
      shownTokens: 10,
      reducedTokens: 90,
      recoveryAvailable: 0,
      byFamily: { typescript: 1 },
      byMode: { filtered: 1, degraded: 0, passthrough: 0 },
      preCapTokens: 100,
      filteredTokens: 10,
      filterSavingsTokens: 90,
      semanticSavingsTokens: 90,
      genericSavingsTokens: 0,
      truncationSavingsTokens: 0,
      truncated: 0,
      captureTruncated: 0,
      filterAttempted: 0,
      byFilterKind: { semantic: 1, generic: 0, none: 0 },
      genericReductions: 0,
      filterOmitted: 0,
      ansiCharsRemoved: 0,
      progressFramesRemoved: 0,
      recoveryBytes: 0,
      recoveryTotalBytes: 0,
    });
    // Boundary is inclusive: a metric stamped exactly at `since` belongs.
    expect(summarizeCommandOutputMetrics(path, { since: 1_000 }).commands).toBe(2);
  });

  it("separates semantic, generic, and truncation savings", () => {
    appendCommandOutputMetric(
      {
        timestamp: new Date(1_000).toISOString(),
        commandFamily: "vitest",
        mode: "filtered",
        rawChars: 1000,
        shownChars: 300,
        rawTokens: 200,
        shownTokens: 80,
        preCapChars: 1000,
        preCapTokens: 210,
        filteredChars: 300,
        filteredTokens: 80,
        filterAttempted: true,
        filterKind: "semantic",
        filterOmitted: true,
        truncated: false,
        ansiCharsRemoved: 3,
        progressFramesRemoved: 2,
        recoveryBytes: 1000,
        recoveryTotalBytes: 1200,
        durationMs: 10,
        exitCode: 1,
        recoveryAvailable: true,
        recoveryComplete: true,
      },
      path,
    );
    appendCommandOutputMetric(
      {
        timestamp: new Date(2_000).toISOString(),
        commandFamily: "node",
        mode: "filtered",
        rawChars: 800,
        shownChars: 200,
        rawTokens: 150,
        shownTokens: 50,
        preCapChars: 800,
        preCapTokens: 150,
        filteredChars: 200,
        filteredTokens: 50,
        filterAttempted: true,
        filterKind: "generic",
        genericReduction: true,
        filterOmitted: true,
        truncated: false,
        ansiCharsRemoved: 20,
        progressFramesRemoved: 5,
        durationMs: 8,
        exitCode: 0,
        recoveryAvailable: false,
        recoveryComplete: null,
      },
      path,
    );
    appendCommandOutputMetric(
      {
        timestamp: new Date(3_000).toISOString(),
        commandFamily: "node",
        mode: "passthrough",
        rawChars: 1200,
        shownChars: 400,
        rawTokens: 300,
        shownTokens: 100,
        preCapChars: 1200,
        preCapTokens: 300,
        filteredChars: 1200,
        filteredTokens: 300,
        filterAttempted: true,
        filterKind: "none",
        truncated: true,
        captureTruncated: true,
        durationMs: 5,
        exitCode: 0,
        recoveryAvailable: false,
        recoveryComplete: null,
      },
      path,
    );

    const summary = summarizeCommandOutputMetrics(path);
    expect(summary.rawTokens).toBe(650);
    expect(summary.shownTokens).toBe(230);
    expect(summary.reducedTokens).toBe(420);
    expect(summary.preCapTokens).toBe(660);
    expect(summary.filteredTokens).toBe(430);
    expect(summary.filterSavingsTokens).toBe(220);
    expect(summary.semanticSavingsTokens).toBe(120);
    expect(summary.genericSavingsTokens).toBe(100);
    expect(summary.truncationSavingsTokens).toBe(200);
    expect(summary.truncated).toBe(1);
    expect(summary.captureTruncated).toBe(1);
    expect(summary.filterAttempted).toBe(3);
    expect(summary.byFilterKind).toEqual({ semantic: 1, generic: 1, none: 1 });
    expect(summary.genericReductions).toBe(1);
    expect(summary.filterOmitted).toBe(2);
    expect(summary.ansiCharsRemoved).toBe(23);
    expect(summary.progressFramesRemoved).toBe(7);
    expect(summary.recoveryBytes).toBe(1000);
    expect(summary.recoveryTotalBytes).toBe(1200);
  });
});
