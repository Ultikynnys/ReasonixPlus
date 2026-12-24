import { describe, expect, it } from "vitest";
import { clipConsoleOutput, reduceConsoleOutput } from "../src/tools/shell/console-output.js";
import type { RunCommandResult } from "../src/tools/shell/exec.js";
import { applyOutputFilter } from "../src/tools/shell/output-filter.js";

const ESC = String.fromCharCode(27);

function result(output: string, exitCode = 0, truncated = false): RunCommandResult {
  return { exitCode, output, truncated, timedOut: false };
}

describe("reduceConsoleOutput", () => {
  it("strips ANSI and collapses carriage-return progress to the surviving frame", () => {
    const raw = `${ESC}[32m10%${ESC}[0m\r20%\r30%\nfailed\n`;
    const reduced = reduceConsoleOutput(raw);
    expect(reduced.output).toBe("30%\nfailed\n");
    expect(reduced.ansiCharsRemoved).toBeGreaterThan(0);
    expect(reduced.progressFramesRemoved).toBe(2);
    expect(reduced.omitted).toBe(true);
  });

  it("keeps CRLF line endings from swallowing the line text", () => {
    const reduced = reduceConsoleOutput("first\r\nsecond\r\n");
    expect(reduced.output).toBe("first\nsecond\n");
    expect(reduced.progressFramesRemoved).toBe(0);
    expect(reduced.omitted).toBe(false);
  });

  it("collapses repeated non-error lines but preserves repeated error lines", () => {
    const repeated = "same generated output line\n".repeat(5);
    const reduced = reduceConsoleOutput(repeated);
    expect(reduced.output).toBe("same generated output line [repeated 5 times]\n");
    expect(reduced.duplicateLinesRemoved).toBe(4);

    const errors = "error: same failure\n".repeat(4);
    expect(reduceConsoleOutput(errors).output).toBe(errors);
  });

  it("trims blank-line runs and outer blank lines", () => {
    const reduced = reduceConsoleOutput("\n\n\na\n\n\n\nb\n\n");
    expect(reduced.output).toBe("a\n\n\nb\n");
    expect(reduced.blankLinesRemoved).toBeGreaterThan(0);
  });

  it("caps one pathological line while keeping both ends", () => {
    const raw = `start-${"x".repeat(5_000)}-END`;
    const reduced = reduceConsoleOutput(raw);
    expect(reduced.longLinesTruncated).toBe(1);
    expect(reduced.output.startsWith("start-")).toBe(true);
    expect(reduced.output.endsWith("-END")).toBe(true);
    expect(reduced.output).toContain("chars omitted");
    expect(reduced.output.length).toBeLessThan(2_200);
  });

  it("does not split surrogate pairs when capping a long line", () => {
    const raw = "😀".repeat(3_000);
    const reduced = reduceConsoleOutput(raw);
    expect(reduced.output).toContain("chars omitted");
    expect(reduced.output).not.toContain("\ufffd");
    expect(Buffer.from(reduced.output, "utf8").toString("utf8")).toBe(reduced.output);
  });

  it("is a no-op for ordinary clean console output", () => {
    const raw = "Tests 4 passed (4)\n  Duration 1.2s";
    const reduced = reduceConsoleOutput(raw);
    expect(reduced.changed).toBe(false);
    expect(reduced.omitted).toBe(false);
    expect(reduced.output).toBe(raw);
  });
});

describe("clipConsoleOutput", () => {
  it("keeps the tail of a successful oversized output", () => {
    const raw = `HEAD-${"a".repeat(5_000)}-TAIL`;
    const clipped = clipConsoleOutput(raw, 1_000);
    expect(clipped.truncated).toBe(true);
    expect(clipped.text.startsWith("HEAD-")).toBe(true);
    expect(clipped.text.endsWith("-TAIL")).toBe(true);
  });

  it("keeps a middle error line plus the tail on a failed oversized output", () => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) lines.push(`filler line ${i} ${"z".repeat(40)}`);
    lines[200] = "error: middle build failure";
    lines.push("fatal: final failure at tail");
    const raw = lines.join("\n");
    const clipped = clipConsoleOutput(raw, 1_000, { failed: true });
    expect(clipped.truncated).toBe(true);
    expect(clipped.text).toContain("error: middle build failure");
    expect(clipped.text).toContain("fatal: final failure at tail");
  });
});

describe("applyOutputFilter generic fallback", () => {
  it("reduces unrecognized command output instead of passing ANSI and progress through", () => {
    const raw = `${ESC}[31mboom${ESC}[0m\n10%\r20%\r30%\n`;
    const filtered = applyOutputFilter(["python", "script.py"], result(raw));
    expect(filtered.filter.mode).toBe("filtered");
    expect(filtered.filter.generic).toBe(true);
    expect(filtered.result.output).toBe("boom\n30%\n");
    expect(filtered.filter.omitted).toBe(true);
  });

  it("leaves clean unrecognized output unchanged", () => {
    const raw = "plain output\n";
    const filtered = applyOutputFilter(["node", "script.mjs"], result(raw));
    expect(filtered.filter.mode).toBe("passthrough");
    expect(filtered.result.output).toBe(raw);
  });

  it("can reduce a truncated preview without reviving the skipped semantic filter", () => {
    const raw = `${ESC}[32mok${ESC}[0m\n`;
    const filtered = applyOutputFilter(["npx", "vitest", "run"], result(raw, 0, true));
    expect(filtered.filter.mode).toBe("filtered");
    expect(filtered.filter.generic).toBe(true);
    expect(filtered.filter.warning).toContain("raw preview was truncated");
    expect(filtered.result.output).toBe("ok\n");
  });
});
