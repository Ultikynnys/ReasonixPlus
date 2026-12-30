/** cwd pinned to root; non-allowlisted commands throw to a UI confirm gate; spawn is `shell: false`, tokenized argv only. */

import * as pathMod from "node:path";
import { tailLines } from "@reasonix/core-utils";
import { pathIsUnder } from "@reasonix/core-utils/path-utils";
import { addGlobalShellAllowed, addProjectShellAllowed } from "../config.js";
import {
  type PauseAskContext,
  type PauseAskOpts,
  type RuleScope,
  askUser,
} from "../core/pause-gate.js";
import {
  COMMAND_TIMEOUT_RANGE,
  MAX_COMMAND_TIMEOUT_SEC,
  clampTimeoutSec,
  parseTimeoutSecArg,
} from "../core/timeout.js";
import {
  type OutputFilterKind,
  appendCommandOutputMetric,
  estimateOutputTokens,
} from "../telemetry/command-output.js";
import type { ToolRegistry } from "../tools.js";
import { ToolControlFlowError } from "./control-flow-error.js";
import { JobRegistry, mergeSignals } from "./jobs.js";
import { type OutputRecoveryLimits, persistOutputRecoveryText } from "./output-recovery.js";
import { clipConsoleOutput, reduceConsoleOutput } from "./shell/console-output.js";
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_TIMEOUT_SEC,
  type RunCommandResult,
  isProcessElevated,
  nextTimeoutSec,
  runCommandElevated,
} from "./shell/exec.js";
import {
  type OutputFilterResult,
  applyOutputFilter,
  commandSupportsOutputFiltering,
} from "./shell/output-filter.js";
import {
  detectShellOperator,
  isCommandAllowed,
  matchesAnyRulePattern,
  tokenizeCommand,
} from "./shell/parse.js";

export {
  BUILTIN_ALLOWLIST,
  detectShellOperator,
  hasSensitivePathArgs,
  isAllowed,
  isCommandAllowed,
  isDqEscape,
  matchesAnyRulePattern,
  tokenizeCommand,
} from "./shell/parse.js";
export type {
  ElevatedCommandResult,
  ElevatedInvocation,
  ResolveExecutableOptions,
  RunCommandResult,
} from "./shell/exec.js";

// Explanatory note appended to every force-cancelled shell tool result. It is
// written to the log the instant the cancel fires (fast-settle in exec.ts /
// jobs.ts) and reaches the model on the very next prompt — never queued via
// the steer mechanism, which could arrive too late to stop a blind retry.
export const USER_CANCEL_NOTE =
  "This is an intentional user cancellation: users do this when a task stalls indefinitely or takes too long. Do not blindly retry the same command; check what it was waiting on, adjust, or proceed with the conversation.";

/** Bound the per-command escalation history so a long session cannot grow it without limit. */
const MAX_ESCALATION_ENTRIES = 100;

/** Root cause for a shell run that stopped before it finished. Every premature
 *  stop must name its cause: a bare `exitCode: null` surfaces to the model as
 *  `[exit ?]`, which it reads as a crash. Returns null for a normal exit. */
function shellStopReason(
  ctx: { signal?: AbortSignal; cancelSignal?: AbortSignal } | undefined,
  result: { aborted?: boolean },
): string | null {
  if (ctx?.cancelSignal?.aborted) return "the user stopped the running command";
  if (ctx?.signal?.aborted) return "the user stopped the conversation";
  if (result.aborted) return "the run was aborted before it finished";
  return null;
}

/** JSON tool result for a force-stopped shell run: names the cause and keeps
 *  the partial output, matching the `cancelledByUser` contract the loop already
 *  understands (so the model never blames the tool for an interruption). */
function forceStoppedResult(
  r: { output: string; exitCode: number | null },
  reason: string,
): string {
  return JSON.stringify({
    cancelledByUser: true,
    stoppedReason: reason,
    error: `Command force-stopped before completion: ${reason}. ${USER_CANCEL_NOTE}`,
    output: r.output,
    exitCode: r.exitCode,
  });
}

/** Short label for a job's force-stop cause, surfaced by job_output/list_jobs. */
function jobStopLabel(reason: import("./jobs.js").JobStopReason | undefined): string {
  switch (reason) {
    case "user":
      return "stopped by user";
    case "cancelled":
      return "cancelled (turn stop)";
    case "shutdown":
      return "stopped on workspace shutdown";
    default:
      return "stopped";
  }
}
export {
  buildElevatedInvocation,
  ELEVATION_DECLINED_EXIT,
  injectPowerShellUtf8,
  killProcessTree,
  prepareSpawn,
  quoteForCmdExe,
  resolveExecutable,
  runCommand,
  runCommandElevated,
  smartDecodeOutput,
  withUtf8Codepage,
  LiveOutputEmitter,
} from "./shell/exec.js";

import { matchesRuleRegex } from "./shell/rule-regex.js";

export interface ShellToolsOptions {
  /** Directory to run commands in. Must be an absolute path. */
  rootDir: string;
  /** Seconds before an individual command is killed. Default: 30. */
  timeoutSec?: number;
  maxOutputChars?: number;
  /** Getter form is load-bearing — newly-persisted "always allow" prefixes MUST take effect mid-session. */
  extraAllowed?: readonly string[] | (() => readonly string[]);
  /** Patterns that must prompt even when the mode would auto-run: Follow's carve-outs
   *  and Never Ask's ask rules. Getter form for the same mid-session reason. */
  extraAsk?: readonly string[] | (() => readonly string[]);
  /** Never Ask's deny patterns: refused outright, never prompted. */
  extraDenied?: readonly string[] | (() => readonly string[]);
  regexAllowed?: readonly string[] | (() => readonly string[]);
  regexAsk?: readonly string[] | (() => readonly string[]);
  regexDenied?: readonly string[] | (() => readonly string[]);
  /** Getter form lets `editMode === "never-ask"` flip mid-session without re-registering tools. */
  allowAll?: boolean | (() => boolean);
  /** Whether `run_command` may run a command elevated via Windows UAC (`elevate: true`).
   *  Opt-in: default false. Getter form lets a mid-session config toggle take effect. */
  elevationEnabled?: boolean | (() => boolean);
  /** Override the detected platform (tests only). Defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Override the elevated-token probe (tests only). Defaults to isProcessElevated. */
  isElevated?: () => boolean;
  jobs?: JobRegistry;
  /** Fired after `run_background` / `stop_job` mutate the registry — used by the desktop popover for near-real-time updates without polling. */
  onJobsChanged?: () => void;
  /** Fired with `run_command`'s incremental stdout+stderr while it runs — the
   *  desktop wires this to stream live output rows into the shell card. */
  onShellOutput?: (ev: ShellOutputEvent) => void;
  sensitivePaths?: { prefixes?: readonly string[]; patterns?: readonly string[] };
  /** Native semantic reduction for recognized command output. Default true. */
  outputFiltering?: boolean;
  /** Retained command-output reduction metrics. Default true. */
  outputTelemetry?: boolean;
  /** Disk ceilings for content-addressed raw-output recovery. */
  outputRecovery?: OutputRecoveryLimits;
}

/** One incremental stdout/stderr feed for a blocking `run_command` call. */
export interface ShellOutputEvent {
  /** Loop call id of the running tool — the desktop maps it to the wire call id. */
  callId?: string;
  turn?: number;
  /** Decoded text since the previous event (already line-coalesced upstream). */
  text: string;
}

/** Error thrown by `run_command` when the command isn't allowlisted. */
export class NeedsConfirmationError extends ToolControlFlowError {
  readonly command: string;
  constructor(command: string) {
    super(
      "NeedsConfirmationError",
      `run_command: "${command}" needs the user's approval before it runs. STOP calling tools now: the TUI has already prompted the user to press y (run) or n (deny). Wait for their next message; it will either be the command's output (if they approved) or an instruction to continue without it (if they denied). Don't retry the command or call other shell commands in the meantime.`,
    );
    this.command = command;
  }
}

export function registerShellTools(registry: ToolRegistry, opts: ShellToolsOptions): ToolRegistry {
  const rootDir = pathMod.resolve(opts.rootDir);
  const timeoutSec = clampTimeoutSec(opts.timeoutSec, COMMAND_TIMEOUT_RANGE);
  const maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const jobs = opts.jobs ?? new JobRegistry();
  /** Per-command next timeout step after a run timed out. An explicit timeoutSec may
   *  climb one step at a time from the limit that failed, never jump straight to the
   *  ceiling on a guess. */
  const escalationCeiling = new Map<string, number>();
  const recordTimeoutOutcome = (
    cmd: string,
    result: RunCommandResult,
    effectiveTimeout: number,
  ): void => {
    if (!result.timedOut) {
      escalationCeiling.delete(cmd);
      return;
    }
    const next = Math.max(escalationCeiling.get(cmd) ?? 0, nextTimeoutSec(effectiveTimeout));
    escalationCeiling.delete(cmd);
    escalationCeiling.set(cmd, next);
    while (escalationCeiling.size > MAX_ESCALATION_ENTRIES) {
      const oldest = escalationCeiling.keys().next().value;
      if (oldest === undefined) break;
      escalationCeiling.delete(oldest);
    }
  };
  // Resolved on every dispatch so newly-persisted "always allow"
  // prefixes take effect inside the session that added them, not just
  // on the next launch. Static arrays are wrapped into a constant
  // getter so the call site below is uniform.
  const asListGetter = (
    value: readonly string[] | (() => readonly string[]) | undefined,
  ): (() => readonly string[]) => {
    if (typeof value === "function") return value;
    const snapshot = value ?? [];
    return () => snapshot;
  };
  const getExtraAllowed = asListGetter(opts.extraAllowed);
  const getExtraAsk = asListGetter(opts.extraAsk);
  const getExtraDenied = asListGetter(opts.extraDenied);
  const getRegexAllowed = asListGetter(opts.regexAllowed);
  const getRegexAsk = asListGetter(opts.regexAsk);
  const getRegexDenied = asListGetter(opts.regexDenied);
  const matchesRegex = (cmd: string, patterns: readonly string[]) =>
    patterns.some((pattern) => matchesRuleRegex(cmd, pattern));
  /** Most restrictive wins: deny refuses outright, ask always prompts. Pattern-only,
   *  so the builtin allowlist can't be mistaken for a rule match. */
  const ruleVerdict = (cmd: string): "deny" | "ask" | "allow" | "none" => {
    if (!cmd) return "none";
    if (matchesAnyRulePattern(cmd, getExtraDenied()) || matchesRegex(cmd, getRegexDenied()))
      return "deny";
    if (matchesAnyRulePattern(cmd, getExtraAsk()) || matchesRegex(cmd, getRegexAsk())) return "ask";
    if (matchesAnyRulePattern(cmd, getExtraAllowed()) || matchesRegex(cmd, getRegexAllowed()))
      return "allow";
    return "none";
  };
  /** A deny rule never runs, and an ask rule never runs silently even in never-ask. */
  const runsSilently = (cmd: string, elevate: boolean): boolean => {
    if (elevate) return false;
    const verdict = ruleVerdict(cmd);
    if (verdict === "deny" || verdict === "ask") return false;
    if (isAllowAll()) return true;
    if (matchesRegex(cmd, getRegexAllowed())) {
      return isCommandAllowed(cmd, ["*"], rootDir, opts.sensitivePaths);
    }
    return isCommandAllowed(cmd, getExtraAllowed(), rootDir, opts.sensitivePaths);
  };
  // Resolve dynamically so the TUI can flip yolo mode mid-session and
  // have the registry pick it up on the next dispatch. Static booleans
  // are wrapped into a thunk for uniformity.
  const isAllowAll: () => boolean =
    typeof opts.allowAll === "function" ? opts.allowAll : () => opts.allowAll === true;
  // Elevation is opt-in (config gate). Resolve dynamically so a mid-session
  // toggle is honored without re-registering the tool.
  const isElevationEnabled: () => boolean =
    typeof opts.elevationEnabled === "function"
      ? opts.elevationEnabled
      : () => opts.elevationEnabled === true;
  // Elevation only reuses a token the host already holds; it never grants one.
  const hostElevated: () => boolean = opts.isElevated ?? (() => isProcessElevated());

  registry.register({
    name: "run_command",
    description:
      "Run a shell command in the project root; returns combined stdout+stderr. Read-only / test / lint / typecheck commands run when allowlisted; mutating / network / install commands gate on user confirmation.\n\nUse write_file, edit_file, multi_edit, copy_file, move_file or delete_file for file operations, not shell utilities (they bypass validation, have no rollback, and add confirmation gates).\n\nDo not sleep with shell commands; call `wait` for a pause or `wait_for_job` for a process.\n\nNo real shell: argv is parsed natively. Supported: chains `|` `||` `&&` `;` (each segment allowlist-checked) and redirects `>` `>>` `<` `2>` `2>>` `2>&1` `&>`. Rejected: background `&`, heredoc `<<`, `$(...)`, subshells, `$VAR` expansion, glob expansion. Quote operator chars literally. The working directory is fixed to the project root; `cd` is rejected in chains. Run generated scripts by project-relative path and pass input/data paths explicitly. If another directory is required, use run_background with `cwd`, then wait_for_job, even for a short command. Package tools accept `npm --prefix <dir>`, `git -C <dir>`, `cargo -C <dir>`. Filter at source (`grep -c`, `wc -l`, narrower paths).",
    // Read-only gate: allowlisted commands pass (git status, cargo check,
    // ls, grep …) so Read only can still investigate. Anything that would
    // otherwise trigger a confirmation prompt counts as "not read-only"
    // and is refused.
    readOnlyCheck: (args: { command?: unknown; elevate?: unknown }) => {
      // Elevated runs are a privilege change — never read-only, always confirmed.
      if (args?.elevate === true) return false;
      if (isAllowAll()) return true;
      const cmd = typeof args?.command === "string" ? args.command.trim() : "";
      if (!cmd) return false;
      // User rules are deliberately NOT consulted: read-only must stay read-only
      // even when a rule would otherwise widen what can run.
      return isCommandAllowed(cmd, [], rootDir, opts.sensitivePaths);
    },
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Full command line; quoting and chain/redirect rules above.",
        },
        timeoutSec: {
          type: "integer",
          minimum: 1,
          maximum: MAX_COMMAND_TIMEOUT_SEC,
          description: `Seconds for this command; default ${timeoutSec}, max ${MAX_COMMAND_TIMEOUT_SEC}. Pass it explicitly only when the default is not enough; after a timeout increase one step from the failed limit; never guess a runtime.`,
        },
        elevate: {
          type: "boolean",
          description:
            "Windows only. Run elevated (requires Reasonix+ running as administrator and elevation enabled in Settings > Tools). Always re-confirmed; never allowlisted.",
        },
        persistent: {
          type: "boolean",
          description:
            "Workspace-scoped job survives Stop / New chat / turn-abort; close with `stop_job` or workspace close. Single process only (no chains / elevation). Default false.",
        },
      },
      required: ["command"],
    },
    fn: async (
      args: { command: string; timeoutSec?: unknown; elevate?: boolean; persistent?: boolean },
      ctx,
    ) => {
      const cmd = args.command.trim();
      if (!cmd) throw new Error("run_command: empty command");
      const baseTimeout = timeoutSec;
      let requestedTimeout: number | undefined;
      if (args.timeoutSec !== undefined) {
        const parsed = parseTimeoutSecArg(args.timeoutSec);
        if (parsed === null) {
          throw new Error(
            `run_command: timeoutSec must be a finite number between 1 and ${MAX_COMMAND_TIMEOUT_SEC} seconds.`,
          );
        }
        requestedTimeout = clampTimeoutSec(parsed, {
          defaultSec: baseTimeout,
          maxSec: MAX_COMMAND_TIMEOUT_SEC,
        });
      }
      const allowedExplicit = Math.max(
        baseTimeout,
        escalationCeiling.get(cmd) ?? nextTimeoutSec(baseTimeout),
      );
      const effectiveTimeout =
        requestedTimeout === undefined ? baseTimeout : Math.min(requestedTimeout, allowedExplicit);
      const elevate = args.elevate === true;
      const persistent = args.persistent === true;
      if (persistent && elevate) {
        throw new Error("run_command: persistent and elevate are mutually exclusive.");
      }
      const platform = opts.platform ?? process.platform;
      if (elevate && platform !== "win32") {
        throw new Error("run_command: elevate=true is only supported on Windows (UAC).");
      }
      if (elevate && !hostElevated()) {
        throw new Error(
          "run_command: elevate=true requires Reasonix+ to run as administrator. Restart it elevated, then try again.",
        );
      }
      if (elevate && !isElevationEnabled()) {
        throw new Error(
          "run_command: elevate=true is disabled. Enable it in Settings → Tools (Elevation) before requesting an elevated command.",
        );
      }
      const onOutput =
        opts.onShellOutput !== undefined
          ? (text: string) => opts.onShellOutput!({ callId: ctx?.callId, turn: ctx?.turn, text })
          : undefined;
      await confirmShellCommand(cmd, {
        ctx,
        // Elevated runs are a privilege change: ALWAYS confirm, never allowlisted.
        isAllowed: runsSilently(cmd, elevate),
        denied: ruleVerdict(cmd) === "deny",
        ask: {
          kind: "run_command",
          payload: {
            command: cmd,
            cwd: rootDir,
            timeoutSec: effectiveTimeout,
            // An ask rule must prompt even in never-ask, where the gate auto-resolves.
            ...(ruleVerdict(cmd) === "ask" ? { forceAsk: true } : {}),
            ...(elevate ? { elevated: true } : {}),
          },
        },
        onAlwaysAllow: (prefix, scope) => {
          if (scope === "workspace") addProjectShellAllowed(rootDir, prefix);
          else addGlobalShellAllowed(prefix);
        },
      });

      if (persistent) {
        return runPersistentCommand(cmd, {
          jobs,
          rootDir,
          timeoutSec: effectiveTimeout,
          onJobsChanged: opts.onJobsChanged,
        });
      }

      if (elevate) {
        // Validate parseability before elevating (unclosed quotes etc.), then
        // run through the same Jobs registry as every other shell command.
        const elevatedArgv = tokenizeCommand(cmd);
        const { result: elevatedResult } = await jobs.runForeground(cmd, {
          cwd: rootDir,
          timeoutSec: effectiveTimeout,
          maxOutputChars,
          signal: mergeSignals(ctx?.signal, ctx?.cancelSignal),
          outputRecovery: opts.outputRecovery,
          onJobsChanged: opts.onJobsChanged,
          onOutput,
          run: (signal, sink) =>
            runCommandElevated(cmd, {
              cwd: rootDir,
              timeoutSec: effectiveTimeout,
              maxOutputChars,
              signal,
              outputRecovery: opts.outputRecovery,
              onOutput: sink,
              isElevated: opts.isElevated,
            }),
        });
        const finalized = finalizeShellCommandResult({
          argv: elevatedArgv,
          rawResult: elevatedResult,
          rootDir,
          cmd,
          maxOutputChars,
          outputFiltering: opts.outputFiltering !== false,
          outputRecovery: opts.outputRecovery,
        });
        recordTimeoutOutcome(cmd, finalized.result, effectiveTimeout);
        const stopReason = shellStopReason(ctx, finalized.result);
        if (stopReason !== null) {
          return forceStoppedResult(finalized.result, stopReason);
        }
        return `[elevated]\n${formatCommandResult(cmd, finalized.result, { elevated: true })}`;
      }

      const argv = tokenizeCommand(cmd);
      const preserveOutput = opts.outputFiltering !== false && commandSupportsOutputFiltering(argv);
      const { result: rawResult } = await jobs.runForeground(cmd, {
        cwd: rootDir,
        timeoutSec: effectiveTimeout,
        maxOutputChars,
        signal: mergeSignals(ctx?.signal, ctx?.cancelSignal),
        outputRecovery: opts.outputRecovery,
        preserveOutput,
        onJobsChanged: opts.onJobsChanged,
        onOutput,
      });
      const finalized = finalizeShellCommandResult({
        argv,
        rawResult,
        rootDir,
        cmd,
        maxOutputChars,
        outputFiltering: opts.outputFiltering !== false,
        outputRecovery: opts.outputRecovery,
      });
      recordTimeoutOutcome(cmd, finalized.result, effectiveTimeout);
      const { result, filter, rawText, filteredText } = finalized;
      if (opts.outputTelemetry !== false) {
        try {
          const rawTokens = estimateOutputTokens(rawText);
          const filteredTokens = estimateOutputTokens(filteredText);
          const noise = filter.reduction ?? reduceConsoleOutput(rawText);
          const filterKind: OutputFilterKind = filter.generic
            ? "generic"
            : filter.mode === "passthrough"
              ? "none"
              : "semantic";
          appendCommandOutputMetric({
            timestamp: new Date().toISOString(),
            commandFamily: filter.commandFamily,
            mode: filter.mode,
            rawChars: rawText.length,
            shownChars: result.output.length,
            rawTokens,
            shownTokens: estimateOutputTokens(result.output),
            preCapChars: rawText.length,
            preCapTokens: rawTokens,
            totalOutputBytes: rawResult.totalOutputBytes ?? Buffer.byteLength(rawText),
            filteredChars: filteredText.length,
            filteredTokens,
            truncated: result.truncated === true,
            captureTruncated: rawResult.captureTruncated === true,
            ansiCharsRemoved: noise.ansiCharsRemoved,
            progressFramesRemoved: noise.progressFramesRemoved,
            controlCharsRemoved: noise.controlCharsRemoved,
            duplicateLinesRemoved: noise.duplicateLinesRemoved,
            blankLinesRemoved: noise.blankLinesRemoved,
            longLinesTruncated: noise.longLinesTruncated,
            filterAttempted: opts.outputFiltering !== false,
            filterKind,
            filterOmitted: filter.omitted,
            genericReduction: filter.generic === true,
            ...(filter.warning ? { filterWarning: filter.warning } : {}),
            recoveryBytes: result.recovery?.storedBytes ?? 0,
            recoveryTotalBytes: result.recovery?.totalBytes ?? 0,
            durationMs: rawResult.durationMs ?? 0,
            exitCode: rawResult.exitCode,
            recoveryAvailable: result.recovery !== undefined,
            recoveryComplete: result.recovery?.complete ?? null,
          });
        } catch (error) {
          process.stderr.write(
            `reasonix: command output telemetry write failed: ${(error as Error).message}\n`,
          );
        }
      }
      const stopReason = shellStopReason(ctx, result);
      if (stopReason !== null) {
        return forceStoppedResult(result, stopReason);
      }
      return formatCommandResult(cmd, result);
    },
  });

  registry.register({
    name: "run_background",
    description:
      "Start a detached process. Waits up to `waitSec` for startup or a readiness signal ('Local:', 'listening on', 'compiled successfully'), then returns job id + preview. Companion tools: job_output, wait_for_job, stop_job, list_jobs. Single process only: no chains/redirects; pass `cwd` for another directory.\n\nUse instead of run_command for dev servers/watchers (`npm dev`, `uvicorn`, `tsc --watch`, names with dev/serve/watch) and long one-shot jobs (`curl`, `pip install`, `cargo build`, `docker build`). Block with `wait_for_job`.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            "Command line; same quoting rules as run_command (no pipes / redirects / chaining).",
        },
        cwd: {
          type: "string",
          description:
            "Spawn working directory (workspace-relative or absolute; must stay inside the workspace). Defaults to workspace root.",
        },
        waitSec: {
          type: "integer",
          description:
            "Max seconds to wait for startup (0..30, default 3); a readiness signal returns early.",
        },
        persistent: {
          type: "boolean",
          description:
            "Keep alive across Stop / New chat / turn-abort (workspace-scoped); close with `stop_job` or workspace close. Default false.",
        },
      },
      required: ["command"],
    },
    fn: async (
      args: { command: string; cwd?: string; waitSec?: number; persistent?: boolean },
      ctx,
    ) => {
      const cmd = args.command.trim();
      if (!cmd) throw new Error("run_background: empty command");
      const persistent = args.persistent === true;
      const cwd = resolveCwdInsideRoot(rootDir, args.cwd);
      await confirmShellCommand(cmd, {
        ctx,
        isAllowed: runsSilently(cmd, false),
        denied: ruleVerdict(cmd) === "deny",
        ask: {
          kind: "run_background",
          payload: {
            command: cmd,
            cwd,
            waitSec: args.waitSec,
            ...(ruleVerdict(cmd) === "ask" ? { forceAsk: true } : {}),
          },
        },
        onAlwaysAllow: (prefix, scope) => {
          if (scope === "workspace") addProjectShellAllowed(rootDir, prefix);
          else addGlobalShellAllowed(prefix);
        },
      });
      const result = await jobs.start(cmd, {
        cwd,
        waitSec: args.waitSec,
        // Persistent jobs are workspace-scoped — never wire the turn/cancel
        // signal, so Esc / Ctrl+K / Stop leave them running. They end via
        // stop_job, a full workspace/app shutdown, or the Jobs Close button.
        ...(persistent
          ? { persistent: true }
          : { signal: ctx?.signal, cancelSignal: ctx?.cancelSignal }),
      });
      opts.onJobsChanged?.();
      const startupStop = shellStopReason(ctx, {});
      if (!persistent && startupStop !== null) {
        return JSON.stringify({
          cancelledByUser: true,
          stoppedReason: startupStop,
          error: `Background job startup force-stopped before completion: ${startupStop}. ${USER_CANCEL_NOTE}`,
          jobId: result.jobId,
          preview: result.preview,
          exitCode: result.exitCode,
        });
      }
      const formatted = formatJobStart(result);
      return persistent
        ? `${formatted}\n[persistent: survives Stop / New chat; close with stop_job ${result.jobId}]`
        : formatted;
    },
  });

  registry.register({
    name: "job_output",
    description:
      "Read new output from `run_background` or a persistent `run_command`. Default returns output since the startup preview or previous call, plus `nextCursor`. Pass `since: 0` to replay retained output, or an earlier `nextCursor` to resume. `tailLines` caps the returned slice (default 80, 0 = unlimited). Reads are capped (~32K chars). Reports whether the job is still running.",
    readOnly: true,
    parallelSafe: true,
    stormExempt: true,
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "integer", description: "Job id returned by run_background." },
        since: {
          type: "integer",
          description:
            "Cursor from a previous nextCursor, or 0 to replay. Omit for output new since the last read.",
        },
        tailLines: {
          type: "integer",
          description: "Cap the returned slice to its last N lines. Default 80, 0 = unlimited.",
        },
      },
      required: ["jobId"],
    },
    fn: async (args: { jobId: number; since?: number; tailLines?: number }) => {
      const out = jobs.read(args.jobId, {
        since: args.since,
        tailLines: args.tailLines ?? 80,
        delta: true,
      });
      if (!out) return `job ${args.jobId}: not found (use list_jobs)`;
      return formatJobRead(args.jobId, out);
    },
  });

  registry.register({
    name: "wait_for_job",
    description:
      "Block until a background job exits, or with waitFor='output-or-exit' until it produces output, bounded by `timeoutMs`. Costs one call; avoids polling. Returns JSON: exited, exitCode, stopReason, nextCursor, latestOutput (capped ~32K chars). Start with a short `timeoutMs` and grow it if the wait expires. An expired wait is not a failed command: wait again or call job_output with nextCursor instead of rerunning side effects.",
    readOnly: true,
    parallelSafe: true,
    stormExempt: true,
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "integer", description: "Job id returned by run_background." },
        timeoutMs: {
          type: "integer",
          description: "Block timeout in ms (0..300000, default 5000).",
        },
        waitFor: {
          type: "string",
          enum: ["exit", "output-or-exit"],
          description:
            "'exit' wakes only on exit (downloads / installs / builds); 'output-or-exit' also wakes on new output (servers / watchers). Default 'exit'.",
        },
      },
      required: ["jobId"],
    },
    fn: async (
      args: {
        jobId: number;
        timeoutMs?: number;
        waitFor?: "exit" | "output-or-exit";
      },
      ctx,
    ) => {
      const out = await jobs.waitForJob(args.jobId, {
        timeoutMs: args.timeoutMs,
        waitFor: args.waitFor,
        cancelSignal: ctx?.cancelSignal,
      });
      const waitStop = shellStopReason(ctx, {});
      if (waitStop !== null) {
        return JSON.stringify({
          cancelledByUser: true,
          stoppedReason: waitStop,
          error: `Wait force-stopped before completion: ${waitStop}. ${USER_CANCEL_NOTE}`,
          jobId: args.jobId,
        });
      }
      if (!out) return `job ${args.jobId}: not found (use list_jobs)`;
      if (out.exited) opts.onJobsChanged?.();
      return {
        jobId: args.jobId,
        exited: out.exited,
        exitCode: out.exitCode,
        stopReason: out.stopReason,
        nextCursor: out.nextCursor,
        latestOutput: out.latestOutput,
      };
    },
  });

  registry.register({
    name: "stop_job",
    description:
      "Stop a background job started with `run_background`. SIGTERM first; SIGKILL after a short grace period if it doesn't exit cleanly. Returns the final output + exit code. Safe to call on an already-exited job. Also closes a persistent shell (from `run_background`/`run_command` with `persistent: true`): the only agent-side way to end one.",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "integer" },
      },
      required: ["jobId"],
    },
    fn: async (args: { jobId: number }) => {
      const rec = await jobs.stop(args.jobId);
      opts.onJobsChanged?.();
      if (!rec) return `job ${args.jobId}: not found`;
      return formatJobStop(rec);
    },
  });

  registry.register({
    name: "list_jobs",
    description:
      "List every background job in this workspace (running and exited) with id, command, pid, status; persistent jobs are marked. Use when you've lost track of which job_id corresponds to which process, to see what is still alive, to find a persistent job to close with `stop_job`, or to find the job id for `job_output`.",
    readOnly: true,
    parallelSafe: true,
    stormExempt: true,
    parameters: { type: "object", properties: {} },
    fn: async () => {
      const all = jobs.list();
      if (all.length === 0) return "(no background jobs started this session)";
      return all.map(formatJobRow).join("\n");
    },
  });

  return registry;
}

// Route a shell command through the confirmation gate unless already allowlisted.
async function confirmShellCommand<K extends "run_command" | "run_background">(
  cmd: string,
  opts: {
    /** The calling tool's dispatch context: its gate and its quiet hold. */
    ctx: PauseAskContext | undefined;
    isAllowed: boolean;
    /** A deny rule refuses the command outright: no prompt, no execution. */
    denied: boolean;
    ask: PauseAskOpts<K>;
    onAlwaysAllow: (prefix: string, scope: RuleScope) => void;
  },
): Promise<void> {
  if (opts.denied) {
    throw new Error(`${cmd}: blocked by your Never Ask rules`);
  }
  if (opts.isAllowed) return;
  const choice = await askUser(opts.ctx, opts.ask);
  if (choice.type === "deny") {
    throw new Error(`user denied: ${cmd}${choice.denyContext ? `: ${choice.denyContext}` : ""}`);
  }
  if (choice.type === "always_allow") {
    opts.onAlwaysAllow(choice.prefix, choice.scope);
  }
  // "run_once" — fall through and execute
}

function resolveCwdInsideRoot(rootDir: string, raw: string | undefined): string {
  const root = pathMod.resolve(rootDir);
  if (!raw || !raw.trim()) return root;
  const resolved = pathMod.resolve(root, raw);
  if (!pathIsUnder(resolved, root)) {
    throw new Error(
      `run_background: cwd "${raw}" resolves outside the workspace root (${root}). Pass a workspace-relative path.`,
    );
  }
  return resolved;
}

/** `run_command` with `persistent: true`: spawn through the JobRegistry (single
 *  process — same rules as run_background) and wait up to a bounded foreground
 *  window; if the process outlives it, leave it running as a persistent job. */
async function runPersistentCommand(
  cmd: string,
  opts: { jobs: JobRegistry; rootDir: string; timeoutSec: number; onJobsChanged?: () => void },
): Promise<string> {
  const op = detectShellOperator(cmd);
  if (op !== null) {
    throw new Error(
      `run_command: persistent=true runs a single process: shell operator "${op}" is not supported. Run a script file or drop persistent.`,
    );
  }
  const result = await opts.jobs.start(cmd, {
    cwd: opts.rootDir,
    waitSec: Math.min(30, opts.timeoutSec),
    persistent: true,
  });
  opts.onJobsChanged?.();
  if (!result.stillRunning) {
    const header =
      result.exitCode !== null ? `$ ${cmd}\n[exit ${result.exitCode}]` : `$ ${cmd}\n[exited]`;
    return result.preview ? `${header}\n${result.preview}` : header;
  }
  const header = `[job ${result.jobId} started · pid ${result.pid ?? "?"} · PERSISTENT: survives Stop / New chat; close with stop_job ${result.jobId}]`;
  return result.preview ? `${header}\n${result.preview}` : header;
}

function formatJobStart(r: import("./jobs.js").JobStartResult): string {
  const header = r.stillRunning
    ? `[job ${r.jobId} started · pid ${r.pid ?? "?"} · ${r.readyMatched ? "READY signal matched" : "running (no ready signal yet)"}]`
    : r.exitCode !== null
      ? `[job ${r.jobId} exited during startup · exit ${r.exitCode}]`
      : `[job ${r.jobId} failed to start]`;
  return r.preview ? `${header}\n${r.preview}` : header;
}

function formatJobRead(jobId: number, r: import("./jobs.js").JobReadResult): string {
  const status = r.running
    ? `running · pid ${r.pid ?? "?"}`
    : r.spawnError
      ? `failed (${r.spawnError})`
      : r.stopReason
        ? jobStopLabel(r.stopReason)
        : r.exitCode !== null
          ? `exited ${r.exitCode}`
          : "stopped";
  const tag = r.persistent ? " · persistent" : "";
  const header = `[job ${jobId} · ${status}${tag} · cursor=${r.nextCursor}]\n$ ${r.command}`;
  return r.output ? `${header}\n${r.output}` : header;
}

function formatJobStop(r: import("./jobs.js").JobRecord): string {
  const running = r.running
    ? "still running (SIGKILL may be pending)"
    : r.stopReason
      ? jobStopLabel(r.stopReason)
      : r.exitCode !== null
        ? `exit ${r.exitCode}`
        : "stopped";
  const tail = tailLines(r.output, 40, { elisionMarker: true });
  const tag = r.persistent ? " · persistent" : "";
  const header = `[job ${r.id} stopped · ${running}${tag}]\n$ ${r.command}`;
  return tail ? `${header}\n${tail}` : header;
}

function formatJobRow(r: import("./jobs.js").JobRecord): string {
  const age = ((Date.now() - r.startedAt) / 1000).toFixed(1);
  const state = r.running
    ? `running   ·  pid ${r.pid ?? "?"}`
    : r.spawnError
      ? "failed"
      : r.stopReason
        ? jobStopLabel(r.stopReason)
        : r.exitCode !== null
          ? `exit ${r.exitCode}`
          : "stopped";
  const tag = r.persistent ? "persistent · " : "";
  return `  ${String(r.id).padStart(3)}  ${(tag + state).padEnd(24)}  ${age}s ago   $ ${r.command}`;
}

function finalizeShellCommandResult(params: {
  argv: readonly string[];
  rawResult: RunCommandResult;
  rootDir: string;
  cmd: string;
  maxOutputChars: number;
  outputFiltering: boolean;
  outputRecovery?: OutputRecoveryLimits;
}): {
  result: RunCommandResult;
  filter: OutputFilterResult;
  rawText: string;
  filteredText: string;
} {
  const rawText = params.rawResult.rawOutput ?? params.rawResult.output;
  const filterInput: RunCommandResult = {
    ...params.rawResult,
    output: rawText,
    truncated: params.rawResult.captureTruncated === true,
  };
  const filtered = applyOutputFilter(params.argv, filterInput, params.outputFiltering);
  const clipped = clipConsoleOutput(filtered.result.output, params.maxOutputChars, {
    failed:
      params.rawResult.exitCode !== 0 ||
      params.rawResult.timedOut ||
      params.rawResult.aborted === true,
  });
  let result: RunCommandResult = {
    ...filtered.result,
    output: clipped.text,
    truncated: clipped.truncated || params.rawResult.captureTruncated === true,
    captureTruncated: params.rawResult.captureTruncated,
  };
  if (
    params.outputFiltering &&
    filtered.filter.omitted &&
    !result.recovery &&
    !result.recoveryError &&
    !params.rawResult.captureTruncated &&
    rawText.length > 0
  ) {
    const recovery = persistOutputRecoveryText(
      params.rootDir,
      params.cmd,
      rawText,
      params.outputRecovery,
    );
    if (recovery?.ok) result = { ...result, recovery: recovery.ref };
    else if (recovery) result = { ...result, recoveryError: recovery.error };
  }
  return {
    result: exposeRecoveryWhenNeeded(result, filtered.filter),
    filter: filtered.filter,
    rawText,
    filteredText: filtered.result.output,
  };
}

function exposeRecoveryWhenNeeded(
  result: RunCommandResult,
  filter: OutputFilterResult,
): RunCommandResult {
  const expose = result.truncated || result.exitCode !== 0 || filter.omitted;
  return expose ? result : { ...result, recovery: undefined };
}

export function formatCommandResult(
  cmd: string,
  r: RunCommandResult,
  opts: { elevated?: boolean } = {},
): string {
  const header = r.timedOut
    ? r.timeoutSec !== undefined
      ? `$ ${cmd}\n[killed after timeout: ${r.timeoutSec}s limit reached]`
      : `$ ${cmd}\n[killed after timeout]`
    : r.aborted
      ? `$ ${cmd}\n[stopped before completion: the run was cancelled (user stop / turn interrupt), not a command failure]`
      : `$ ${cmd}\n[exit ${r.exitCode ?? "?"}]`;
  const notes: string[] = [];
  if (r.recovery) {
    const incomplete = r.recovery.complete
      ? ""
      : ` (INCOMPLETE: stored ${r.recovery.storedBytes}/${r.recovery.totalBytes} bytes)`;
    notes.push(`[full output: ${r.recovery.path}${incomplete}]`);
  } else if (r.recoveryError) {
    notes.push(`[output recovery failed: ${r.recoveryError}]`);
  }
  if (r.timedOut && r.timeoutSec !== undefined) {
    const elevatedNote = opts.elevated
      ? " The elevated command was force-stopped; verify its side effects before retrying."
      : "";
    if (r.timeoutSec >= MAX_COMMAND_TIMEOUT_SEC) {
      notes.push(
        `[timeout: the command reached the ${MAX_COMMAND_TIMEOUT_SEC}s ceiling.${elevatedNote} Do not retry with a longer timeout: narrow the command or use run_background for long-running work.]`,
      );
    } else {
      notes.push(
        `[timeout: do not guess how long the command needs.${elevatedNote} Retry with timeoutSec=${nextTimeoutSec(r.timeoutSec)} (one step up) only if it was making progress, or use run_background for long-running work.]`,
      );
    }
  }
  return [header, r.output, ...notes].filter(Boolean).join("\n");
}
