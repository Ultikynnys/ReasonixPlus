import { stripAnsi } from "../declarative-filter.js";
import type { OutputFilterResult } from "../output-filter.js";

export function filterDiagnostics(
  raw: string,
  family: string,
  diagnostic: RegExp | readonly RegExp[],
): OutputFilterResult {
  const clean = stripAnsi(raw);
  if (!clean.trim())
    return { commandFamily: family, mode: "passthrough", output: raw, omitted: false };
  const patterns = Array.isArray(diagnostic) ? diagnostic : [diagnostic];
  const groups = new Map<string, string[]>();
  let matched = 0;
  for (const line of clean.split(/\r?\n/)) {
    let match: RegExpExecArray | null = null;
    for (const pattern of patterns) {
      match = pattern.exec(line);
      if (match) break;
    }
    if (!match) continue;
    matched++;
    const file = match[1] ?? "unknown";
    const item = `${match[2]}:${match[3]} ${match[5]} ${match[6]}`;
    const current = groups.get(file) ?? [];
    current.push(item);
    groups.set(file, current);
  }
  if (matched === 0) {
    const signals = clean
      .split(/\r?\n/)
      .filter((line) => /\b(?:errors?|warnings?|TS\d+)\b/i.test(line));
    const partial = signals.join("\n").trim();
    const output = partial && partial.length < clean.trim().length ? partial : clean;
    return {
      commandFamily: family,
      mode: "degraded",
      output,
      warning: `${family} diagnostics not recognized; kept signal lines`,
      omitted: output !== clean || clean !== raw,
    };
  }
  const lines = [`${matched} ${family} diagnostic${matched === 1 ? "" : "s"}`];
  for (const [file, diagnostics] of groups) {
    lines.push(`${file}:`);
    for (const item of diagnostics) lines.push(`  ${item}`);
  }
  return { commandFamily: family, mode: "filtered", output: lines.join("\n"), omitted: true };
}
