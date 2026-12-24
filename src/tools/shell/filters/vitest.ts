import { stripAnsi } from "../declarative-filter.js";
import type { OutputFilterResult } from "../output-filter.js";

const VITEST_SIGNAL =
  /(?:^|\s)(?:FAIL|×|✗|❯|Error|TypeError|ReferenceError|SyntaxError|Unhandled|Test Files|Tests|Duration|failed|passed)\b|[A-Za-z0-9_./\\-]+\.(?:test|spec)\.[cm]?[jt]sx?:\d+/i;

function partialVitestFallback(clean: string): string {
  const lines = clean.split(/\r?\n/);
  const kept = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (VITEST_SIGNAL.test(lines[i] ?? "")) kept.add(i);
  }
  for (let i = Math.max(0, lines.length - 20); i < lines.length; i++) kept.add(i);
  return lines
    .filter((_, index) => kept.has(index))
    .join("\n")
    .trim();
}

export function filterVitest(raw: string): OutputFilterResult {
  const clean = stripAnsi(raw);
  const summary = clean.match(/^\s*Tests\s+(.+)$/m);
  if (!summary) {
    const partial = partialVitestFallback(clean);
    const output = partial && partial.length < clean.trim().length ? partial : clean;
    return {
      commandFamily: "vitest",
      mode: "degraded",
      output,
      warning: "Vitest summary not recognized; kept signal lines and tail",
      omitted: output !== clean || clean !== raw,
    };
  }
  const failedBlocks: string[] = [];
  const lines = clean.split(/\r?\n/);
  let current: string[] | null = null;
  for (const line of lines) {
    if (/^\s*(?:FAIL|×|❯)\s/.test(line)) {
      if (current) failedBlocks.push(current.join("\n"));
      current = [line.trimEnd()];
      continue;
    }
    if (current && (/^\s+/.test(line) || line.trim() === "")) {
      current.push(line.trimEnd());
      continue;
    }
    if (current) {
      failedBlocks.push(current.join("\n"));
      current = null;
    }
  }
  if (current) failedBlocks.push(current.join("\n"));
  const skipped = clean.match(/^\s*(?:Test Files|Tests).*skipped.*$/gm) ?? [];
  const omittedFailures = Math.max(0, failedBlocks.length - 10);
  const body = [
    ...failedBlocks.slice(0, 10),
    ...(omittedFailures > 0 ? [`[... ${omittedFailures} more failure blocks omitted ...]`] : []),
    `Tests ${summary[1]!.trim()}`,
    ...skipped,
  ]
    .join("\n")
    .trim();
  if (!body || body.length >= clean.trim().length) {
    return { commandFamily: "vitest", mode: "passthrough", output: raw, omitted: false };
  }
  return { commandFamily: "vitest", mode: "filtered", output: body, omitted: true };
}
