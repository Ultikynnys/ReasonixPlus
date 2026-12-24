import {
  capWithMarker,
  sanitizeTerminalText,
  sliceAlignedToCodepoint,
  sliceSuffixAlignedToCodepoint,
  stripAnsi,
} from "@reasonix/core-utils";

/** Per-line ceiling for model-visible console output. A single minified blob or
 *  runaway log line can otherwise dominate a tool result. */
export const MAX_CONSOLE_LINE_CHARS = 2_000;
const LONG_LINE_TAIL_CHARS = 400;
const MAX_CONSECUTIVE_BLANK_LINES = 2;
const MIN_DUPLICATE_RUN = 3;
const ERROR_LINE = /\b(?:error|failed|failure|exception|fatal|warning|panic)\b/i;

export interface ClipConsoleOptions {
  /** Failures reserve room for matching error lines from the omitted middle and a larger tail. */
  failed?: boolean;
  hint?: string;
}

export interface ClippedConsoleOutput {
  text: string;
  truncated: boolean;
  droppedChars: number;
}

/** Clip model-visible command output while keeping the tail, and on failures the last
 *  error lines hidden in the omitted middle. */
export function clipConsoleOutput(
  text: string,
  maxChars: number,
  opts: ClipConsoleOptions = {},
): ClippedConsoleOutput {
  if (text.length <= maxChars) return { text, truncated: false, droppedChars: 0 };
  if (!opts.failed) {
    return capWithMarker(text, maxChars, {
      keep: "head-tail",
      tailChars: Math.min(4_096, Math.floor(maxChars * 0.2)),
      hint: opts.hint,
    });
  }

  const markerReserve = 240;
  const budget = Math.max(0, maxChars - markerReserve);
  const errorBudget = Math.floor(budget * 0.2);
  const tailBudget = Math.floor(budget * 0.45);
  const headBudget = Math.max(0, budget - errorBudget - tailBudget);
  const head = sliceAlignedToCodepoint(text, headBudget);
  const tail = sliceSuffixAlignedToCodepoint(text, tailBudget);
  const omittedStart = head.length;
  const omittedEnd = Math.max(omittedStart, text.length - tail.length);
  const omitted = text.slice(omittedStart, omittedEnd);
  const errorLines = omitted.split(/\r?\n/).filter((line) => ERROR_LINE.test(line));

  const selected: string[] = [];
  let used = 0;
  for (let i = errorLines.length - 1; i >= 0 && used < errorBudget; i--) {
    let line = errorLines[i] ?? "";
    const room = errorBudget - used;
    if (line.length > room) line = sliceAlignedToCodepoint(line, room).trimEnd();
    if (!line) continue;
    selected.unshift(line);
    used += line.length + 1;
  }

  const omittedChars = Math.max(0, text.length - head.length - tail.length);
  if (selected.length === 0) {
    return capWithMarker(text, maxChars, {
      keep: "head-tail",
      tailChars: Math.min(Math.max(tailBudget, Math.floor(maxChars * 0.5)), maxChars),
      hint: opts.hint,
    });
  }

  const hint = opts.hint ? `: ${opts.hint}` : "";
  const body = `[... ${omittedChars} chars omitted${hint}; earlier errors kept below ...]\n${selected.join("\n")}\n\n[... tail ...]\n${tail}`;
  return {
    text: `${head}\n\n${body}`,
    truncated: true,
    droppedChars: omittedChars,
  };
}

export interface ConsoleReduction {
  output: string;
  changed: boolean;
  /** True when raw bytes were actually dropped from the model-visible body. */
  omitted: boolean;
  ansiCharsRemoved: number;
  progressFramesRemoved: number;
  controlCharsRemoved: number;
  duplicateLinesRemoved: number;
  longLinesTruncated: number;
  blankLinesRemoved: number;
}

function countChar(text: string, char: string): number {
  let count = 0;
  let at = text.indexOf(char);
  while (at >= 0) {
    count++;
    at = text.indexOf(char, at + 1);
  }
  return count;
}

function collapseProgress(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const cr = line.lastIndexOf("\r");
      return cr >= 0 ? line.slice(cr + 1) : line;
    })
    .join("\n");
}

function capLongLine(line: string): { line: string; truncated: boolean } {
  if (line.length <= MAX_CONSOLE_LINE_CHARS) return { line, truncated: false };
  const tailBudget = LONG_LINE_TAIL_CHARS;
  const headBudget = MAX_CONSOLE_LINE_CHARS - tailBudget;
  const head = sliceAlignedToCodepoint(line, headBudget);
  const tail = sliceSuffixAlignedToCodepoint(line, tailBudget);
  const omitted = Math.max(0, line.length - head.length - tail.length);
  return { line: `${head} …[${omitted} chars omitted]… ${tail}`, truncated: true };
}

/** Reduce terminal noise for model-visible command results while keeping error lines intact.
 *  Callers still hold the raw bytes for recovery when `omitted` is true. */
export function reduceConsoleOutput(raw: string): ConsoleReduction {
  const ansiStripped = stripAnsi(raw);
  const ansiCharsRemoved = raw.length - ansiStripped.length;
  const crlfNormalized = ansiStripped.replace(/\r\n/g, "\n");
  const progressFramesRemoved = countChar(crlfNormalized, "\r");
  const afterProgress = collapseProgress(crlfNormalized);
  const sanitized = sanitizeTerminalText(afterProgress);
  const controlCharsRemoved = afterProgress.length - sanitized.length;

  const kept: string[] = [];
  let duplicateLinesRemoved = 0;
  let longLinesTruncated = 0;
  let blankLinesRemoved = 0;
  let blankRun = 0;
  const hadTrailingNewline = sanitized.endsWith("\n");
  const lineSource = hadTrailingNewline ? sanitized.slice(0, -1) : sanitized;
  const lines = lineSource.split("\n");

  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      blankRun++;
      if (blankRun <= MAX_CONSECUTIVE_BLANK_LINES) kept.push(line);
      else blankLinesRemoved++;
      i++;
      continue;
    }
    blankRun = 0;

    let runEnd = i + 1;
    while (runEnd < lines.length && lines[runEnd] === line) runEnd++;
    const runLength = runEnd - i;
    const capped = capLongLine(line);
    if (capped.truncated) longLinesTruncated++;

    if (runLength >= MIN_DUPLICATE_RUN && !ERROR_LINE.test(line)) {
      const repeated = `${capped.line} [repeated ${runLength} times]`;
      if (repeated.length + 1 < runLength * (capped.line.length + 1)) {
        kept.push(repeated);
        duplicateLinesRemoved += runLength - 1;
      } else {
        for (let n = 0; n < runLength; n++) kept.push(capped.line);
      }
      i = runEnd;
      continue;
    }
    for (let n = 0; n < runLength; n++) kept.push(capped.line);
    i = runEnd;
  }

  while (kept.length > 0 && (kept[0] ?? "").trim() === "") {
    kept.shift();
    blankLinesRemoved++;
  }
  while (kept.length > 0 && (kept[kept.length - 1] ?? "").trim() === "") {
    kept.pop();
    blankLinesRemoved++;
  }

  const output = kept.length > 0 ? `${kept.join("\n")}${hadTrailingNewline ? "\n" : ""}` : "";
  return {
    output,
    changed: output !== raw,
    omitted:
      progressFramesRemoved > 0 ||
      controlCharsRemoved > 0 ||
      duplicateLinesRemoved > 0 ||
      longLinesTruncated > 0 ||
      blankLinesRemoved > 0,
    ansiCharsRemoved,
    progressFramesRemoved,
    controlCharsRemoved,
    duplicateLinesRemoved,
    longLinesTruncated,
    blankLinesRemoved,
  };
}
