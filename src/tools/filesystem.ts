/** Native FS tools — sandbox enforced here, not delegated. `edit_file` takes a single SEARCH/REPLACE string. */

import { promises as fs } from "node:fs";
import * as pathMod from "node:path";
import { formatBytes } from "@reasonix/core-utils";
import {
  relativeDisplayPath as displayRel,
  looksLikeAbsoluteSystemPath,
  pathIsUnder,
  resolveToolPath,
} from "@reasonix/core-utils/path-utils";
import picomatch from "picomatch";
import { grammarForPath } from "../code-query/grammar-map.js";
import type { SymbolKind } from "../code-query/symbols.js";
import { decodeFileBuffer, encodeFile } from "../code/file-encoding.js";
import {
  addGlobalPathAllowed,
  addProjectPathAllowed,
  loadAllPathAllowed,
  loadEditMode,
  loadProjectPathAllowed,
  ruleModeFor,
  rulePatterns,
} from "../config.js";
import { type ConfirmationChoice, askUser } from "../core/pause-gate.js";
import { BINARY_FILE_EXTENSIONS, WALK_SKIP_DIR_NAMES } from "../ignore-dirs.js";
import { memoryEnabled } from "../memory/project.js";
import {
  findDirMemory,
  findSubdirMemoryAncestors,
  formatSubdirMemorySection,
  readSubdirMemoryContent,
} from "../memory/subdir.js";
import { countTokensBounded } from "../tokenizer.js";
import type { ToolCallContext, ToolRegistry } from "../tools.js";
import type { JSONSchema } from "../types.js";
import {
  applyDeleteLineRange,
  applyDeleteRange,
  applyEdit,
  applyMultiEdit,
  expandSymbolDeletionStartLine,
  generateWriteDiff,
} from "./fs/edit.js";
import { globFiles } from "./fs/glob.js";
import { createOutlineCollector, formatOutline } from "./fs/outline.js";
import { inspectTextFile, readLineTail, readLineWindow } from "./fs/read.js";
import { GLOB_METACHARS, ripgrepAvailable } from "./fs/rg.js";
import { searchContent, searchFiles } from "./fs/search.js";
import { markOutputRecoveryRead } from "./output-recovery.js";

export { relativeDisplayPath as displayRel } from "@reasonix/core-utils/path-utils";

export { lineDiff } from "./fs/edit.js";

export { looksLikeAbsoluteSystemPath, pathIsUnder } from "@reasonix/core-utils/path-utils";

export interface FilesystemToolsOptions {
  /** Absolute directory the tools may read/write. Paths outside this are refused. */
  rootDir: string;
  /** false → register only read-side tools. Default true. */
  allowWriting?: boolean;
  /** Files at or under this size get full content; larger go to outline mode. Default 64 KiB. */
  outlineThresholdBytes?: number;
  /** Cap on total bytes from listing/grep tools — bounds tree-as-one-string accidents. */
  maxListBytes?: number;
  /** Unscoped reads of files larger than this are refused; scoped reads (range/head/tail) still stream. Default 32 MiB. */
  hardMaxFileBytes?: number;
}

/** 64 KiB covers ~99% of source files; larger ones (generated bundles, lockfiles, novels) outline-mode by default to keep the cache prefix slim. */
const DEFAULT_OUTLINE_THRESHOLD_BYTES = 64 * 1024;
const DEFAULT_MAX_LIST_BYTES = 256 * 1024;

/** Shared JSON schema for the two path-pair tools (`move_file` and `copy_file`). */
const SOURCE_DEST_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    source: { type: "string" },
    destination: { type: "string" },
  },
  required: ["source", "destination"],
};

/** Unscoped reads of files larger than this are refused. Scoped reads stream a bounded window, so they are never gated by size. */
const HARD_MAX_FILE_BYTES = 32 * 1024 * 1024;

/** Lines shown for orientation when a file is too big for full content. */
const OUTLINE_HEAD_LINES = 80;
/** Bound outline discovery so a no-symbol file does not force a full-file scan. */
const OUTLINE_SCAN_LINES = 2000;
const LIST_BYTES_PER_TOKEN = 2;
const MIN_LIST_BUDGET_BYTES = 1_000;

function resultTokenBudget(ctx?: ToolCallContext): number | undefined {
  const tokens = ctx?.maxResultTokens;
  return tokens !== undefined && Number.isFinite(tokens) && tokens > 0
    ? Math.floor(tokens)
    : undefined;
}

function listByteBudget(maxListBytes: number, ctx?: ToolCallContext): number {
  const tokens = resultTokenBudget(ctx);
  if (tokens === undefined) return maxListBytes;
  return Math.min(maxListBytes, Math.max(MIN_LIST_BUDGET_BYTES, tokens * LIST_BYTES_PER_TOKEN));
}

function fitLinesToTokenBudget(
  lines: string[],
  budgetTokens: number | undefined,
  keep: "head" | "tail",
): { lines: string[]; omitted: number } {
  if (!budgetTokens || lines.length === 0) return { lines, omitted: 0 };
  if (countTokensBounded(lines.join("\n")) <= budgetTokens) return { lines, omitted: 0 };
  // Reserve enough room for the range header and omission marker, not just a flat margin.
  const markerAndHeaderReserve = Math.min(100, Math.max(30, Math.floor(budgetTokens * 0.35)));
  const lineBudget = Math.max(1, budgetTokens - markerAndHeaderReserve);
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const sample = keep === "tail" ? lines.slice(-mid) : lines.slice(0, mid);
    if (countTokensBounded(sample.join("\n")) <= lineBudget) lo = mid;
    else hi = mid - 1;
  }
  const kept = lo === 0 ? [] : keep === "tail" ? lines.slice(-lo) : lines.slice(0, lo);
  return { lines: kept, omitted: lines.length - kept.length };
}

function formatOutlineResponse(args: {
  abs: string;
  rel: string;
  lines: string[];
  sizeBytes: number;
  outlineThresholdBytes: number;
  scanned: number;
  hasMore: boolean;
  reason?: string;
  maxResultTokens?: number;
}): string {
  const collector = createOutlineCollector(args.abs);
  for (let i = 0; i < args.lines.length; i++) collector.visit(args.lines[i]!, i + 1);
  const outlineLines = formatOutline(collector.entries)?.split("\n") ?? [];
  const why = args.reason ? `; ${args.reason}` : "";
  const header = `[large file: ${formatBytes(args.sizeBytes)}: outline mode (threshold ${formatBytes(args.outlineThresholdBytes)}${why}; scanned first ${args.scanned}${args.hasMore ? "+" : ""} lines)]`;
  const instructions = [
    "[to read more, call one of:",
    `  - read_file path:"${args.rel}" range:"A-B"          : 1-indexed line range`,
    `  - read_file path:"${args.rel}" head:N  /  tail:N    : first/last N lines`,
    `  - search_content path:"${args.rel}" pattern:"..."   : grep within this file]`,
  ];
  const build = (headCount: number, outlineCount: number): string => {
    const parts: string[] = [header, "", `[head ${headCount} lines for orientation]`];
    if (headCount > 0) parts.push(args.lines.slice(0, headCount).join("\n"));
    if (outlineCount > 0) parts.push("", outlineLines.slice(0, outlineCount).join("\n"));
    parts.push("", ...instructions);
    return parts.join("\n");
  };

  let headCount = Math.min(OUTLINE_HEAD_LINES, args.lines.length);
  let outlineCount = outlineLines.length;
  let text = build(headCount, outlineCount);
  if (args.maxResultTokens !== undefined && countTokensBounded(text) > args.maxResultTokens) {
    const maxTokens = args.maxResultTokens;
    const fits = (head: number, outline: number): boolean =>
      countTokensBounded(build(head, outline)) <= maxTokens;
    if (!fits(0, outlineCount)) {
      let lo = 0;
      let hi = outlineCount;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(0, mid)) lo = mid;
        else hi = mid - 1;
      }
      outlineCount = lo;
      headCount = 0;
    } else {
      let lo = 0;
      let hi = headCount;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(mid, outlineCount)) lo = mid;
        else hi = mid - 1;
      }
      headCount = lo;
    }
    text = build(headCount, outlineCount);
  }
  return text;
}

/** Shape of the `range` argument ("A-B"). Also used to detect a scoped read, which streams a bounded window and therefore stays available at any file size. */
const LINE_RANGE_RE = /^\d+\s*-\s*\d+$/;

const DELETE_SYMBOL_KINDS: ReadonlySet<SymbolKind> = new Set([
  "function",
  "class",
  "method",
  "interface",
  "type",
]);

/** Glob via picomatch when metachars present, else case-insensitive substring — keeps `.ts` / `test` callers working. Slash in pattern → match rel-path; otherwise basename. */
export function compileNameFilter(
  filter: string | null | undefined,
): ((name: string, rel: string) => boolean) | null {
  if (!filter) return null;
  if (!GLOB_METACHARS.test(filter)) {
    const needle = filter.toLowerCase();
    return (name) => name.toLowerCase().includes(needle);
  }
  const matchPath = filter.includes("/");
  const isMatch = picomatch(filter, { dot: true, nocase: true });
  return matchPath ? (_n, rel) => isMatch(rel) : (name) => isMatch(name);
}

function isLikelyBinaryByName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  return BINARY_FILE_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/** Parse a "A-B" range string into 1-based start/end. `totalLines` clamps the
 *  end; without it the end is the raw requested end (streaming reads clamp
 *  against actual size). Shared by read_file's compact and streaming paths. */
function parseLineRange(range: string, totalLines?: number): { start: number; end: number } {
  const [rawStart, rawEnd] = range.split("-").map((s) => Number.parseInt(s, 10));
  const start = Math.max(1, rawStart ?? 1);
  const requestedEnd = Math.max(start, rawEnd ?? totalLines ?? start);
  const end = totalLines === undefined ? requestedEnd : Math.min(totalLines, requestedEnd);
  return { start, end };
}

export function registerFilesystemTools(
  registry: ToolRegistry,
  opts: FilesystemToolsOptions,
): ToolRegistry {
  const rootDir = pathMod.resolve(opts.rootDir);
  const allowWriting = opts.allowWriting !== false;
  const outlineThresholdBytes = opts.outlineThresholdBytes ?? DEFAULT_OUTLINE_THRESHOLD_BYTES;
  const maxListBytes = opts.maxListBytes ?? DEFAULT_MAX_LIST_BYTES;
  const hardMaxFileBytes = opts.hardMaxFileBytes ?? HARD_MAX_FILE_BYTES;
  /** Ripgrep presence at registration — drives the engine-variant search_content description. */
  const rgEngine = ripgrepAvailable();

  const normRoot = pathMod.resolve(rootDir);
  /** Approved-this-session directory prefixes — `run_once` keeps the user from being asked twice for follow-up reads in the same dir. Wiped on process exit, not persisted. */
  const sessionApproved = new Set<string>();
  /** Subdir REASONIX.md paths already injected this session (#1033). Reset per toolset, so each tab/session re-injects on first relevant read. */
  const shownSubdirMemory = new Set<string>();

  /** Prepend any not-yet-shown ancestor REASONIX.md (between absPath's dir and rootDir) to a read_file body. Outer dirs first so broad rules read before specific overrides. */
  function withSubdirMemory(absPath: string, body: string): string {
    return prependMemorySections(findSubdirMemoryAncestors(absPath, rootDir), body);
  }
  /** Same idea as withSubdirMemory but for list_directory — includes the listed dir's own REASONIX.md, not just ancestors. */
  function withDirMemory(absDir: string, body: string): string {
    return prependMemorySections(findDirMemory(absDir, rootDir), body);
  }
  function prependMemorySections(memPaths: string[], body: string): string {
    if (!memoryEnabled() || memPaths.length === 0) return body;
    const sections: string[] = [];
    for (const memPath of [...memPaths].reverse()) {
      if (shownSubdirMemory.has(memPath)) continue;
      const content = readSubdirMemoryContent(memPath);
      if (!content) continue;
      shownSubdirMemory.add(memPath);
      sections.push(formatSubdirMemorySection(displayRel(rootDir, memPath), content));
    }
    if (sections.length === 0) return body;
    return `${sections.join("\n\n")}\n\n${body}`;
  }
  /** In-flight gate prompts keyed by `allowPrefix` so parallel reads under the same dir only fire one modal. */
  const inflightGate = new Map<string, Promise<ConfirmationChoice>>();

  async function ensureOutsideSandboxAllowed(
    abs: string,
    intent: "read" | "write",
    toolName: string,
    ctx: ToolCallContext | undefined,
  ): Promise<void> {
    // Mode rules decide paths: read-only takes no rule as a grant, Never Ask refuses
    // its deny prefixes and still prompts for its ask prefixes, Follow honours allows.
    const mode = loadEditMode();
    let askMatched = false;
    if (mode !== "read-only") {
      const denied = rulePatterns("never-ask", "path", rootDir).deny;
      if (denied.some((dir) => pathIsUnder(abs, dir))) {
        throw new Error(`${abs}: blocked by your Never Ask rules`);
      }
      askMatched = rulePatterns(ruleModeFor(mode), "path", rootDir).ask.some((dir) =>
        pathIsUnder(abs, dir),
      );
      if (!askMatched) {
        for (const dir of rulePatterns("follow", "path", rootDir).allow) {
          if (pathIsUnder(abs, dir)) return;
        }
      }
    }
    for (const dir of sessionApproved) {
      if (pathIsUnder(abs, dir)) return;
    }
    const stat = await safeLstat(abs);
    const allowPrefix = stat?.isDirectory() ? abs : pathMod.dirname(abs);
    let pending = inflightGate.get(allowPrefix);
    if (!pending) {
      // The dir's first asker holds the only prompt; every later read of the same dir
      // waits on it, and the quiet hold is part of that one request.
      pending = askUser(ctx, {
        kind: "path_access",
        payload: {
          path: abs,
          intent,
          toolName,
          sandboxRoot: normRoot,
          allowPrefix,
          ...(askMatched ? { forceAsk: true } : {}),
        },
      });
      inflightGate.set(allowPrefix, pending);
      // askUser settles as a rejection when no surface is listening, so the memo has to
      // consume it; every caller still sees the same refusal.
      void pending.catch(() => undefined).finally(() => inflightGate.delete(allowPrefix));
    }
    const choice = await pending;
    if (choice.type === "deny") {
      throw new Error(
        `user denied access to ${abs}${choice.denyContext ? `: ${choice.denyContext}` : ""}`,
      );
    }
    if (choice.type === "always_allow") {
      if (choice.scope === "workspace") addProjectPathAllowed(rootDir, choice.prefix);
      else addGlobalPathAllowed(choice.prefix);
    } else {
      sessionApproved.add(allowPrefix);
    }
  }

  /** Follow Rules in-sandbox write gate: one prompt per call (the ctx.writeGateDone
   *  memo collapses a multi_edit batch). No-op when the mode isn't "follow" or no
   *  interactive surface is listening, so headless callers never block on a write. */
  async function gateWrite(
    abs: string,
    toolName: string,
    ctx: ToolCallContext | undefined,
  ): Promise<void> {
    if (loadEditMode() !== "follow") return;
    const gate = ctx?.confirmationGate;
    if (!gate || !gate.hasListeners()) return;
    if (ctx?.writeGateDone) return;
    for (const dir of loadAllPathAllowed(rootDir)) {
      if (pathIsUnder(abs, dir)) return;
    }
    for (const dir of sessionApproved) {
      if (pathIsUnder(abs, dir)) return;
    }
    const allowPrefix = pathMod.dirname(abs);
    if (ctx) ctx.writeGateDone = true;
    const choice = await askUser(ctx, {
      kind: "edit",
      payload: { path: abs, toolName, sandboxRoot: normRoot, allowPrefix },
    });
    if (choice.type === "deny") {
      const rel = displayRel(rootDir, abs);
      throw new Error(
        `User rejected this edit to ${rel}. ${toolName} was not applied; the file is unchanged.${
          choice.denyContext ? ` ${choice.denyContext}` : ""
        } Don't retry the same call; take a different approach or ask the user what they want instead.`,
      );
    }
    if (choice.type === "always_allow") {
      if (choice.scope === "workspace") addProjectPathAllowed(rootDir, choice.prefix);
      else addGlobalPathAllowed(choice.prefix);
      sessionApproved.add(choice.prefix);
    } else {
      sessionApproved.add(allowPrefix);
    }
  }

  /** Resolve path, route outside-sandbox access through the approval gate, return absolute. */
  const safePath = async (
    raw: unknown,
    toolName: string,
    ctx: ToolCallContext | undefined,
    intent: "read" | "write" = "read",
  ): Promise<string> => {
    if (typeof raw !== "string" || raw.length === 0) {
      throw new Error("path must be a non-empty string");
    }
    if (looksLikeAbsoluteSystemPath(raw)) {
      const abs = pathMod.resolve(raw);
      if (pathIsUnder(abs, normRoot)) return abs;
      await ensureOutsideSandboxAllowed(abs, intent, toolName, ctx);
      return abs;
    }
    // Sandbox-root semantics: leading `/` or `\` means "from project root", not "from filesystem root".
    // Model routinely writes `path: "/src/foo.ts"` intending rootDir-relative.
    const { abs: resolved, inside } = resolveToolPath(rootDir, raw);
    if (!inside) {
      throw new Error(
        `path escapes sandbox root (${normRoot}): ${raw} : use an absolute system path like /Users/foo or C:\\Users\\foo to request approved outside-sandbox access`,
      );
    }
    if (intent === "write") await gateWrite(resolved, toolName, ctx);
    return resolved;
  };

  /** lstat that swallows ENOENT so we can still gate writes to brand-new paths. */
  async function safeLstat(p: string): Promise<import("node:fs").Stats | null> {
    try {
      return await fs.lstat(p);
    } catch {
      return null;
    }
  }

  /** Shared by `read_file` and its `read` alias: same schema, same handler. */
  const readTool = {
    parallelSafe: true,
    skipTruncationSave: true,
    description: `Read a file. A true absolute path outside the sandbox requires user approval; \`path\` fixes leading separator resolution. Default returns FULL CONTENT for files <= ${Math.round(DEFAULT_OUTLINE_THRESHOLD_BYTES / 1024)} KiB. Optional scoping: head/tail (N lines), range "A-B" (1-indexed inclusive). Larger files switch to outline mode (metadata + head + symbol outline where supported): drill in with range or search_content. Scoped reads stream at any size; only an unscoped read over ${Math.round(hardMaxFileBytes / (1024 * 1024))} MiB is refused, and binaries are refused. Use get_file_info for stat.`,
    readOnly: true,
    stormExempt: true,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Relative path under the sandbox; leading / or \\ means sandbox root. True absolute outside paths require approval.",
        },
        head: { type: "integer", description: "If set, return only the first N lines." },
        tail: { type: "integer", description: "If set, return only the last N lines." },
        range: {
          type: "string",
          description:
            'Inclusive 1-indexed range like "50-100" or "50-50"; takes precedence over head/tail and clamps to file bounds.',
        },
      },
      required: ["path"],
    },
    fn: async (
      args: { path: string; head?: number; tail?: number; range?: string },
      ctx?: ToolCallContext,
    ) => {
      const abs = await safePath(args.path, "read_file", ctx);
      const rel = displayRel(rootDir, abs);
      // Open once and reuse the fd so stat, inspection, and reads bind to
      // the same inode. Large and scoped reads stream instead of slurping.
      const fh = await fs.open(abs, "r");
      try {
        const stat = await fh.stat();
        if (stat.isDirectory()) {
          throw new Error(`not a file: ${args.path} (it's a directory)`);
        }
        const sizeBytes = stat.size;
        const tokenBudget = resultTokenBudget(ctx);
        const scoped =
          (typeof args.range === "string" && LINE_RANGE_RE.test(args.range)) ||
          (typeof args.head === "number" && args.head > 0) ||
          (typeof args.tail === "number" && args.tail > 0);
        // Scoped reads (range/head/tail) stream a bounded window, so they stay
        // available at any size. Only an unscoped load of an oversized file is
        // refused, and that refusal must not advertise range/head/tail: the old
        // check short-circuited before them, so those commands were refused too.
        if (sizeBytes > hardMaxFileBytes && !scoped) {
          return [
            `[refused: ${rel} is ${formatBytes(sizeBytes)} (> ${formatBytes(hardMaxFileBytes)} hard ceiling): unscoped read is too large to load]`,
            "Read a bounded window instead:",
            `  - read_file path:"${rel}" range:"A-B"                   : read a specific 1-indexed line range`,
            `  - read_file path:"${rel}" head:N  /  tail:N             : read N lines at the start or end`,
            `  - search_content path:"${rel}" pattern:"<your regex>": grep within the file`,
          ].join("\n");
        }

        const inspection = await inspectTextFile(fh, sizeBytes);
        if (inspection.binary) {
          return `[refused: ${rel} appears to be binary (${formatBytes(sizeBytes)}): read_file returns text only. Use get_file_info for stat.]`;
        }
        ctx?.readTracker?.markRead(abs);

        // Small files retain the exact full-content and marker behavior.
        // Streaming matters for large inputs; preserving compact-file output
        // avoids an API compatibility break for callers and tests.
        if (sizeBytes <= outlineThresholdBytes) {
          const raw = await fh.readFile();
          markOutputRecoveryRead(abs);
          const { text } = decodeFileBuffer(raw);
          let lines = text.split(/\r?\n/);
          if (lines.length > 0 && lines[lines.length - 1] === "") lines = lines.slice(0, -1);
          const totalLines = lines.length;
          if (
            !scoped &&
            tokenBudget !== undefined &&
            countTokensBounded(lines.join("\n")) > tokenBudget
          ) {
            return withSubdirMemory(
              abs,
              formatOutlineResponse({
                abs,
                rel,
                lines,
                sizeBytes,
                outlineThresholdBytes,
                scanned: totalLines,
                hasMore: false,
                reason: `content exceeds this call's ${tokenBudget}-token result budget`,
                maxResultTokens: tokenBudget,
              }),
            );
          }
          if (typeof args.range === "string" && LINE_RANGE_RE.test(args.range)) {
            const { start, end } = parseLineRange(args.range, totalLines);
            const fitted = fitLinesToTokenBudget(lines.slice(start - 1, end), tokenBudget, "head");
            const budgetNote =
              fitted.omitted > 0
                ? `\n\n[... ${fitted.omitted} more lines omitted by the ${tokenBudget}-token result budget: call again with a smaller range]`
                : "";
            return withSubdirMemory(
              abs,
              `[range ${start}-${end} of ${totalLines} lines]\n${fitted.lines.join("\n")}${budgetNote}`,
            );
          }
          if (typeof args.head === "number" && args.head > 0) {
            const count = Math.min(args.head, totalLines);
            const fitted = fitLinesToTokenBudget(lines.slice(0, count), tokenBudget, "head");
            const marker =
              fitted.omitted > 0
                ? `\n\n[... ${fitted.omitted} more lines omitted by the ${tokenBudget}-token result budget: call again with range / tail for more]`
                : count < totalLines
                  ? `\n\n[…head ${count} of ${totalLines} lines: call again with range / tail for more]`
                  : "";
            return withSubdirMemory(abs, fitted.lines.join("\n") + marker);
          }
          if (typeof args.tail === "number" && args.tail > 0) {
            const count = Math.min(args.tail, totalLines);
            const fitted = fitLinesToTokenBudget(
              lines.slice(totalLines - count),
              tokenBudget,
              "tail",
            );
            const marker =
              fitted.omitted > 0
                ? `[... ${fitted.omitted} more lines omitted by the ${tokenBudget}-token result budget: call again with a smaller tail or range]\n\n`
                : count < totalLines
                  ? `[…tail ${count} of ${totalLines} lines: call again with range / head for more]\n\n`
                  : "";
            return withSubdirMemory(abs, marker + fitted.lines.join("\n"));
          }
          return withSubdirMemory(abs, lines.join("\n"));
        }

        // range wins over head/tail. Stop one line after the requested window
        // so reading 20 lines from a huge file does not scan to EOF.
        if (typeof args.range === "string" && LINE_RANGE_RE.test(args.range)) {
          const { start, end } = parseLineRange(args.range);
          const window = await readLineWindow(fh, inspection, start, end - start + 1);
          const fitted = fitLinesToTokenBudget(window.lines, tokenBudget, "head");
          const actualEnd = fitted.lines.length === 0 ? start : start + fitted.lines.length - 1;
          const suffix = window.hasMore ? "; more lines below" : "; EOF";
          const budgetNote =
            fitted.omitted > 0
              ? `\n\n[... ${fitted.omitted} more lines omitted by the ${tokenBudget}-token result budget: call again with a smaller range]`
              : "";
          return withSubdirMemory(
            abs,
            `[range ${start}-${actualEnd}${suffix}]\n${fitted.lines.join("\n")}${budgetNote}`,
          );
        }
        if (typeof args.head === "number" && args.head > 0) {
          const window = await readLineWindow(fh, inspection, 1, Math.floor(args.head));
          const fitted = fitLinesToTokenBudget(window.lines, tokenBudget, "head");
          const marker =
            fitted.omitted > 0
              ? `\n\n[... ${fitted.omitted} more lines omitted by the ${tokenBudget}-token result budget: call again with a smaller head or range]`
              : window.hasMore
                ? `\n\n[…head ${window.lines.length} lines; more below: call again with range / tail for more]`
                : "";
          return withSubdirMemory(abs, fitted.lines.join("\n") + marker);
        }
        if (typeof args.tail === "number" && args.tail > 0) {
          const tail = await readLineTail(fh, inspection, Math.floor(args.tail));
          const fitted = fitLinesToTokenBudget(tail.lines, tokenBudget, "tail");
          const marker =
            fitted.omitted > 0
              ? `[... ${fitted.omitted} more lines omitted by the ${tokenBudget}-token result budget: call again with a smaller tail or range]\n\n`
              : tail.lines.length < tail.totalLines
                ? `[…tail ${tail.lines.length} of ${tail.totalLines} lines: call again with range / head for more]\n\n`
                : "";
          return withSubdirMemory(abs, marker + fitted.lines.join("\n"));
        }

        // Large unscoped reads scan at most OUTLINE_SCAN_LINES. This is the
        // critical no-match fix: outline discovery can no longer turn one
        // read_file call into an unbounded whole-file scan.
        const window = await readLineWindow(fh, inspection, 1, OUTLINE_SCAN_LINES);
        return withSubdirMemory(
          abs,
          formatOutlineResponse({
            abs,
            rel,
            lines: window.lines,
            sizeBytes,
            outlineThresholdBytes,
            scanned: window.lines.length,
            hasMore: window.hasMore,
            maxResultTokens: tokenBudget,
          }),
        );
      } finally {
        await fh.close();
      }
    },
  };
  registry.register({ name: "read_file", ...readTool });
  // `read` is OpenCode's name for this tool, and the opencode.ai free tier only
  // admits requests whose tool list carries it. Its schema already duplicates
  // `read_file`'s, so it points there instead of repeating the whole contract.
  registry.register({
    name: "read",
    ...readTool,
    advertise: false,
    description: "Alias of `read_file`: same arguments, same behaviour.",
  });

  registry.register({
    name: "list_directory",
    parallelSafe: true,
    skipTruncationSave: true,
    description:
      "List entries in a directory under the sandbox root. Returns one line per entry, marking directories with a trailing slash. Not recursive: use directory_tree for that.",
    readOnly: true,
    stormExempt: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list (default: root)." },
      },
    },
    fn: async (args: { path?: string }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path ?? ".", "list_directory", ctx);
      const entries = await fs.readdir(abs, { withFileTypes: true });
      const budget = listByteBudget(maxListBytes, ctx);
      const lines: string[] = [];
      let bytes = 0;
      let omitted = 0;
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const line = e.isDirectory() ? `${e.name}/` : e.name;
        if (bytes + line.length + 1 > budget) {
          omitted = entries.length - lines.length;
          break;
        }
        lines.push(line);
        bytes += line.length + 1;
      }
      if (omitted > 0) lines.push(`[... ${omitted} more entries omitted by result budget ...]`);
      return withDirMemory(abs, lines.join("\n") || "(empty directory)");
    },
  });

  registry.register({
    name: "directory_tree",
    parallelSafe: true,
    skipTruncationSave: true,
    description: `Recursively list entries as an indented tree (dirs marked '/'). maxDepth defaults to 2; subtrees with >50 children collapse to "[N hidden, list_directory to inspect]"; dependency / VCS / build dirs (${[...WALK_SKIP_DIR_NAMES].length} names) are skipped unless include_deps:true. For one level use list_directory; for paths use search_files; for code use search_content.`,
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Root of the tree (default: sandbox root)." },
        maxDepth: {
          type: "integer",
          description: "Max depth (default 2; 0 = top level only).",
        },
        include_deps: {
          type: "boolean",
          description: "Include node_modules / .git / dist / build.",
        },
      },
    },
    fn: async (
      args: { path?: string; maxDepth?: number; include_deps?: boolean },
      ctx?: ToolCallContext,
    ) => {
      const startAbs = await safePath(args.path ?? ".", "directory_tree", ctx);
      const maxDepth = typeof args.maxDepth === "number" ? args.maxDepth : 2;
      const includeDeps = args.include_deps === true;
      const listBudget = listByteBudget(maxListBytes, ctx);
      const lines: string[] = [];
      let totalBytes = 0;
      let truncated = false;
      // Per-directory child cap — long fixture / asset folders (200+
      // snapshots) would otherwise dominate; the collapse keeps the
      // overall shape visible. Modest: normal source dirs have <50
      // entries.
      const PER_DIR_CHILD_CAP = 50;
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (truncated) return;
        if (depth > maxDepth) return;
        let entries: import("node:fs").Dirent[];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        let emitted = 0;
        for (const e of entries) {
          if (truncated) return;
          // Dep-skip applies only to DIRECTORIES (a file named
          // "node_modules" is fine to list). Anything in the skip set
          // still shows up as a single node with a trailing " (skipped)"
          // hint so the model knows the dir exists but wasn't walked.
          const skip = e.isDirectory() && !includeDeps && WALK_SKIP_DIR_NAMES.has(e.name);
          if (emitted >= PER_DIR_CHILD_CAP) {
            const remaining = entries.length - emitted;
            let restFiles = 0;
            let restDirs = 0;
            for (const r of entries.slice(emitted)) {
              if (r.isDirectory()) restDirs++;
              else restFiles++;
            }
            const indent = "  ".repeat(depth);
            lines.push(
              `${indent}[… ${remaining} entries hidden (${restDirs} dirs, ${restFiles} files): list_directory on this path to see all]`,
            );
            return;
          }
          const indent = "  ".repeat(depth);
          const suffix = skip ? " (skipped: pass include_deps:true to traverse)" : "";
          const line = e.isDirectory() ? `${indent}${e.name}/${suffix}` : `${indent}${e.name}`;
          totalBytes += line.length + 1;
          if (totalBytes > listBudget) {
            lines.push(`  [… tree truncated at ${listBudget} bytes …]`);
            truncated = true;
            return;
          }
          lines.push(line);
          emitted++;
          if (e.isDirectory() && !skip) {
            await walk(pathMod.join(dir, e.name), depth + 1);
          }
        }
      };
      await walk(startAbs, 0);
      return lines.join("\n") || "(empty tree)";
    },
  });

  registry.register({
    name: "search_files",
    parallelSafe: true,
    skipTruncationSave: true,
    description:
      "Find files by case-insensitive NAME substring or regex. Recursive; one path per line. Skips dependency / VCS / build dirs. Times out after 30s (partial results); capped at 1000.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to start the search at (default: root)." },
        pattern: {
          type: "string",
          description: "Substring (or regex) to match against filenames.",
        },
        include_deps: {
          type: "boolean",
          description: "Also walk node_modules / .git / dist / build.",
        },
        timeout_seconds: {
          type: "integer",
          description: "Timeout in seconds (default 30, max 300); partial results returned.",
        },
        limit: {
          type: "integer",
          description: "Maximum results to return (default and max 1000).",
        },
      },
      required: ["pattern"],
    },
    fn: async (
      args: {
        path?: string;
        pattern: string;
        include_deps?: boolean;
        timeout_seconds?: number;
        limit?: number;
      },
      toolCtx,
    ) =>
      searchFiles(
        {
          rootDir,
          maxListBytes: listByteBudget(maxListBytes, toolCtx),
          skipDirNames: WALK_SKIP_DIR_NAMES,
        },
        await safePath(args.path ?? ".", "search_files", toolCtx),
        { ...args, signal: toolCtx?.signal },
      ),
  });

  registry.register({
    name: "search_content",
    parallelSafe: true,
    skipTruncationSave: true,
    description: rgEngine
      ? "Recursively grep file CONTENTS for a substring or regex. Ripgrep-backed when available (honors .gitignore), built-in otherwise. Returns `path:line: text` matches, capped at 200; `summary_only:true` returns per-file counts. Skips dependency / VCS / build dirs and binary files. For file names use search_files."
      : "Recursively grep file CONTENTS for a substring or regex. Returns `path:line: text`; per-file hit cap 30, and when the byte budget is mostly spent remaining files switch to a `rel: N matches` histogram. `summary_only:true` returns only the histogram. Skips dependency / VCS / build dirs and binary files. For file names use search_files.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Substring or regex.",
        },
        path: {
          type: "string",
          description: "Search root (default: sandbox root).",
        },
        glob: {
          type: "string",
          description:
            "Filename filter: glob when it has `*`/`?`/`{`/`[`, otherwise substring; `/` paths match relative to search root.",
        },
        case_sensitive: {
          type: "boolean",
          description: "Default false.",
        },
        include_deps: {
          type: "boolean",
          description: "Include node_modules / .git / dist / build.",
        },
        context: {
          type: "integer",
          description: "Context lines around each match; default 0, max 20.",
        },
        summary_only: {
          type: "boolean",
          description: "Return `rel: N matches` per file without line content.",
        },
        timeout_seconds: {
          type: "integer",
          description: "Timeout in seconds (default 30, max 300); returns partial results.",
        },
      },
      required: ["pattern"],
    },
    fn: async (
      args: {
        pattern: string;
        path?: string;
        glob?: string;
        case_sensitive?: boolean;
        include_deps?: boolean;
        context?: number;
        summary_only?: boolean;
        timeout_seconds?: number;
      },
      toolCtx,
    ) =>
      searchContent(
        {
          rootDir,
          maxListBytes: listByteBudget(maxListBytes, toolCtx),
          skipDirNames: WALK_SKIP_DIR_NAMES,
          isBinaryByName: isLikelyBinaryByName,
          nameMatch: compileNameFilter(typeof args.glob === "string" ? args.glob : null),
        },
        await safePath(args.path ?? ".", "search_content", toolCtx),
        { ...args, signal: toolCtx?.signal },
      ),
  });

  registry.register({
    name: "glob",
    parallelSafe: true,
    skipTruncationSave: true,
    description:
      "List files matching a glob pattern, sorted by mtime newest first by default. Use for 'what changed lately' or locating files; pattern matches paths RELATIVE to the search root. Skips dependency / VCS / build dirs; default limit 200 (max 1000). For basename substrings use search_files; for contents use search_content.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Glob pattern, e.g. 'src/**/*.ts', '**/*.{md,mdx}', 'tests/*.test.ts'.",
        },
        path: {
          type: "string",
          description: "Base directory (default sandbox root); pattern matches relative to it.",
        },
        sort_by: {
          type: "string",
          enum: ["mtime", "name"],
          description: "Sort order: 'mtime' (default, newest first) or 'name'.",
        },
        include_deps: {
          type: "boolean",
          description: "Also walk node_modules / .git / dist / build.",
        },
        limit: {
          type: "integer",
          description: "Max matches (default 200, max 1000).",
        },
      },
      required: ["pattern"],
    },
    fn: async (
      args: {
        pattern: string;
        path?: string;
        sort_by?: "mtime" | "name";
        include_deps?: boolean;
        limit?: number;
      },
      toolCtx,
    ) =>
      globFiles(
        {
          rootDir,
          skipDirNames: WALK_SKIP_DIR_NAMES,
          maxListBytes: listByteBudget(maxListBytes, toolCtx),
        },
        await safePath(args.path ?? ".", "glob", toolCtx),
        { ...args, signal: toolCtx?.signal },
      ),
  });

  registry.register({
    name: "present_file",
    parallelSafe: true,
    skipTruncationSave: true,
    description:
      "Present a file from the workspace to the user in the chat so they can preview, copy, or save it. Pass a path relative to the project root or an absolute path. Outside-workspace files require user approval. Use after creating or locating a file the user should receive.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File path to present." } },
      required: ["path"],
    },
    fn: async (args: { path: string }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path, "present_file", ctx);
      const st = await fs.stat(abs);
      if (!st.isFile()) throw new Error("present_file only accepts regular files");
      return JSON.stringify({ path: abs, name: pathMod.basename(abs), size: st.size });
    },
  });

  registry.register({
    name: "get_file_info",
    parallelSafe: true,
    skipTruncationSave: true,
    description:
      "Stat a path under the sandbox root. Returns type (file|directory|symlink), size in bytes, mtime in ISO-8601.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
    },
    fn: async (args: { path: string }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path, "get_file_info", ctx);
      const st = await fs.lstat(abs);
      const type = st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : "file";
      return JSON.stringify({
        type,
        size: st.size,
        mtime: st.mtime.toISOString(),
      });
    },
  });

  if (!allowWriting) return registry;

  registry.register({
    name: "write_file",
    description:
      "Create or overwrite a file. Relative paths resolve under the sandbox root; a true absolute path outside it requires user approval. Parent directories are created as needed.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    fn: async (args: { path: string; content: string }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path, "write_file", ctx, "write");
      await fs.mkdir(pathMod.dirname(abs), { recursive: true });
      let encoding: ReturnType<typeof decodeFileBuffer>["encoding"] = "utf8";
      let oldContent: string | null = null;
      try {
        const buf = await fs.readFile(abs);
        const decoded = decodeFileBuffer(buf);
        encoding = decoded.encoding;
        oldContent = decoded.text;
      } catch {
        // New file or unreadable — fall back to utf8.
      }
      await fs.writeFile(abs, encodeFile(args.content, encoding));
      // Just wrote the content; the model knows what's on disk, so a
      // follow-up edit_file shouldn't be gated for re-reading.
      ctx?.readTracker?.markRead(abs);
      const rel = displayRel(rootDir, abs);
      return generateWriteDiff(oldContent, args.content, rel);
    },
  });

  registry.register({
    name: "edit_file",
    description:
      "Apply a SEARCH/REPLACE edit to an existing file. Call `read_file` on this path first this session: the tool refuses otherwise, since SEARCH must match on-disk bytes exactly. `search` is whitespace-sensitive plain text (no regex) and must be unique in the file; otherwise the edit is refused to avoid surprise rewrites.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        search: { type: "string", description: "Exact text to find (must be unique)." },
        replace: { type: "string", description: "Text to substitute in place of `search`." },
      },
      required: ["path", "search", "replace"],
    },
    fn: async (args: { path: string; search: string; replace: string }, ctx?: ToolCallContext) =>
      applyEdit(
        rootDir,
        await safePath(args.path, "edit_file", ctx, "write"),
        args,
        ctx?.readTracker ? (abs) => ctx.readTracker!.hasRead(abs) : undefined,
      ),
  });

  registry.register({
    name: "multi_edit",
    description:
      "Apply an ordered batch of literal SEARCH/REPLACE edits to one or more existing files. Read every target with `read_file` first. Each `search` must match exactly once when its edit runs; include enough surrounding context to be unique. The whole batch is validated before writing, so a failure leaves every file untouched. Same-file edits run in order; later searches see earlier replacements. On not-found/ambiguous errors, re-read or search, then send a corrected batch. Use for coordinated multi-file changes, not file creation or global replace.",
    parameters: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          description:
            "Ordered edits (minimum 1): `path` first, then exact `search`, then `replace`; repeat path for multiple edits (later edits see earlier replacements).",
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "File the edit targets (sandbox-relative or absolute).",
              },
              search: {
                type: "string",
                description: "Exact text to find (must be unique in the file).",
              },
              replace: { type: "string", description: "Text to substitute in place of `search`." },
            },
            required: ["path", "search", "replace"],
          },
        },
      },
      required: ["edits"],
    },
    fn: async (
      args: { edits: Array<{ path: string; search: string; replace: string }> },
      ctx?: ToolCallContext,
    ) => {
      const resolved = await Promise.all(
        (args.edits ?? []).map(async (e) => ({
          abs: await safePath(e?.path, "multi_edit", ctx, "write"),
          search: e?.search,
          replace: e?.replace,
        })),
      );
      return applyMultiEdit(
        rootDir,
        resolved,
        ctx?.readTracker ? (abs) => ctx.readTracker!.hasRead(abs) : undefined,
      );
    },
  });

  registry.register({
    name: "delete_range",
    description:
      "Delete a contiguous text range from an existing file using exact start/end anchors. Call read_file on this path first this session. Matching failures, duplicate anchors, or reversed ranges are no-ops and leave the file unchanged. Use this instead of huge SEARCH/REPLACE blocks for large deletions.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_anchor: {
          type: "string",
          description: "Exact text that marks the start of the range.",
        },
        end_anchor: {
          type: "string",
          description: "Exact text that marks the end of the range.",
        },
        inclusive: {
          type: "boolean",
          description:
            "When true (default), delete the anchors too. When false, keep both anchors and delete only the text between them.",
        },
      },
      required: ["path", "start_anchor", "end_anchor"],
    },
    fn: async (
      args: { path: string; start_anchor: string; end_anchor: string; inclusive?: boolean },
      ctx?: ToolCallContext,
    ) =>
      applyDeleteRange(
        rootDir,
        await safePath(args.path, "delete_range", ctx, "write"),
        args,
        ctx?.readTracker ? (abs) => ctx.readTracker!.hasRead(abs) : undefined,
      ),
  });

  registry.register({
    name: "delete_symbol",
    description:
      "Delete one function/class/method/interface/type by exact symbol name using tree-sitter. Supports TS/TSX/JS/JSX/Python/Go/Rust/Java. Call read_file first. If the symbol is missing or ambiguous, no file is changed and candidates are returned.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        name: { type: "string", description: "Exact symbol name to delete." },
        kind: {
          type: "string",
          enum: ["function", "class", "method", "interface", "type"],
          description: "Optional symbol kind filter.",
        },
        parent: {
          type: "string",
          description: "Optional parent class/namespace name filter.",
        },
      },
      required: ["path", "name"],
    },
    fn: async (
      args: {
        path: string;
        name: string;
        kind?: "function" | "class" | "method" | "interface" | "type";
        parent?: string;
      },
      ctx?: ToolCallContext,
    ) => {
      const abs = await safePath(args.path, "delete_symbol", ctx, "write");
      if (ctx?.readTracker && !ctx.readTracker.hasRead(abs)) {
        throw new Error(
          `delete_symbol: ${displayRel(rootDir, abs)} was not read this session: read_file first so the AST deletion matches the bytes on disk.`,
        );
      }
      if (!grammarForPath(abs)) {
        return JSON.stringify({
          path: args.path,
          error:
            "language not supported (TS/TSX/JS/JSX/Python/Go/Rust/Java); use edit_file instead",
        });
      }
      if (typeof args.name !== "string" || args.name.trim().length === 0) {
        return JSON.stringify({ path: args.path, error: "name must be a non-empty string" });
      }
      const { text } = decodeFileBuffer(await fs.readFile(abs));
      const { extractSymbols } = await import("../code-query/symbols.js");
      const wantedKind = args.kind;
      const wantedParent = args.parent;
      const candidates = (await extractSymbols(abs, text)).filter(
        (symbol) =>
          symbol.name === args.name &&
          DELETE_SYMBOL_KINDS.has(symbol.kind) &&
          (!wantedKind || symbol.kind === wantedKind) &&
          (!wantedParent || symbol.parent === wantedParent),
      );
      if (candidates.length === 0) {
        return JSON.stringify({
          path: args.path,
          error: `delete_symbol: no matching symbol ${JSON.stringify(args.name)}`,
        });
      }
      if (candidates.length > 1) {
        return JSON.stringify({
          path: args.path,
          error: `delete_symbol: multiple symbols named ${JSON.stringify(args.name)}; pass kind/parent to disambiguate`,
          candidates: candidates.map((symbol) => ({
            name: symbol.name,
            kind: symbol.kind,
            line: symbol.line,
            endLine: symbol.endLine,
            parent: symbol.parent,
          })),
        });
      }
      const symbol = candidates[0]!;
      const lines = text.split(/\r?\n/);

      if (symbol.line === symbol.endLine) {
        const line = lines[symbol.line - 1] ?? "";
        const before = line.slice(0, symbol.column - 1).trim();
        const after = line.slice(symbol.endColumn - 1).trim();
        if (before.length > 0 || (after.length > 0 && !after.startsWith("//"))) {
          return JSON.stringify({
            path: args.path,
            error:
              "delete_symbol: target symbol shares a line with other code; use edit_file for precise removal",
          });
        }
      }

      const startLine = expandSymbolDeletionStartLine(lines, symbol.line);
      return applyDeleteLineRange(
        rootDir,
        abs,
        startLine,
        symbol.endLine,
        "delete_symbol",
        ctx?.readTracker ? (p) => ctx.readTracker!.hasRead(p) : undefined,
      );
    },
  });

  registry.register({
    name: "create_directory",
    description: "Create a directory (and any missing parents) under the sandbox root.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    fn: async (args: { path: string }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path, "create_directory", ctx, "write");
      await fs.mkdir(abs, { recursive: true });
      return `created ${displayRel(rootDir, abs)}/`;
    },
  });

  registry.register({
    name: "move_file",
    description: "Rename/move a file or directory under the sandbox root.",
    parameters: SOURCE_DEST_SCHEMA,
    fn: async (args: { source: string; destination: string }, ctx?: ToolCallContext) => {
      const src = await safePath(args.source, "move_file", ctx, "write");
      const dst = await safePath(args.destination, "move_file", ctx, "write");
      await fs.mkdir(pathMod.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      return `moved ${displayRel(rootDir, src)} → ${displayRel(rootDir, dst)}`;
    },
  });

  registry.register({
    name: "delete_file",
    description:
      "Delete one file under the sandbox root. Refuses directories: use delete_directory for those. Errors if the path doesn't exist.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    fn: async (args: { path: string }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path, "delete_file", ctx, "write");
      const st = await fs.lstat(abs);
      if (st.isDirectory()) {
        throw new Error(
          `delete_file: ${args.path} is a directory: use delete_directory to remove it`,
        );
      }
      await fs.unlink(abs);
      return `deleted ${displayRel(rootDir, abs)}`;
    },
  });

  registry.register({
    name: "delete_directory",
    description:
      "Recursively delete a directory under the sandbox root. Pass `recursive:false` to refuse non-empty directories. Errors if the path doesn't exist.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        recursive: {
          type: "boolean",
          description:
            "When true (default) deletes the directory and all its contents. When false, only removes empty directories: non-empty refuses with an error.",
        },
      },
      required: ["path"],
    },
    fn: async (args: { path: string; recursive?: boolean }, ctx?: ToolCallContext) => {
      const abs = await safePath(args.path, "delete_directory", ctx, "write");
      const st = await fs.lstat(abs);
      if (!st.isDirectory()) {
        throw new Error(`delete_directory: ${args.path} is a file: use delete_file to remove it`);
      }
      const recursive = args.recursive !== false;
      // `fs.rm({recursive:false})` rejects every directory regardless of contents;
      // `fs.rmdir` is the empty-only variant we want when the caller said no recursion.
      if (recursive) {
        await fs.rm(abs, { recursive: true, force: false });
      } else {
        await fs.rmdir(abs);
      }
      return `deleted ${displayRel(rootDir, abs)}/${recursive ? " (recursive)" : ""}`;
    },
  });

  registry.register({
    name: "copy_file",
    description:
      "Copy a file or directory. Relative source and destination paths resolve under the sandbox; true absolute paths outside it require user approval. Parent directories of the destination are created as needed. Refuses to overwrite an existing destination: delete it first if you want to replace it.",
    parameters: SOURCE_DEST_SCHEMA,
    fn: async (args: { source: string; destination: string }, ctx?: ToolCallContext) => {
      const src = await safePath(args.source, "copy_file", ctx);
      const dst = await safePath(args.destination, "copy_file", ctx, "write");
      await fs.mkdir(pathMod.dirname(dst), { recursive: true });
      await fs.cp(src, dst, { recursive: true, force: false, errorOnExist: true });
      return `copied ${displayRel(rootDir, src)} → ${displayRel(rootDir, dst)}`;
    },
  });

  return registry;
}
