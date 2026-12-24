import { basenameLower } from "@reasonix/core-utils/path-utils";
import { countTokensBounded } from "../../tokenizer.js";
import { type ConsoleReduction, reduceConsoleOutput } from "./console-output.js";
import { applyDeclarativeFilter, declarativeFilterMatches } from "./declarative-filter.js";
import type { RunCommandResult } from "./exec.js";
import { BUILTIN_DECLARATIVE_FILTERS } from "./filters/builtin.js";
import { filterDiagnostics } from "./filters/diagnostics.js";
import { filterGitStatus } from "./filters/git-status.js";
import { filterVitest } from "./filters/vitest.js";

export type OutputFilterMode = "filtered" | "degraded" | "passthrough";

export interface OutputFilterResult {
  commandFamily: string;
  mode: OutputFilterMode;
  output: string;
  warning?: string;
  omitted: boolean;
  /** True when the generic console reducer, rather than a command-specific parser, produced the result. */
  generic?: boolean;
  /** Noise statistics from the generic reducer when it produced this result. */
  reduction?: ConsoleReduction;
}

export interface FilteredCommandResult {
  result: RunCommandResult;
  filter: OutputFilterResult;
}

function executable(argv: readonly string[]): string {
  return basenameLower(argv[0] ?? "");
}

function hasAny(argv: readonly string[], prefixes: readonly string[]): boolean {
  return argv.some((arg) =>
    prefixes.some((prefix) => arg === prefix || arg.startsWith(`${prefix}=`)),
  );
}

export function classifyCommandFamily(argv: readonly string[]): string {
  const bin = executable(argv);
  const joined = argv.join(" ");
  if (bin === "git" && argv[1] === "status") return "git-status";
  if (bin === "tsc" || (bin === "npx" && argv[1] === "tsc") || /\btypecheck\b/.test(joined)) {
    return "typescript";
  }
  if (
    bin === "vitest" ||
    (bin === "npx" && argv[1] === "vitest") ||
    /\btest(?::|\b)/.test(joined)
  ) {
    return "vitest";
  }
  if (bin === "biome" || (bin === "npx" && argv[1] === "biome") || /\blint\b/.test(joined)) {
    return "biome";
  }
  return bin || "unknown";
}

type SemanticOutputFilter = (raw: string) => OutputFilterResult;

const TYPESCRIPT_DIAGNOSTICS = [
  /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/,
  /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s+(.+)$/,
] as const;

function semanticFilterFor(argv: readonly string[]): SemanticOutputFilter | null {
  const family = classifyCommandFamily(argv);
  if (family === "vitest") {
    return hasAny(argv, ["--reporter", "--outputFile"]) ? null : filterVitest;
  }
  if (family === "typescript") {
    return (raw) => filterDiagnostics(raw, "typescript", TYPESCRIPT_DIAGNOSTICS);
  }
  if (family === "git-status") return filterGitStatus;
  const declarative = BUILTIN_DECLARATIVE_FILTERS.find((filter) =>
    declarativeFilterMatches(filter, argv),
  );
  if (!declarative) return null;
  return (raw) => {
    const applied = applyDeclarativeFilter(declarative, raw);
    return {
      commandFamily: declarative.commandFamily,
      mode: applied.changed ? "filtered" : "passthrough",
      output: applied.output,
      omitted: applied.changed || applied.truncated,
    };
  };
}

const CHAIN_TOKENS = new Set(["|", "||", "&&", ";", ">", ">>", "<", "2>", "2>>", "2>&1", "&>"]);

export function isChainedCommandArgv(argv: readonly string[]): boolean {
  return argv.some((token) => CHAIN_TOKENS.has(token));
}

export function commandSupportsOutputFiltering(argv: readonly string[]): boolean {
  return !isChainedCommandArgv(argv) && semanticFilterFor(argv) !== null;
}

function semanticFilter(argv: readonly string[], raw: string): OutputFilterResult {
  const filter = isChainedCommandArgv(argv) ? null : semanticFilterFor(argv);
  return filter?.(raw) ?? passthrough(classifyCommandFamily(argv), raw);
}

function genericFilter(family: string, raw: string): OutputFilterResult | null {
  const reduced = reduceConsoleOutput(raw);
  if (!reduced.changed) return null;
  if (countTokensBounded(reduced.output) >= countTokensBounded(raw)) return null;
  return {
    commandFamily: family,
    mode: "filtered",
    output: reduced.output,
    omitted: reduced.omitted,
    generic: true,
    reduction: reduced,
  };
}

function passthrough(commandFamily: string, output: string, warning?: string): OutputFilterResult {
  return {
    commandFamily,
    mode: "passthrough",
    output,
    omitted: false,
    ...(warning ? { warning } : {}),
  };
}

/** Includes notices in the comparison so semantic filtering can never enlarge the body.
 *  Unknown commands still get the generic console reducer. */
export function applyOutputFilter(
  argv: readonly string[],
  result: RunCommandResult,
  enabled = true,
): FilteredCommandResult {
  const family = classifyCommandFamily(argv);
  if (!enabled) return { result, filter: passthrough(family, result.output) };
  if (result.truncated) {
    const generic = genericFilter(family, result.output);
    if (generic) {
      return {
        result: { ...result, output: generic.output },
        filter: {
          ...generic,
          warning: "semantic filter skipped because raw preview was truncated",
        },
      };
    }
    return {
      result,
      filter: passthrough(
        family,
        result.output,
        "semantic filter skipped because raw preview was truncated",
      ),
    };
  }

  const filtered = semanticFilter(argv, result.output);
  if (filtered.mode === "passthrough") {
    const generic = genericFilter(filtered.commandFamily, filtered.output);
    if (generic) {
      return {
        result: { ...result, output: generic.output },
        filter: generic,
      };
    }
    return { result, filter: filtered };
  }

  const rawTokens = countTokensBounded(result.output);
  const notice =
    filtered.mode === "degraded"
      ? `\n[output filter degraded: ${filtered.warning ?? "partial parse"}]`
      : "\n[output filtered; full raw output is recoverable when material was omitted]";

  let output = filtered.output;
  let finalFilter = filtered;
  if (filtered.mode === "degraded") {
    const generic = genericFilter(filtered.commandFamily, filtered.output);
    if (generic && countTokensBounded(generic.output) <= rawTokens) {
      output = generic.output;
      finalFilter = {
        ...filtered,
        omitted: generic.omitted,
        generic: true,
      };
    }
  }

  if (countTokensBounded(output) > rawTokens) {
    return {
      result,
      filter: passthrough(finalFilter.commandFamily, result.output),
    };
  }

  const candidate = `${output}${notice}`;
  const withNotice = countTokensBounded(candidate) <= rawTokens;
  const resultOutput = withNotice ? candidate : output;
  return {
    result: { ...result, output: resultOutput },
    filter: { ...finalFilter, output: resultOutput },
  };
}
