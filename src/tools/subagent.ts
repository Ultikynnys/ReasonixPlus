/** Isolated child loop. Inherits the parent registry minus delegation entry points and
 *  every plan tool; inherits the parent's hooks and loop policy, bar forced invariants. */

import { PLAN_TOOL_NAMES, capWithMarker, modelAcceptsImages } from "@reasonix/core-utils";
import { type DeepSeekClient, Usage } from "../client.js";
import {
  type ReasoningEffort,
  loadFallbackModels,
  loadMaxOutputTokens,
  loadModel,
  modelUsableFor,
  pickFallbackModel,
} from "../config.js";
import {
  DEFAULT_SUBAGENT_TIMEOUT_SEC,
  MAX_SUBAGENT_TIMEOUT_SEC,
  SUBAGENT_TIMEOUT_RANGE,
  clampTimeoutSec,
  parseTimeoutSecArg,
} from "../core/timeout.js";
import { deadlineSignal } from "../core/with-deadline.js";
import type { ResolvedHook } from "../hooks.js";
import { CacheFirstLoop } from "../loop.js";
import { CONTEXT_FOLD_RULE } from "../loop/compaction.js";
import { isQuotaExhaustedError } from "../loop/errors.js";
import { KEEP_LAST_IMAGES } from "../loop/image-retry.js";
import type { WarningCause } from "../loop/types.js";
import { DEFAULT_MAX_RESULT_TOKENS } from "../mcp/registry.js";
import { applyProjectMemory } from "../memory/project.js";
import { ImmutablePrefix } from "../memory/runtime.js";
import { timestampSuffix } from "../memory/session.js";
import { OPENCODE_REQUIRED_TOOL } from "../opencode-identity.js";
import {
  COMMAND_TIMEOUT_RULE,
  DELEGATION_TRIGGER,
  DELEGATION_WAVE_RULE,
  NEGATIVE_CLAIM_RULE,
  NO_EFFORT_LIMIT_RULE,
  SHARED_WORKSPACE_SAFETY,
  TIME_STAMP_RULE,
  TUI_FORMATTING_RULES,
  escalationContract,
} from "../prompt-fragments.js";
import { resolveContextTokens } from "../telemetry/stats.js";
import { ToolRegistry } from "../tools.js";
import { mergeSignals } from "./jobs.js";
import { closeWebFetchPagesForSession } from "./web.js";

export { DEFAULT_SUBAGENT_TIMEOUT_SEC, MAX_SUBAGENT_TIMEOUT_SEC };

/** Side-channel — subagents run inside a tool-dispatch frame, can't go through parent's `LoopEvent` stream. */
export interface SubagentEvent {
  kind: "start" | "progress" | "end" | "inner" | "phase" | "stream-progress";
  /** Stable per-spawn id; lets the UI key parallel runs apart instead of overwriting one shared row. */
  runId: string;
  /** Parent loop tool-call identity that owns this spawn. */
  parentCallId?: string;
  parentTurn?: number;
  /** Size of the dispatch wave this spawn ran in: >1 means it shared the wave with other
   *  calls, 1 means nothing overlapped it. The card renders it as parallel vs sequential. */
  waveSize?: number;
  task: string;
  skillName?: string;
  model?: string;
  /** Reasoning effort the child loop ran with; mirrored in the persisted result envelope. */
  effort?: ReasoningEffort;
  iter?: number;
  elapsedMs?: number;
  summary?: string;
  error?: string;
  /** See SubagentResult.stopReason. */
  stopReason?: string;
  /** See SubagentResult.stopCause. */
  stopCause?: WarningCause;
  turns?: number;
  usage?: Usage;
  /** When kind === "inner": the raw child loop event. Parent UI translates to a child summary. */
  inner?: import("../loop.js").LoopEvent;
  /** When kind === "phase": coarse status verb for the activity row. */
  phase?: "exploring" | "summarising";
  /** Latest prompt size reported by the child model call. Updates after every child turn. */
  contextTokens?: number;
  /** Context cap the child loop enforces (resolveContextTokens of the child model) — the meter denominator. */
  contextMax?: number;
  /** When kind === "stream-progress": monotonic char counters across the whole spawn, throttled. Lets the UI prove bytes are flowing during the long gaps between tool calls. `toolReadChars` is the sum of tool-result string lengths — the bytes pulled INTO the subagent from its reads/searches. */
  outputChars?: number;
  reasoningChars?: number;
  toolReadChars?: number;
  thought?: string;
}

let runIdCounter = 0;
function nextRunId(): string {
  runIdCounter++;
  return `sub-${runIdCounter.toString(36)}`;
}

export interface SubagentSink {
  current: ((ev: SubagentEvent) => void) | null;
}

/** Process-wide late-bound channel. `buildCodeToolset` runs before the TUI mounts, so its `subagentRunner` closure can't capture a UI ref directly — it reads `.current` at dispatch time. The TUI's `useSubagent` writes `.current` on mount. Both sides reference the same singleton object so prop-drilling through `chatCommand` is unnecessary. Tests / library callers that want isolation pass their own `subagentSink` to `buildCodeToolset` (overrides the singleton for that toolset). */
export const SHARED_SUBAGENT_SINK: SubagentSink = { current: null };

/** What the child loop gets: every inherited value resolved against the parent's loop,
 *  with compaction forced on. This is the ONE field list — the host-supplied bag below
 *  is derived from it, so neither can gain a field the other never sees. */
export interface ChildLoopConfig {
  /** Parent's configured context-window override. */
  ctxMaxOverride: number | undefined;
  /** Auto-compaction trigger fraction (the loop clamps it to [0.5, 0.95]). */
  autoCompactTriggerRatio: number | undefined;
  /** Post-compaction request budget, inherited from the parent's cost policy. */
  compactionTargetTokens: number | undefined;
  /** Per-response output cap (`max_tokens`); undefined = no cap. */
  maxOutputTokens: number | undefined;
  /** Per-tool-result token cap from the parent's cost policy. */
  maxResultTokens: number;
  /** Image parts resent per request, from the parent's cost policy. */
  keepImages: number;
  /** The user's PreToolUse / PostToolUse hooks: a control the parent's calls honour, so
   *  a child calling the same tools has to honour it too. */
  hooks: ResolvedHook[] | undefined;
  /** `cwd` reported to hooks — the workspace root the parent runs them in. */
  hookCwd: string | undefined;
  /** Never optional: an unattended child that overflows has nobody to compact for it. */
  autoCompact: true;
}

/** What a host supplies: the inherited fields, all optional, minus the ones the child
 *  forces. Derived from ChildLoopConfig so the two can never drift apart. */
export type SubagentLoopOptions = Partial<
  Omit<ChildLoopConfig, "autoCompact" | "maxResultTokens" | "keepImages">
> & { maxResultTokens?: number; keepImages?: number };

/** The child loop's config: an inherited value wins, config/env supplies the fallback for
 *  hosts that pass no bag, and auto-compaction is forced on. `defaults` is a parameter
 *  rather than a hidden read so the policy stays testable. */
export function childLoopOptions(
  inherited?: SubagentLoopOptions,
  defaults: {
    maxOutputTokens?: number;
    maxResultTokens: number;
    keepImages: number;
  } = {
    maxOutputTokens: loadMaxOutputTokens(),
    maxResultTokens: DEFAULT_MAX_RESULT_TOKENS,
    keepImages: KEEP_LAST_IMAGES,
  },
): ChildLoopConfig {
  return {
    ctxMaxOverride: inherited?.ctxMaxOverride,
    autoCompactTriggerRatio: inherited?.autoCompactTriggerRatio,
    compactionTargetTokens: inherited?.compactionTargetTokens,
    maxOutputTokens: inherited?.maxOutputTokens ?? defaults.maxOutputTokens,
    maxResultTokens: inherited?.maxResultTokens ?? defaults.maxResultTokens,
    keepImages: inherited?.keepImages ?? defaults.keepImages,
    hooks: inherited?.hooks,
    hookCwd: inherited?.hookCwd,
    // A dead run is worse than an early fold: nobody can press compact for a child.
    autoCompact: true,
  };
}

export interface SpawnSubagentOptions {
  client: DeepSeekClient;
  parentRegistry: ToolRegistry;
  system: string;
  task: string;
  model?: string;
  /** Config file the model and backup list resolve against; a spawn never reads the
   *  real user config when the caller pins this. */
  configPath?: string;
  /** Thinking budget for this run. Omitted → the constrained subagent default. */
  effort?: ReasoningEffort;
  maxResultChars?: number;
  sink?: SubagentSink;
  /** Forwarded into the child loop so parent Esc cancels nested work. */
  parentSignal?: AbortSignal;
  /** Wall-clock limit for this run in seconds. Defaults to DEFAULT_SUBAGENT_TIMEOUT_SEC
   *  and is clamped to [1, MAX_SUBAGENT_TIMEOUT_SEC]. */
  timeoutSec?: number;
  skillName?: string;
  parentCallId?: string;
  parentTurn?: number;
  /** See SubagentEvent.waveSize — supplied by the dispatcher, absent when unknown. */
  waveSize?: number;
  /** Scopes the child registry to these names, MCP tools included; an entry ending in
   *  `*` grants a name prefix (`ghidra_*`), so one list can span several servers.
   *  NEVER_INHERITED still wins. */
  allowedTools?: readonly string[];
  /** Whether the child model accepts images. Hides vision-only tools from its
   *  prefix and refuses them at dispatch; defaults to the declared check. */
  acceptsImages?: (model: string) => boolean;
  /** Continue an earlier session instead of starting fresh — loads the prior messages from disk; `task` is treated as a continuation nudge. */
  resumeSession?: string;
  /** Everything the child loop inherits from the parent loop (cap, compaction trigger,
   *  iteration/output caps, tool hooks). */
  inherited?: SubagentLoopOptions;
}

export interface SubagentResult {
  success: boolean;
  output: string;
  error?: string;
  turns: number;
  toolIters: number;
  elapsedMs: number;
  model: string;
  /** Reasoning effort handed to the child loop, after the subagent default is applied. */
  effort?: ReasoningEffort;
  skillName?: string;
  /** Zero-filled when no API calls landed so consumers always see a valid shape. */
  usage: Usage;
  /** True when the child terminated without a full answer (a user-abort placeholder) — `output` carries the placeholder text, routed to `error`. */
  forcedSummary?: boolean;
  /** The child loop's own explanation for a terminal stop it initiated. Present so
   *  the parent reads WHY the run ended instead of an unattributed "no answer". */
  stopReason?: string;
  /** Machine tag for that stop. `repetition-guard` means the run was terminated
   *  as lost (degenerate loop) and is the one stop that may carry no answer. */
  stopCause?: WarningCause;
  /** The provider's quota/credits ran out, so replaying this model cannot help.
   *  The spawn site walks the configured backup models while this is set. */
  quotaExhausted?: boolean;
  /** The run hit its wall-clock limit (not a parent/cancel abort) and was stopped. */
  timedOut?: boolean;
}

export interface SubagentToolOptions {
  /** A client, or a per-model resolver so a mid-session model switch applies to the next
   *  spawn without rebuilding the toolset. */
  client: DeepSeekClient | ((model: string) => DeepSeekClient);
  /** Config path for fallback-model usability checks. */
  configPath?: string;
  defaultSystem?: string;
  projectRoot?: string;
  /** Fixed model id, or a live getter read at spawn time. */
  defaultModel?: string | (() => string);
  /** Session thinking budget: a fixed level, or a live getter read at spawn time so a
   *  mid-session effort change applies to the next child without rebuilding the toolset. */
  effort?: ReasoningEffort | (() => ReasoningEffort);
  maxResultChars?: number;
  sink?: SubagentSink;
  /** Fires once per spawn, after `spawnSubagent` returns and before its result is formatted for the parent. Bind a `SubagentTelemetry.record` here for automatic distillation capture. */
  onSpawnComplete?: (result: SubagentResult) => void;
  /** Live inherited-loop options, resolved at spawn time so a mid-session cap, ratio or
   *  hook change applies to the next child without rebuilding the toolset. */
  inherited?: () => SubagentLoopOptions | undefined;
  /** Image capability predicate shared with the parent tab; read at spawn time. */
  acceptsImages?: (model: string) => boolean;
}

/** Memory-stable prefix — shared across spawns, cached. The model-dependent escalation contract is appended per spawn so a pro spawn doesn't get told it's running on flash (#582). */
export const SUBAGENT_BASE_SYSTEM = `You are a Reasonix+ subagent. The parent agent spawned you to handle one focused subtask, then return.

Rules:
- Stay on the task you were given. Do not expand scope.
- Use the tools you have. A tool you cannot see was not granted to this run: MCP tools, when this run has them, arrive under their server-name prefix. You share the parent's sandbox and safety rules.
- When you're done, your final assistant message is the only thing the parent will see: make it complete and self-contained. Never end silently. No follow-up offers, no questions, no "let me know if you need more."
- Write that message for the parent agent to act on, and for a person to read: what you actually did (the files you read or changed, the commands you ran), what you found, what you verified and what you only assumed, and why you stopped. Concrete names and results, no narration of intent, and a few lines rather than a transcript of every step.
- You must return an answer. Ending a run with nothing is a failure, and nobody will ask you again: stop calling tools and return the best answer you have when the task is done, naming what you could not verify.
- ${NO_EFFORT_LIMIT_RULE}
- ${CONTEXT_FOLD_RULE}
- ${TIME_STAMP_RULE}

${NEGATIVE_CLAIM_RULE}

${TUI_FORMATTING_RULES}`;

const DEFAULT_MAX_RESULT_CHARS = 8000;

/** The model a child runs: the caller's choice, or the main agent's configured model,
 *  screened by the same usability check and backup list the main chat fails over with.
 *  A subagent never invents a model of its own. */
export function resolveSubagentModel(primary?: string, configPath?: string): string {
  const intended = primary?.trim() || loadModel(configPath);
  const usable = (model: string): boolean => {
    try {
      return modelUsableFor(model, configPath);
    } catch {
      return false;
    }
  };
  if (usable(intended)) return intended;
  return pickFallbackModel(loadFallbackModels(configPath), new Set([intended]), usable) ?? intended;
}
/** Fallback only: hosts pass the session's effort through `effort`, so a child
 *  reasons at the same depth as the chat that spawned it. */
const DEFAULT_SUBAGENT_EFFORT: ReasoningEffort = "high";

export const SUBAGENT_TOOL_NAME = "spawn_subagent";
/** Delegation entry points are excluded → depth=1 hard cap; every plan tool is excluded
 *  too, ungated ones included: a child that can read the parent's plan will work a task
 *  nobody delegated to it, and a plan picker must never surface mid-parent-turn. */
export const NEVER_INHERITED_TOOLS: ReadonlySet<string> = new Set<string>([
  SUBAGENT_TOOL_NAME,
  ...PLAN_TOOL_NAMES,
]);

/** One `allowed-tools` entry against one tool name: exact, or a prefix when the entry
 *  ends in `*` (`ghidra_*` grants a bridged server's surface without listing every
 *  tool). No other pattern syntax is read, so an entry is never an accidental regex. */
export function allowEntryCovers(entry: string, toolName: string): boolean {
  const trimmed = entry.trim();
  if (!trimmed) return false;
  return trimmed.endsWith("*") ? toolName.startsWith(trimmed.slice(0, -1)) : trimmed === toolName;
}

/** Whether the allow-list grants this tool. The fork and the spawn-time validation read
 *  the list through this one rule, so a pattern cannot widen the child and still be
 *  reported as an unregistered name. */
export function allowListCovers(allow: Iterable<string>, toolName: string): boolean {
  for (const entry of allow) {
    if (allowEntryCovers(entry, toolName)) return true;
  }
  return false;
}

/** Clamp an explicit subagent wall-clock limit to a schema-valid integer in
 *  [1, MAX_SUBAGENT_TIMEOUT_SEC]. NaN falls back to the default; infinities clamp. */
export function clampSubagentTimeoutSec(timeoutSec: number | undefined): number {
  return clampTimeoutSec(timeoutSec, SUBAGENT_TIMEOUT_RANGE);
}

/** The one stop that kills a run outright instead of forcing an answer out of it —
 *  the single predicate behind both the error text and the `terminated` flag. */
function isRepetitionGuardStop(cause: WarningCause | undefined): boolean {
  return cause === "repetition-guard";
}

/** Grace a stopped child gets to give back its pending step before the parent stops
 *  waiting for it. Long enough for an aborted request to surface its own reason. */
const ABANDON_GRACE_MS = 1_500;

/** One child step, cut short by the parent's stop. A cooperative abort settles the step,
 *  so the child's own reason survives; a tool call that ignores its abort would hold the
 *  iterator open forever, so after the grace this resolves `null` and the run is closed. */
function stepOrAbandon<T>(
  steps: AsyncIterator<T>,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<T> | null> {
  const next = steps.next();
  if (!signal) return next;
  return new Promise((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const settle = (): void => {
      if (grace) clearTimeout(grace);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      grace = setTimeout(() => {
        settle();
        resolve(null);
      }, ABANDON_GRACE_MS);
    };
    // An abort that landed before this step started still applies: a listener alone
    // would never fire for a signal that is already aborted.
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    next.then(
      (value) => {
        settle();
        resolve(value);
      },
      (err) => {
        settle();
        reject(err);
      },
    );
  });
}

/** Errors captured in the result shape, never thrown — caller decides how to surface. */
export async function spawnSubagent(opts: SpawnSubagentOptions): Promise<SubagentResult> {
  const model = resolveSubagentModel(opts.model, opts.configPath);
  const acceptsImages = opts.acceptsImages ?? modelAcceptsImages;
  const effort = opts.effort ?? DEFAULT_SUBAGENT_EFFORT;
  // The child inherits the parent's configured cap, so its enforced limit and the
  // denominator the UI's ctx meter displays are the same number the tab runs on.
  const contextMax = resolveContextTokens(model, opts.inherited?.ctxMaxOverride);
  const maxResultChars = opts.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const timeoutSec = clampSubagentTimeoutSec(opts.timeoutSec);
  const timeoutMessage = `subagent timed out after ${timeoutSec}s`;
  const sink = opts.sink;
  const skillName = opts.skillName;
  const parentCallId = opts.parentCallId;
  const parentTurn = opts.parentTurn;
  const runId = nextRunId();
  const sessionName = opts.resumeSession ?? `subagent-${runId}-${timestampSuffix()}`;

  const startedAt = Date.now();
  /** Later events repeat it, so they carry a preview; START carries it whole. */
  const taskPreview = opts.task.length > 30 ? `${opts.task.slice(0, 30)}…` : opts.task;
  const emit = (event: Omit<SubagentEvent, "parentCallId" | "parentTurn" | "effort">): void => {
    sink?.current?.({
      ...event,
      effort,
      ...(parentCallId ? { parentCallId } : {}),
      ...(parentTurn !== undefined ? { parentTurn } : {}),
    });
  };
  emit({
    kind: "start",
    runId,
    task: opts.task,
    skillName,
    model,
    iter: 0,
    elapsedMs: 0,
    waveSize: opts.waveSize,
    // The meter denominator is known at spawn time, before the first model call.
    contextMax,
  });

  if (opts.allowedTools) {
    const registered = opts.parentRegistry.specs().map((spec) => spec.function.name);
    const missing = opts.allowedTools.filter(
      (entry) => !registered.some((name) => allowEntryCovers(entry, name)),
    );
    if (missing.length > 0) {
      const errorMessage = `subagent allow-list names tool(s) the parent does not register: ${missing.join(", ")}. Check the spelling, or use an entry ending in "*" to match by name prefix.`;
      emit({
        kind: "end",
        runId,
        task: taskPreview,
        skillName,
        model,
        iter: 0,
        elapsedMs: Date.now() - startedAt,
        error: errorMessage,
        turns: 0,
        usage: new Usage(),
      });
      return {
        success: false,
        output: "",
        error: errorMessage,
        turns: 0,
        toolIters: 0,
        elapsedMs: Date.now() - startedAt,
        model,
        effort,
        skillName,
        usage: new Usage(),
      };
    }
  }

  const childTools = opts.allowedTools
    ? forkRegistryWithAllowList(
        opts.parentRegistry,
        new Set(
          opts.parentRegistry.has(OPENCODE_REQUIRED_TOOL)
            ? [...opts.allowedTools, OPENCODE_REQUIRED_TOOL]
            : opts.allowedTools,
        ),
        NEVER_INHERITED_TOOLS,
      )
    : forkRegistryExcluding(opts.parentRegistry, NEVER_INHERITED_TOOLS);
  const childSystem = childTools.has("run_command")
    ? `${opts.system}\n\n${COMMAND_TIMEOUT_RULE}`
    : opts.system;
  const childPrefix = new ImmutablePrefix({
    system: childSystem,
    toolSpecs: childTools.specs({ acceptsImages: acceptsImages(model) }),
  });
  const childLoop = new CacheFirstLoop({
    // Inherited FIRST, so the forced invariants below can never be overridden by the
    // bag: it carries data from another object, not policy of its own.
    ...childLoopOptions(opts.inherited),
    client: opts.client,
    prefix: childPrefix,
    tools: childTools,
    model,
    acceptsImages,
    // The child thinks on the session's current effort, so a delegated task reasons
    // as hard as the chat that commissioned it. Only a caller that hands no effort
    // down at all falls back to the constrained subagent budget.
    reasoningEffort: effort,
    stream: true,
    session: sessionName,
    // ALWAYS on, regardless of the parent's config: a child has no operator to
    // notice a degenerate stream, and a runaway child spends real tokens before
    // any budget caps it. Terminating a lost run early is the cheap outcome.
    repetitionGuardEnabled: true,
    // Nobody can type "continue" into a child: the loop drives the cap's own
    // recovery (wrap-up nudge, then a forced summary carrying the reason).
    unattended: true,
    // A plan belongs to the session that authored it: no injection, no adoption.
    planContext: false,
  });
  // Wire the merged deadline/parent signal to child-abort. Two pitfalls we have to
  // handle:
  //
  //   1. `addEventListener("abort", ...)` does NOT fire for a signal that's already
  //      aborted (the abort event has already been dispatched once and `once: true`
  //      is moot). If the parent or the deadline aborted between dispatch entry and
  //      our listener attach, the listener stays silent forever and the child runs
  //      free. Check `.aborted` synchronously and forward immediately.
  //
  //   2. childLoop.step() reassigns its internal _turnAbort at the top of step().
  //      loop.ts forwards prior aborted state into the fresh controller, so abort()
  //      called BEFORE step() runs still kills the new step at iter 0.
  const deadline = deadlineSignal(timeoutSec * 1000, timeoutMessage, opts.parentSignal);
  // Latch which source fired first: a parent/cancel abort can win the race and
  // the deadline timer can still elapse during the grace period afterwards.
  let stoppedByDeadline = false;
  const onAbort = () => {
    stoppedByDeadline = deadline.timedOut();
    childLoop.abort();
  };
  if (deadline.signal.aborted) {
    stoppedByDeadline = deadline.timedOut();
    childLoop.abort();
  } else {
    deadline.signal.addEventListener("abort", onAbort, { once: true });
  }

  let final = "";
  let errorMessage: string | undefined;
  let quotaExhausted = false;
  let stopReason: string | undefined;
  let stopCause: WarningCause | undefined;
  let toolIter = 0;
  let summarisingEmitted = false;
  let forcedSummaryFired = false;
  let outputChars = 0;
  let streamedContent = "";
  let reasoningChars = 0;
  let toolReadChars = 0;
  let contextTokens = 0;
  let lastStreamEmitAt = 0;
  let charsSinceLastEmit = 0;
  let recentThought = "";
  // Throttle gates — 200ms or 400 chars between emits, whichever first.
  // Cheap enough that React doesn't drown, often enough that the seconds
  // counter has company.
  const STREAM_EMIT_INTERVAL_MS = 200;
  const STREAM_EMIT_CHARS = 400;
  /** Cadence of the silence-breaker below. */
  const HEARTBEAT_MS = 1000;
  /** The one place a live-counter event is built, so a new counter cannot reach the
   *  throttled path and miss the heartbeat. `resetCharBudget` is the caller's: a
   *  heartbeat reports the clock without spending the delta budget it does not own. */
  const emitStreamProgress = (now: number, resetCharBudget: boolean): void => {
    lastStreamEmitAt = now;
    if (resetCharBudget) charsSinceLastEmit = 0;
    emit({
      kind: "stream-progress",
      runId,
      task: taskPreview,
      skillName,
      model,
      iter: toolIter,
      elapsedMs: now - startedAt,
      contextTokens,
      contextMax,
      outputChars,
      reasoningChars,
      toolReadChars,
      ...(recentThought ? { thought: recentThought } : {}),
    });
  };
  const maybeEmitStreamProgress = (now: number, force: boolean): void => {
    if (!sink?.current) return;
    if (
      !force &&
      now - lastStreamEmitAt < STREAM_EMIT_INTERVAL_MS &&
      charsSinceLastEmit < STREAM_EMIT_CHARS
    ) {
      return;
    }
    emitStreamProgress(now, true);
  };
  // Nothing else reports while the child waits on its provider: the wrapper speaks on a
  // delta, a tool, or a stop, and a request sitting queued for minutes is none of those.
  // Without this tick the card keeps the `start` event's elapsed of 0s, so a slow spawn
  // and a hung one draw identically. Gated on the delta interval so it only fills
  // silences; every early return above leaves before this timer exists.
  const heartbeatTick = (): void => {
    if (!sink?.current) return;
    const now = Date.now();
    if (now - lastStreamEmitAt < STREAM_EMIT_INTERVAL_MS) return;
    try {
      emitStreamProgress(now, false);
    } catch {
      // A timer callback has no caller to report to, and a transport that died under
      // the card must not escalate a clock tick into an uncaught exception. The stamp
      // above is already advanced, so the next beat simply retries.
    }
  };
  const heartbeat = setInterval(heartbeatTick, HEARTBEAT_MS);
  heartbeat.unref?.();
  /** The child's step iterator, driven one event at a time so a parent stop can cut a
   *  step short instead of waiting for whatever is holding it. */
  const steps = childLoop.step(opts.task)[Symbol.asyncIterator]();
  /** Set when the parent stopped a step the child would not give back. */
  let abandoned = false;
  try {
    while (true) {
      const next = await stepOrAbandon(steps, deadline.signal);
      if (next === null) {
        abandoned = true;
        break;
      }
      if (next.done) break;
      const ev = next.value;
      emit({ kind: "inner", runId, task: taskPreview, skillName, model, inner: ev });

      if (ev.role === "tool") {
        recentThought = "";
        toolIter++;
        // New tool dispatched — the model went back to deciding, summarising flag resets so the next final-answer delta re-emits.
        summarisingEmitted = false;
        toolReadChars += ev.content?.length ?? 0;
        emit({
          kind: "progress",
          runId,
          task: taskPreview,
          skillName,
          model,
          iter: toolIter,
          elapsedMs: Date.now() - startedAt,
        });
        // Force-emit so the read counter ticks visibly even if the
        // subsequent assistant_delta gap is short and the throttle gates
        // would otherwise hold the next emit back.
        maybeEmitStreamProgress(Date.now(), true);
      }
      if (ev.role === "assistant_delta") {
        const dContent = ev.content?.length ?? 0;
        const dReason = ev.reasoningDelta?.length ?? 0;
        const delta = ev.reasoningDelta || ev.content || "";
        if (delta) {
          recentThought = (recentThought + delta).slice(-800);
        }
        if (dContent > 0 || dReason > 0) {
          streamedContent += ev.content ?? "";
          outputChars += dContent;
          reasoningChars += dReason;
          charsSinceLastEmit += dContent + dReason;
          maybeEmitStreamProgress(Date.now(), false);
        }
      }
      // First content delta (no concurrent tool_call_delta role) = the
      // model is now writing its final answer, not deciding the next tool.
      if (ev.role === "assistant_delta" && !summarisingEmitted && (ev.content ?? "").length > 0) {
        summarisingEmitted = true;
        emit({
          kind: "phase",
          runId,
          task: taskPreview,
          skillName,
          model,
          phase: "summarising",
          iter: toolIter,
          elapsedMs: Date.now() - startedAt,
        });
      }
      if (ev.role === "assistant_final") {
        if (ev.stats) {
          contextTokens = ev.stats.usage.promptTokens;
          maybeEmitStreamProgress(Date.now(), true);
        }
        if (ev.forcedSummary) {
          // forcedSummary marks a placeholder final rather than a real answer.
          // A parent-abort placeholder is routed to `error`; a deadline stop owns
          // the outcome below and must never turn its placeholder into a final.
          if (opts.parentSignal?.aborted && !stoppedByDeadline) {
            errorMessage = ev.content?.trim() || "subagent aborted before producing an answer";
          } else if (!stoppedByDeadline) {
            final = ev.content ?? "";
            forcedSummaryFired = true;
          }
        } else {
          final = ev.content ?? "";
        }
      }
      if (ev.role === "error") {
        errorMessage = ev.error ?? "subagent error";
        // Only a quota/credits refusal is worth another spawn on a different
        // model; a malformed request or a bad key would fail just as fast.
        if (isQuotaExhaustedError(ev.errorDetail?.message)) quotaExhausted = true;
      }
      if (ev.role === "warning" && ev.severity === "high" && ev.content && ev.cause) {
        // The child loop's only statement of WHY it stopped. A warning never
        // reaches the parent by itself, so keep the last terminal one for attribution.
        // Transient warnings (compaction, retries, reconnects) carry no cause and
        // must not become the parent's explanation of the stop.
        stopReason = ev.content;
        stopCause = ev.cause;
      }
    }
  } catch (err) {
    errorMessage = (err as Error).message;
  } finally {
    clearInterval(heartbeat);
    deadline.signal.removeEventListener("abort", onAbort);
    deadline.cancel();
    // The child's session ends here; its headless page must not stay pinned and alive.
    await closeWebFetchPagesForSession(sessionName).catch(() => undefined);
    if (abandoned) {
      // The child is still inside a step that outlived its own abort. Ask it to close and
      // leave it there: the parent's turn must not wait on a tool call that never returns,
      // and the run's own progress stops with the heartbeat above.
      const closed = steps.return?.(undefined);
      if (closed) void closed.catch(() => undefined);
    }
  }
  const timedOut = stoppedByDeadline;
  if (timedOut) {
    // The deadline owns the outcome: a forced abort placeholder or partial stream
    // is not a final answer, and the run must report why it stopped.
    final = "";
    forcedSummaryFired = false;
    errorMessage = timeoutMessage;
  }
  // The loop yields `done` without an `error` event when its API call
  // is aborted mid-flight (intentional UX — see the matching catch in
  // CacheFirstLoop.step). From a SUBAGENT consumer's perspective that
  // still counts as a failure: no answer came back, the parent has
  // nothing to render. Synthesize an error so `success: false` and the
  // UI surfaces the abort instead of returning empty output.
  if (!timedOut && !final && streamedContent.trim() && stopReason) {
    // Content already streamed is real work: keep it as the partial result for
    // ANY stop. A loop-initiated stop carries no error text here, so the reason
    // rides alongside instead of replacing it.
    final = streamedContent.trim();
    forcedSummaryFired = true;
    errorMessage = undefined;
  }
  // The repetition guard terminated this run: it is lost by construction, and the
  // guard firing is the ONE stop allowed to carry no answer. Prompting a
  // degenerate run again is exactly how the tokens get burned.
  if (!timedOut && !final && isRepetitionGuardStop(stopCause)) {
    errorMessage = stopReason
      ? `subagent terminated by the repetition guard: ${stopReason}`
      : "subagent terminated by the repetition guard";
  }
  if (!errorMessage && !final) {
    errorMessage = opts.parentSignal?.aborted
      ? "subagent aborted before producing an answer"
      : stopReason
        ? `subagent stopped before producing a final answer: ${stopReason}`
        : "subagent ended without producing an answer";
  }

  const elapsedMs = Date.now() - startedAt;
  const turns = childLoop.stats.turns.length;
  const usage = aggregateChildUsage(childLoop);

  const truncated = capWithMarker(final, maxResultChars, {
    hint: "ask the subagent for a tighter summary if you need more",
  }).text;

  emit({
    kind: "end",
    runId,
    task: taskPreview,
    skillName,
    model,
    iter: toolIter,
    elapsedMs,
    summary: errorMessage ? undefined : truncated.slice(0, 120),
    error: errorMessage,
    ...(stopReason ? { stopReason } : {}),
    ...(stopCause ? { stopCause } : {}),
    turns,
    usage,
    contextTokens,
    contextMax,
  });

  return {
    success: !errorMessage && !forcedSummaryFired,
    output: errorMessage ? "" : truncated,
    error: errorMessage,
    turns,
    toolIters: toolIter,
    elapsedMs,
    model,
    effort,
    skillName,
    usage,
    forcedSummary: forcedSummaryFired || undefined,
    ...(stopReason ? { stopReason } : {}),
    ...(stopCause ? { stopCause } : {}),
    ...(quotaExhausted ? { quotaExhausted: true } : {}),
    ...(timedOut ? { timedOut: true } : {}),
  };
}

/** Zero-filled when no API calls landed so downstream consumers always see a valid shape. */
function aggregateChildUsage(loop: CacheFirstLoop): Usage {
  const agg = new Usage();
  for (const t of loop.stats.turns) {
    agg.promptTokens += t.usage.promptTokens;
    agg.completionTokens += t.usage.completionTokens;
    agg.totalTokens += t.usage.totalTokens;
    agg.promptCacheHitTokens += t.usage.promptCacheHitTokens;
    agg.promptCacheMissTokens += t.usage.promptCacheMissTokens;
  }
  return agg;
}

export function formatSubagentResult(r: SubagentResult): string {
  // Model and effort metadata ride in the result envelope so the UI can render
  // them even when the live `subagent.progress` event stream (which normally
  // carries them) was never attached — e.g. after a session reload, where
  // `subagentRuns` is not persisted.
  const meta = {
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    // The loop's own reason for stopping. Skipped when the forced summary body
    // already IS that text, so the parent does not read the same sentence twice.
    ...(r.stopReason && r.stopReason !== r.output ? { stop_reason: r.stopReason } : {}),
    ...(r.stopCause ? { stop_cause: r.stopCause } : {}),
    // Derived, not a second flag to keep in sync: the guard is the only stop that
    // kills a run outright.
    ...(isRepetitionGuardStop(r.stopCause) ? { terminated: true } : {}),
    ...(r.timedOut ? { timed_out: true } : {}),
  };
  if (r.forcedSummary) {
    return JSON.stringify({
      success: false,
      partial: true,
      output: r.output,
      turns: r.turns,
      tool_iters: r.toolIters,
      elapsed_ms: r.elapsedMs,
      ...meta,
      note: "Subagent was force-summarized: it was stopped before finishing and never produced an answer of its own. `output` carries what it had produced: useful but potentially incomplete. Decide whether to accept the partial, narrow the task and re-spawn, or fall back to direct tools.",
    });
  }
  if (!r.success) {
    return JSON.stringify({
      success: false,
      error: r.error ?? "unknown subagent error",
      turns: r.turns,
      tool_iters: r.toolIters,
      elapsed_ms: r.elapsedMs,
      ...meta,
    });
  }
  return JSON.stringify({
    success: true,
    output: r.output,
    turns: r.turns,
    tool_iters: r.toolIters,
    elapsed_ms: r.elapsedMs,
    ...meta,
  });
}

/** The one subagent tool: a child is its `task` plus, optionally, the tools it may use.
 *  Everything else (model, effort, caps, compaction, hooks, cwd) is inherited from the
 *  parent loop, and the task carries the instructions. */
export function registerSubagentTool(
  parentRegistry: ToolRegistry,
  opts: SubagentToolOptions,
): ToolRegistry {
  const baseSystem = `${opts.defaultSystem ?? SUBAGENT_BASE_SYSTEM}\n\n${SHARED_WORKSPACE_SAFETY}`;
  // Bake project memory into the default once — re-reading on every
  // spawn would (a) make the child prefix unstable when REASONIX.md
  // changes mid-session, defeating cache reuse across multiple
  // subagent calls, and (b) cost a stat() per call. The parent itself
  // also reads memory once at startup; matching that semantics keeps
  // subagent and parent on the same page. The escalation contract is
  // appended per-spawn against the spawn's resolved model id (#582).
  const defaultSystemBase = opts.projectRoot
    ? applyProjectMemory(baseSystem, opts.projectRoot)
    : baseSystem;
  /** Read per spawn, so a model switch mid-session applies to the next child. The
   *  host's choice goes through the same screening and backup list as the main agent,
   *  so a spawn never starts on a model this machine cannot run. */
  const resolveModel = (): string =>
    resolveSubagentModel(
      typeof opts.defaultModel === "function" ? opts.defaultModel() : opts.defaultModel,
      opts.configPath,
    );
  /** Read per spawn: the child thinks on the session's current effort. Undefined
   *  leaves `spawnSubagent` to apply the constrained default, so that default lives
   *  in exactly one place. */
  const resolveEffort = (): ReasoningEffort | undefined =>
    typeof opts.effort === "function" ? opts.effort() : opts.effort;
  const resolveClient = (model: string): DeepSeekClient =>
    typeof opts.client === "function" ? opts.client(model) : opts.client;
  const maxResultChars = opts.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;

  parentRegistry.register({
    name: SUBAGENT_TOOL_NAME,
    parallelSafe: true,
    description: `Run one subtask in an isolated subagent and return only its final answer. It shares your sandbox, safety rules and run settings but sees none of your conversation, so put everything needed in 'task'. ${DELEGATION_TRIGGER} ${DELEGATION_WAVE_RULE} ${DEFAULT_SUBAGENT_TIMEOUT_SEC}-second default wall-clock limit per spawn; raise timeoutSec only when needed.`,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "Complete instruction: what to do, files/symbols involved, and what the final answer must contain.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional tool whitelist, e.g. ['read_file','search_content'] or ['ghidra_*'] for a server. Omit for all tools except delegation and plan tools.",
        },
        timeoutSec: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SUBAGENT_TIMEOUT_SEC,
          description: `Wall-clock limit. Default ${DEFAULT_SUBAGENT_TIMEOUT_SEC}, max ${MAX_SUBAGENT_TIMEOUT_SEC}. Pass it explicitly only when genuinely needed; after a timeout raise one modest step from the failed limit; never guess durations.`,
        },
      },
      required: ["task"],
    },
    fn: async (args: { task?: unknown; tools?: unknown; timeoutSec?: unknown }, ctx) => {
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) {
        return JSON.stringify({
          error: "spawn_subagent requires a non-empty 'task' argument.",
        });
      }
      const tools = Array.isArray(args.tools)
        ? args.tools.filter(
            (name): name is string => typeof name === "string" && name.trim() !== "",
          )
        : [];
      let timeoutSec: number | undefined;
      if (args.timeoutSec !== undefined) {
        const parsed = parseTimeoutSecArg(args.timeoutSec);
        if (parsed === null) {
          return JSON.stringify({
            error: `spawn_subagent timeoutSec must be a finite number between 1 and ${MAX_SUBAGENT_TIMEOUT_SEC} seconds.`,
          });
        }
        timeoutSec = clampSubagentTimeoutSec(parsed);
      }
      // One wall-clock budget covers the primary and any quota failover, so the
      // advertised limit is the tool call's total limit, not per attempt.
      const initialTimeoutSec = timeoutSec ?? DEFAULT_SUBAGENT_TIMEOUT_SEC;
      const deadlineAt = Date.now() + initialTimeoutSec * 1000;
      /** One spawn attempt on `model`, with its per-spawn bookkeeping. Split out so
       *  the quota fallback below can re-spawn without duplicating any of it. */
      const runSpawn = async (
        spawnModel: string,
        attemptTimeoutSec: number,
      ): Promise<SubagentResult> => {
        const effort = resolveEffort();
        const result = await spawnSubagent({
          client: resolveClient(spawnModel),
          parentRegistry,
          system: `${defaultSystemBase}\n\n${escalationContract(spawnModel)}`,
          task,
          model: spawnModel,
          // Spread conditionally: an undefined key would let the spread override a
          // default a future spawnSubagent applies differently.
          ...(effort ? { effort } : {}),
          maxResultChars,
          sink: opts.sink,
          // The whitelist IS the child's tool set; absent means "inherit mine".
          ...(tools.length > 0 ? { allowedTools: tools } : {}),
          // This call's own identity, so every progress event names the card that
          // spawned it. Two parallel spawns in one turn are otherwise
          // indistinguishable and the UI cannot attach either run's rows.
          ...(ctx?.callId ? { parentCallId: ctx.callId } : {}),
          ...(ctx?.turn !== undefined ? { parentTurn: ctx.turn } : {}),
          ...(ctx?.waveSize !== undefined ? { waveSize: ctx.waveSize } : {}),
          parentSignal: mergeSignals(ctx?.signal, ctx?.cancelSignal),
          timeoutSec: attemptTimeoutSec,
          inherited: opts.inherited?.(),
          acceptsImages: opts.acceptsImages,
        });
        if (opts.onSpawnComplete) {
          try {
            opts.onSpawnComplete(result);
          } catch {
            // Telemetry callback errors must not break the spawn-tool dispatch.
          }
        }
        return result;
      };

      // A child whose provider runs out of quota would otherwise burn its whole
      // budget on one dead model and hand the parent nothing. Walk the same
      // backup list the main chat uses, in order, while the attempt reports a
      // quota wall and the parent has not cancelled.
      //
      // Only a per-model client resolver can route a backup to its own provider and
      // endpoint; a single fixed client is bound to the primary's, so pushing another
      // provider's model id through it would hit the wrong endpoint. No resolver, no
      // failover. A partial answer also stops the chain: the parent already has work
      // to use, and re-spawning would redo its side effects.
      const canReroute = typeof opts.client === "function";
      const fallbacks = loadFallbackModels(opts.configPath);
      const primaryModel = resolveModel();
      const triedModels = new Set([primaryModel]);
      let result = await runSpawn(primaryModel, initialTimeoutSec);
      while (canReroute && result.quotaExhausted && !result.timedOut && !result.output.trim()) {
        if (ctx?.signal?.aborted || ctx?.cancelSignal?.aborted) break;
        const next = pickFallbackModel(fallbacks, triedModels, (candidate) =>
          modelUsableFor(candidate, opts.configPath),
        );
        if (!next) break;
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs < 1_000) break;
        const remainingSec = Math.max(1, Math.floor(remainingMs / 1000));
        triedModels.add(next);
        try {
          result = await runSpawn(next, remainingSec);
        } catch (err) {
          // Building or running THIS backup threw (e.g. its provider credential
          // vanished between the screen and the spawn). That is a fact about one
          // model, not the list: keep the honest quota failure so far and fall
          // through to the next configured backup, exactly like the chat's chain.
          process.stderr.write(
            `reasonix: subagent failover to ${next} failed — ${(err as Error).message}\n`,
          );
        }
      }
      return formatSubagentResult(result);
    },
  });

  return parentRegistry;
}

/** Registry forks inherit policy but start fresh state; plan
 *  mode propagates, so a child spawned in plan mode cannot escape it. */
export function forkRegistryExcluding(
  parent: ToolRegistry,
  exclude: ReadonlySet<string>,
): ToolRegistry {
  const child = new ToolRegistry({ rateLimit: parent.rateLimitPolicy });
  for (const spec of parent.allSpecs()) {
    const name = spec.function.name;
    if (exclude.has(name)) continue;
    const def = parent.get(name);
    if (!def) continue;
    // Re-register copies the public ToolDefinition fields. The child
    // re-runs auto-flatten analysis on its own, which produces an
    // identical flatSchema for the same input — no surprise.
    child.register(def);
  }
  if (parent.planMode) child.setPlanMode(true);
  return child;
}

/** alsoExclude wins over allow so NEVER_INHERITED still drops `spawn_subagent` even if a
 *  skill allow-list names it. */
export function forkRegistryWithAllowList(
  parent: ToolRegistry,
  allow: ReadonlySet<string>,
  alsoExclude: ReadonlySet<string>,
): ToolRegistry {
  const child = new ToolRegistry({ rateLimit: parent.rateLimitPolicy });
  for (const spec of parent.allSpecs()) {
    const name = spec.function.name;
    if (alsoExclude.has(name)) continue;
    if (!allowListCovers(allow, name)) continue;
    const def = parent.get(name);
    if (!def) continue;
    child.register(def);
  }
  if (parent.planMode) child.setPlanMode(true);
  return child;
}
