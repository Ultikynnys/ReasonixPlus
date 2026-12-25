import { tryParseJson } from "./core/parse-json.js";
import type { PauseAskContext } from "./core/pause-gate.js";
import { truncateForModel, truncateForModelByTokens } from "./mcp/registry.js";
import { analyzeSchema, flattenSchema, nestArguments } from "./repair/flatten.js";
import {
  type NormalizedToolRateLimitConfig,
  type ToolRateLimitOption,
  ToolRateLimiter,
} from "./tools/rate-limit.js";
import type { ReadTracker } from "./tools/read-tracker.js";
import { USER_CANCEL_NOTE } from "./tools/shell.js";
import { saveTruncatedResult, shouldSkipSave } from "./tools/truncated-result-saver.js";
import type { JSONSchema, ToolSpec, UserContentPart } from "./types.js";

export interface ToolCallContext extends PauseAskContext {
  sessionName?: string;
  /** Turn abort signal — Esc/Stop fires this, ending the entire turn. */
  signal?: AbortSignal;
  /** Parent loop turn and stable call id, used by nested activity UIs for exact association. */
  turn?: number;
  callId?: string;
  /** Size of the dispatch wave this call ran in: >1 means siblings overlapped it, 1 means
   *  nothing did. Lets a tool report its own parallelism instead of guessing it. */
  waveSize?: number;
  /** Per-tool-call cancel signal — Ctrl+K or the desktop Stop button fires this to kill just the current running tool without aborting the turn. */
  cancelSignal?: AbortSignal;
  /** Per-session tracker of files the model has read. Filesystem tools mark on read/write, edit_file/multi_edit consult before mutating. */
  readTracker?: ReadTracker;
  /** Set by the first filesystem write in a call so a multi-path tool (multi_edit,
   *  move_file) opens only one Follow Rules confirmation prompt. Mutable per-call state. */
  writeGateDone?: boolean;
  /** Data-URL image attachments of the current user turn (vision tools). */
  images?: readonly string[];
  /** Model handling this call. */
  model?: string;
  /** Whether the model accepts images. */
  acceptsImages?: boolean;
  /** Project root the turn is running in — for resolving relative paths. */
  rootDir?: string;
  /** Per-result token budget the loop will enforce after dispatch. Tools can size
   *  their own output to this budget instead of returning a fat result that is
   *  silently clipped by ToolRegistry. */
  maxResultTokens?: number;
}

export interface ToolDefinition<A = any, R = any> {
  name: string;
  /** Required: every tool's purpose must ship in the spec array, which is the model's only usage manual. */
  description: string;
  parameters?: JSONSchema;
  /** Who owns this name. Same-name replacement is allowed only within one origin, so a bridged MCP tool cannot
   *  silently shadow a built-in. Defaults to "builtin". */
  origin?: string;
  /** Safe in plan mode — registry refuses non-readonly calls when `planMode` is on. */
  readOnly?: boolean;
  /** Per-args check; takes precedence over `readOnly`. e.g. `run_command` + allowlisted argv. */
  readOnlyCheck?: (args: A) => boolean;
  /** Safe to dispatch concurrently with other parallel-safe calls in the same turn. Default false — opt-in only. */
  parallelSafe?: boolean;
  /** Requires user intervention / approval gate. Never batched in parallel; halts subsequent tool execution in the turn until resolved. */
  userIntervention?: boolean;
  /** Excluded from repeat-loop storm accounting; use only for cheap, state-inspection tools. */
  stormExempt?: boolean;
  /** When true, skip saving full result to disk on truncation. Use for tools that might leak secrets (get_env) or return trivial data. */
  skipTruncationSave?: boolean;
  /** Default true. Set false for a dispatchable alias that ships only when a provider explicitly requires it. */
  advertise?: boolean;
  /** Requires a vision-capable model: hidden when `specs({ acceptsImages: false })`
   *  and refused at dispatch when the loop's model rejects images. */
  requiresVision?: boolean;
  fn: (args: A, ctx?: ToolCallContext) => R | Promise<R>;
}

interface InternalTool extends ToolDefinition {
  /** Set when schema is deep (>2 levels) or wide (>10 leaves) — DeepSeek V3/R1 drop args otherwise. */
  flatSchema?: JSONSchema;
}

export interface ToolRegistryOptions {
  /** Auto-flatten + re-nest at dispatch; default true. */
  autoFlatten?: boolean;
  rateLimit?: ToolRateLimitOption;
}

export interface ToolSpecFilter {
  /** Whether the target model accepts images. False omits tools marked `requiresVision`. */
  acceptsImages?: boolean;
}

export type ToolCallAuditEvent = {
  name: string;
  args: Record<string, unknown>;
};

export type ToolCallAuditListener = (event: ToolCallAuditEvent) => void;

/** String return short-circuits dispatch; null/undefined falls through to the tool fn. */
export type ToolInterceptor = (
  name: string,
  args: Record<string, unknown>,
) => string | null | undefined | Promise<string | null | undefined>;

/** Final-stage post-processor — runs on every dispatch return (success and error paths) so callers can append context like a remaining-budget hint. Whatever it returns becomes the dispatch result. */
export type ToolResultAugmenter = (
  name: string,
  args: Record<string, unknown>,
  result: string,
) => string;

export class ToolRegistry {
  private readonly _tools = new Map<string, InternalTool>();
  private readonly _autoFlatten: boolean;
  private _planMode = false;
  private _interceptor: ToolInterceptor | null = null;
  private readonly _interceptors: Array<{ id: string; fn: ToolInterceptor }> = [];
  private _auditListener: ToolCallAuditListener | null = null;
  private _resultAugmenter: ToolResultAugmenter | null = null;
  private readonly _rateLimiter: ToolRateLimiter;
  /** Per-tool fingerprint of the last call that failed schema validation. Cleared by any successful validation for that tool. */
  private readonly _lastMalformed = new Map<string, string>();
  /** Per-tool fingerprint of the last host-side gate rejection. */
  private readonly _lastGateRejection = new Map<string, string>();
  /** Collision diagnostics already reported — a reconnect loop must not re-spam stderr. */
  private readonly _collisionNotices = new Set<string>();
  /** Tools skipped for flattening because of a dotted param name — report once each. */
  private readonly _dottedSchemaNotices = new Set<string>();

  constructor(opts: ToolRegistryOptions = {}) {
    this._autoFlatten = opts.autoFlatten !== false;
    this._rateLimiter = new ToolRateLimiter(opts.rateLimit);
  }

  /** Enable / disable plan-mode enforcement at dispatch. */
  setPlanMode(on: boolean): void {
    this._planMode = Boolean(on);
  }

  /** True when the registry is currently refusing non-readonly calls. */
  get planMode(): boolean {
    return this._planMode;
  }

  /** At most one interceptor active; calling twice replaces. */
  setToolInterceptor(fn: ToolInterceptor | null): void {
    this._interceptor = fn;
  }

  /** Ordered host-side interceptors. They run before the legacy single interceptor. */
  addToolInterceptor(id: string, fn: ToolInterceptor): () => void {
    const normalized = id.trim();
    if (!normalized) throw new Error("tool interceptor requires a non-empty id");
    const existing = this._interceptors.findIndex((entry) => entry.id === normalized);
    if (existing >= 0) this._interceptors.splice(existing, 1);
    this._interceptors.push({ id: normalized, fn });
    return () => {
      const idx = this._interceptors.findIndex((entry) => entry.id === normalized);
      if (idx >= 0) this._interceptors.splice(idx, 1);
    };
  }

  setAuditListener(fn: ToolCallAuditListener | null): void {
    this._auditListener = fn;
  }

  /** Final-stage post-processor; replaces previous augmenter when called twice. Pass null to clear. */
  setResultAugmenter(fn: ToolResultAugmenter | null): void {
    this._resultAugmenter = fn;
  }

  /** True when an augmenter is already wired — lets late-installing callers skip clobbering an earlier one. */
  get hasResultAugmenter(): boolean {
    return this._resultAugmenter !== null;
  }

  get rateLimitPolicy(): false | NormalizedToolRateLimitConfig {
    return this._rateLimiter.policy;
  }

  /** Chainable registration, kept as the public contract because src/index.ts exports the registry.
   *  Use `tryRegister` when the caller must learn whether a foreign origin already owns the name. */
  register<A, R>(def: ToolDefinition<A, R>, opts: { origin?: string } = {}): this {
    this.tryRegister(def, opts);
    return this;
  }

  /** Registers the tool and reports the outcome. Same-name replacement is allowed only within one origin:
   *  subagent re-sync, MCP reconnect and rooted-set rebuild all re-register by design. */
  tryRegister<A, R>(def: ToolDefinition<A, R>, opts: { origin?: string } = {}): boolean {
    if (!def.name) throw new Error("tool requires a name");
    const origin = opts.origin ?? def.origin ?? "builtin";
    const existing = this._tools.get(def.name);
    if (existing) {
      const existingOrigin = existing.origin ?? "builtin";
      if (existingOrigin !== origin) {
        this._reportOnce(
          this._collisionNotices,
          `${def.name}\u0000${existingOrigin}\u0000${origin}`,
          `reasonix: refused tool "${def.name}" from ${origin} - the name is already registered by ${existingOrigin}. Rename one of them.\n`,
        );
        return false;
      }
    }
    const internal: InternalTool = { ...(def as ToolDefinition), origin };
    if (this._autoFlatten && def.parameters) {
      // A top-level key containing "." is indistinguishable from a flattened path, so flattening a schema that
      // already has one would make nestArguments split a legitimate key on dispatch.
      if (hasDottedKey(Object.keys(def.parameters.properties ?? {}))) {
        this._reportOnce(
          this._dottedSchemaNotices,
          def.name,
          `reasonix: not flattening tool "${def.name}" - a parameter name contains "." so dot-path flattening would be ambiguous.\n`,
        );
      } else {
        const decision = analyzeSchema(def.parameters);
        if (decision.shouldFlatten) {
          internal.flatSchema = flattenSchema(def.parameters);
        }
      }
    }
    this._tools.set(def.name, internal);
    return true;
  }

  /** Diagnostics fire once per key: a reconnect loop or a repeated register must not spam stderr. */
  private _reportOnce(notices: Set<string>, key: string, message: string): void {
    if (notices.has(key)) return;
    notices.add(key);
    process.stderr.write(message);
  }

  /** Drop a registered tool. Returns true if the name was present. Used by MCP hot-unbridge. */
  unregister(name: string): boolean {
    return this._tools.delete(name);
  }

  has(name: string): boolean {
    return this._tools.has(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this._tools.get(name);
  }

  get size(): number {
    return this._tools.size;
  }

  /** True if a registered tool's schema was flattened for the model. */
  wasFlattened(name: string): boolean {
    return Boolean(this._tools.get(name)?.flatSchema);
  }

  /** Unknown / unannotated tools default to false — third-party MCP tools must opt in. */
  isParallelSafe(name: string): boolean {
    return this._tools.get(name)?.parallelSafe === true;
  }

  /** True if the tool requires interactive user intervention (choices, plans, revisions). */
  isUserIntervention(name: string): boolean {
    return this._tools.get(name)?.userIntervention === true;
  }

  /** The exact spec `specs()` emits for one tool, or undefined when the name is unregistered. */
  specOf(name: string): ToolSpec | undefined {
    const t = this._tools.get(name);
    if (!t) return undefined;
    return {
      type: "function",
      function: {
        name: t.name,
        // `description` is required on ToolDefinition, but the wire shape must tolerate an untyped caller.
        description: t.description ?? "",
        parameters: t.flatSchema ?? t.parameters ?? { type: "object", properties: {} },
      },
    };
  }

  private collectSpecs(includeHidden: boolean, filter: ToolSpecFilter = {}): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const [name, tool] of this._tools) {
      if (!includeHidden && tool.advertise === false) continue;
      if (!includeHidden && filter.acceptsImages === false && tool.requiresVision === true)
        continue;
      const spec = this.specOf(name);
      if (spec) out.push(spec);
    }
    return out;
  }

  /** Specs for the model's tool list. Hidden aliases and vision-only tools the
   *  model cannot use are omitted; the default filter assumes image capability. */
  specs(filter: ToolSpecFilter = {}): ToolSpec[] {
    return this.collectSpecs(false, filter);
  }

  /** Specs for every registered tool, including aliases hidden from normal advertisement. */
  allSpecs(): ToolSpec[] {
    return this.collectSpecs(true);
  }

  /** Advertised tools that require a vision-capable model. */
  visionSpecs(): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const [name, tool] of this._tools) {
      if (tool.requiresVision !== true || tool.advertise === false) continue;
      const spec = this.specOf(name);
      if (spec) out.push(spec);
    }
    return out;
  }

  async dispatch(
    name: string,
    argumentsRaw: string | Record<string, unknown>,
    opts: {
      sessionName?: string;
      signal?: AbortSignal;
      turn?: number;
      callId?: string;
      /** Wave size of the chunk this call was dispatched in (see ToolCallContext). */
      waveSize?: number;
      cancelSignal?: AbortSignal;
      maxResultChars?: number;
      maxResultTokens?: number;
      /** Picker surface for this call: which gate to register on, and the hold that
       *  keeps the request off the surface until earlier work has settled. */
      confirmationGate?: PauseAskContext["confirmationGate"];
      awaitQuietBeforeAsk?: PauseAskContext["awaitQuietBeforeAsk"];
      /** Session-scoped read tracker; filesystem tools mark on read/write, edit_file/multi_edit gate on it. */
      readTracker?: ReadTracker;
      /** Project root directory for saving truncated results. Defaults to process.cwd(). */
      rootDir?: string;
      /** Data-URL image attachments of the current user turn — forwarded into the tool ctx for vision tools. */
      images?: readonly string[];
      /** Model handling this call; names the model in vision-refusal results. */
      model?: string;
      /** Whether the model accepts images. False refuses tools marked `requiresVision`. */
      acceptsImages?: boolean;
    } = {},
  ): Promise<string | UserContentPart[]> {
    const tool = this._tools.get(name);
    if (!tool) {
      // A bare "unknown tool" is a dead end for the model: name the nearest real tools and the size of the space.
      const didYouMean = nearestToolNames(name, this._tools.keys());
      const hint = didYouMean.length > 0 ? ` Did you mean ${didYouMean.join(", ")}?` : "";
      return JSON.stringify({
        error: `unknown tool: ${name}.${hint} Use an exact name from the tool spec (${this._tools.size} tools are available).`,
        didYouMean,
        toolCount: this._tools.size,
      });
    }
    const rawFingerprint = rawFingerprintArgs(argumentsRaw);
    let args: Record<string, unknown>;
    if (typeof argumentsRaw === "string") {
      if (!argumentsRaw.trim()) {
        args = {};
      } else {
        const parsed = tryParseJson(argumentsRaw);
        if (!parsed.ok) {
          return this._noteMalformed(
            name,
            rawFingerprint,
            `invalid tool arguments JSON: ${(parsed.error as Error).message}`,
          );
        }
        args = (parsed.value ?? {}) as Record<string, unknown>;
      }
    } else {
      args = (argumentsRaw ?? {}) as Record<string, unknown>;
    }

    // Re-nest dot-notation args back to the original shape, but only when
    // (a) we flattened this tool's schema, AND
    // (b) the incoming args actually use dot keys.
    // The second condition handles the case where a model ignores the flat
    // spec and emits nested args anyway — we shouldn't double-process them.
    if (tool.flatSchema && args && typeof args === "object" && hasDottedKey(Object.keys(args))) {
      args = nestArguments(args);
    }
    const fingerprint = fingerprintArgs(args);

    const missing = tool.parameters ? missingRequiredParam(tool.parameters, args) : null;
    if (missing) {
      return this._noteMalformed(
        name,
        fingerprint,
        `missing required parameter "${missing}". Retry with all required parameters filled.`,
      );
    }
    // Validation passed — this tool's malformed-args streak is broken.
    this._lastMalformed.delete(name);

    // A text-only model cannot consume the pixels a vision-only tool returns.
    if (tool.requiresVision && opts.acceptsImages === false) {
      const subject = opts.model ? `model ${opts.model}` : "this model";
      return JSON.stringify({
        error: `${name}: unavailable for ${subject}, which cannot receive images. No image pixels were delivered; tell the user the current model is not vision-capable.`,
        rejectedReason: "vision",
      });
    }

    // Read-only enforcement — runs AFTER arg parsing so a tool with a
    // runtime `readOnlyCheck` can inspect the actual args (e.g.
    // `run_command` is read-only iff the command matches its allowlist).
    if (this._planMode && !isReadOnlyTool(tool, args)) {
      return JSON.stringify({
        error: `${name}: blocked in Read only mode. No plan approval is pending and none is needed: this mode never writes and never runs a command outside the allowlist. Read tools, allowlisted shell commands and submit_plan still work. If the action is needed, the user switches the edit gate to Follow Rules (asks first) or Never Ask.`,
        rejectedReason: "read-only",
      });
    }

    // Interceptors run after plan-mode (so a plan-mode refusal still
    // wins) but before the real tool fn. A string return is treated as
    // the full tool result; null / undefined means "not my concern,
    // fall through." Uncaught throws are surfaced through the same
    // structured error path as the legacy single interceptor.
    const chain = this._interceptor
      ? [...this._interceptors.map((entry) => entry.fn), this._interceptor]
      : this._interceptors.map((entry) => entry.fn);
    for (const interceptor of chain) {
      try {
        const short = await interceptor(name, args);
        if (typeof short === "string") {
          const guarded = this._noteGateRejection(name, fingerprint, short);
          return this._augmentResult(name, args, guarded);
        }
      } catch (err) {
        return JSON.stringify({
          error: `${name}: interceptor failed: ${(err as Error).message}`,
        });
      }
    }

    // Pre-dispatch abort gate: if ESC fired while this tool was queued,
    // refuse to start it. Tools that already check `ctx.signal` mid-run
    // still own their own interrupt path; this just stops a queue of
    // pending calls from running to completion after the user gave up.
    if (opts.signal?.aborted) {
      return JSON.stringify({
        cancelledByUser: true,
        error: `${name}: aborted before dispatch (user interrupt). ${USER_CANCEL_NOTE}`,
        rejectedReason: "aborted",
      });
    }

    // Only real dispatch attempts consume quota; earlier refusals are guidance, not work.
    const rateLimit = this._rateLimiter.consume(name);
    if (!rateLimit.allowed) {
      return JSON.stringify(rateLimit.result);
    }

    let finalResult: string | UserContentPart[];
    try {
      try {
        this._auditListener?.({ name, args });
      } catch {
        /* audit path must never break tool execution */
      }
      const result = await tool.fn(args, {
        signal: opts.signal,
        turn: opts.turn,
        callId: opts.callId,
        waveSize: opts.waveSize,
        // Per-tool-call cancel (Ctrl+K / desktop Stop) must reach the tool's
        // ctx or the handler never learns the user force-stopped it — it would
        // keep running and no cancelledByUser result would ever be appended.
        cancelSignal: opts.cancelSignal,
        sessionName: opts.sessionName,
        confirmationGate: opts.confirmationGate,
        awaitQuietBeforeAsk: opts.awaitQuietBeforeAsk,
        readTracker: opts.readTracker,
        images: opts.images,
        rootDir: opts.rootDir,
        maxResultTokens: opts.maxResultTokens,
        model: opts.model,
        acceptsImages: opts.acceptsImages,
      });
      // A content-parts array (e.g. see_image returning an image_url part so a
      // vision model receives the actual pixels) flows through unchanged — it
      // must NOT be JSON-stringified (the client maps image_url parts to native
      // images) and string-only truncation would corrupt the base64 image.
      if (Array.isArray(result)) {
        finalResult = result;
      } else {
        const str = typeof result === "string" ? result : JSON.stringify(result);
        // Pre-clip at dispatch so a single fat result can't balloon the
        // log (and disk session file) on its way in. Healing at load time
        // still catches pre-existing oversize entries; this closes the
        // door on new ones.
        //
        // Two caps available: `maxResultTokens` (preferred — bounds the
        // real context footprint, so CJK doesn't slip past at 2× density)
        // and `maxResultChars` (legacy). If both are set, apply both and
        // the tighter one wins; char-only callers keep their old behavior.
        let clipped = str;
        if (opts.maxResultTokens !== undefined) {
          clipped = truncateForModelByTokens(clipped, opts.maxResultTokens);
        }
        if (opts.maxResultChars !== undefined) {
          clipped = truncateForModel(clipped, opts.maxResultChars);
        }
        // If truncated and the tool allows saving, persist the full result
        // and re-truncate with the save-path note embedded in the marker.
        if (clipped !== str && !shouldSkipSave(name, tool?.skipTruncationSave)) {
          const relPath = saveTruncatedResult(str, name, opts.rootDir ?? process.cwd());
          const note = `Full result saved at: ${relPath}`;
          let annotated = str;
          if (opts.maxResultTokens !== undefined) {
            annotated = truncateForModelByTokens(annotated, opts.maxResultTokens, note);
          }
          if (opts.maxResultChars !== undefined) {
            annotated = truncateForModel(annotated, opts.maxResultChars, note);
          }
          finalResult = annotated;
        } else {
          finalResult = clipped;
        }
      }
    } catch (err) {
      const e = err as Error & { toToolResult?: () => unknown };
      // A throw caused by a user cancellation (turn aborted via Send now /
      // queue force / Esc, or this call's Stop button) is NOT a tool
      // failure — the raw AbortError would make the model blame the tool
      // for an interruption it never caused.
      if (opts.signal?.aborted || opts.cancelSignal?.aborted) {
        finalResult = JSON.stringify({
          cancelledByUser: true,
          error: `Tool call cancelled because the conversation stopped. ${USER_CANCEL_NOTE}`,
        });
      } else if (typeof e.toToolResult === "function") {
        // Errors may opt into a richer tool-result shape by implementing
        // `toToolResult()`. Used by `PlanProposedError` to smuggle the
        // submitted plan text out to the UI without stuffing it into the
        // error message (which the dispatcher truncates at no fixed limit,
        // but keeping payloads structured is cleaner for UI parsing).
        try {
          finalResult = JSON.stringify(e.toToolResult());
        } catch {
          finalResult = JSON.stringify({ error: `${e.name}: ${e.message}` });
        }
      } else {
        finalResult = JSON.stringify({ error: `${e.name}: ${e.message}` });
      }
    }

    if (Array.isArray(finalResult)) {
      // Content-part results (image_url etc.) bypass the string-only
      // gate-rejection dedup and result augmenter (which append text hints).
      return finalResult;
    }
    finalResult = this._noteGateRejection(name, fingerprint, finalResult);
    return this._augmentResult(name, args, finalResult);
  }

  private _augmentResult(name: string, args: Record<string, unknown>, result: string): string {
    if (this._resultAugmenter) {
      try {
        return this._resultAugmenter(name, args, result);
      } catch {
        /* augmenter must never break the tool result */
      }
    }
    return result;
  }

  /** Records the failed call's fingerprint; on the 2nd consecutive identical malformed call to the same tool, returns a sharper error that tells the model to stop retrying. */
  private _noteMalformed(name: string, fingerprint: string, detail: string): string {
    const prev = this._lastMalformed.get(name);
    this._lastMalformed.set(name, fingerprint);
    if (prev === fingerprint) {
      return JSON.stringify({
        error: `${name}: same call just failed validation (${detail}): DO NOT retry with identical args. Either fix the call (read the schema in the tool spec) or pick a different tool.`,
        consecutiveMalformed: true,
      });
    }
    return JSON.stringify({ error: `${name}: ${detail}` });
  }

  private _noteGateRejection(name: string, fingerprint: string, result: string): string {
    const reason = rejectedReason(name, result);
    if (!reason) {
      this._lastGateRejection.delete(name);
      return result;
    }
    const key = `${reason}:${fingerprint}`;
    const prev = this._lastGateRejection.get(name);
    this._lastGateRejection.set(name, key);
    if (prev === key) {
      return JSON.stringify({
        error: `${name}: same call was just rejected by ${reason}: do not retry identical args. ${rejectionRecoveryHint(reason)}`,
        rejectedReason: reason,
        consecutiveInterceptorRejection: true,
      });
    }
    return result;
  }
}

function rejectedReason(name: string, result: string): string | null {
  const textReason = plainTextRejectedReason(name, result);
  if (textReason) return textReason;
  try {
    const parsed = JSON.parse(result) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const reason = (parsed as { rejectedReason?: unknown }).rejectedReason;
    if (typeof reason === "string" && reason) return reason;
    const error = (parsed as { error?: unknown }).error;
    if (typeof error === "string") return plainTextRejectedReason(name, error);
    return null;
  } catch {
    return null;
  }
}

function plainTextRejectedReason(name: string, result: string): string | null {
  if (
    (name === "edit_file" ||
      name === "write_file" ||
      name === "multi_edit" ||
      name === "delete_range" ||
      name === "delete_symbol") &&
    /rejected this edit/i.test(result)
  ) {
    return "edit-gate";
  }
  if (
    (name === "edit_file" ||
      name === "write_file" ||
      name === "multi_edit" ||
      name === "delete_range" ||
      name === "delete_symbol") &&
    /queued \d+ edits? for review/i.test(result)
  ) {
    return "edit-gate";
  }
  if (
    (name === "edit_file" ||
      name === "multi_edit" ||
      name === "delete_range" ||
      name === "delete_symbol") &&
    /read_file first/i.test(result)
  ) {
    return "read-before-edit";
  }
  if ((name === "run_command" || name === "run_background") && /\buser denied:/i.test(result)) {
    return "shell-gate";
  }
  return null;
}

function rejectionRecoveryHint(reason: string): string {
  switch (reason) {
    case "edit-gate":
      return "Do not re-emit the same edit. Try a genuinely different edit or ask the user how to proceed.";
    case "read-before-edit":
      return "Call read_file on the target path first, then re-issue the edit.";
    case "shell-gate":
      return "Do not retry the same command. Use an allowlisted/read-only command, wait for approval, or ask the user how to proceed.";
    case "engineering-lifecycle":
      return "Switch to read-only exploration, submit or revise the plan, or choose a different tool call.";
    case "engineering-lifecycle-evidence":
      return "Submit completion evidence or revise/checkpoint the plan before marking the step complete.";
    default:
      return "Choose a different tool call or ask the user how to proceed.";
  }
}

/** True when a tool def is read-only for these args: the static `readOnly` flag, or a dynamic `readOnlyCheck` that returns true. A throwing check downgrades to "may mutate" so a bug can't silently bypass plan-mode / storm gating. Single source for tools.ts and loop.ts. */
export function isReadOnlyTool(
  def: { name: string; readOnly?: boolean; readOnlyCheck?: (args: never) => unknown },
  args: Record<string, unknown>,
): boolean {
  if (def.readOnlyCheck) {
    try {
      return Boolean(def.readOnlyCheck(args as never));
    } catch (err) {
      // A buggy readOnlyCheck silently downgrades to "may mutate" — log it so
      // the bug doesn't hide behind plan-mode refusals or storm-breaker noise.
      process.stderr.write(`readOnlyCheck for ${def.name} threw: ${(err as Error).message}\n`);
      return false;
    }
  }
  return def.readOnly === true;
}

/** A dot in a key is ambiguous two ways: a flattened arg path, or a param name flattening would corrupt. */
function hasDottedKey(keys: readonly string[]): boolean {
  return keys.some((k) => k.includes("."));
}

/** Bounded edit distance: bails out at max+1 once no cell in a row can still fit the bound. */
function editDistanceWithin(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  let cur: number[] = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const keep = (prev[j - 1] as number) + cost;
      const value = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, keep);
      cur[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[b.length] as number;
}

/** Closest registered names to a hallucinated one. Deterministic: distance first, then codepoint order. */
function nearestToolNames(name: string, candidates: Iterable<string>, limit = 3): string[] {
  const target = name.toLowerCase();
  const max = Math.max(2, Math.floor(target.length / 3));
  const scored: Array<{ name: string; distance: number }> = [];
  for (const candidate of candidates) {
    if (candidate === name) continue;
    const distance = editDistanceWithin(target, candidate.toLowerCase(), max);
    if (distance <= max) scored.push({ name: candidate, distance });
  }
  scored.sort(
    (x, y) => x.distance - y.distance || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0),
  );
  return scored.slice(0, limit).map((s) => s.name);
}

/** Raw key for invalid JSON, where there is no parsed argument object to normalize. */
function rawFingerprintArgs(argumentsRaw: string | Record<string, unknown>): string {
  if (typeof argumentsRaw === "string") return argumentsRaw;
  return fingerprintArgs(argumentsRaw);
}

/** Stable per-call key for parsed tool args; object key order should not affect repeat detection. */
function fingerprintArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(sortJson(args));
  } catch {
    return "";
  }
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item !== undefined) out[key] = sortJson(item);
  }
  return out;
}

/** If the schema declares required params, return the first one that's missing. */
function missingRequiredParam(schema: JSONSchema, args: Record<string, unknown>): string | null {
  const required = schema.required;
  if (!required || required.length === 0) return null;
  for (const key of required) {
    if (args[key] === undefined) return key;
  }
  return null;
}
