import { parseRateLimitedToolResult } from "../tools/rate-limit.js";
import { USER_CANCEL_NOTE } from "../tools/shell.js";
import type { ChatMessage, ToolCall, UserContentPart } from "../types.js";
import type { LoopEvent } from "./types.js";

export interface RunOneToolCallResult {
  preWarnings: LoopEvent[];
  postWarnings: LoopEvent[];
  result: string | UserContentPart[];
}

type SettledCall =
  | { index: number; status: "fulfilled"; value: RunOneToolCallResult }
  | { index: number; status: "rejected"; reason: unknown };

async function settleCall(
  ctx: DispatchContext,
  call: ToolCall,
  index: number,
  waveSize: number,
): Promise<SettledCall> {
  try {
    return { index, status: "fulfilled", value: await ctx.runOne(call, ctx.signal, waveSize) };
  } catch (reason) {
    return { index, status: "rejected", reason };
  }
}

export interface DispatchContext {
  turn: number;
  signal: AbortSignal;
  /** Model id of the current turn — gpt-* models default to serial dispatch
   *  so their tool calls never run ahead of each other's results. */
  model: string;
  isParallelSafe: (name: string) => boolean;
  isUserIntervention?: (name: string) => boolean;
  hasPendingGate?: () => boolean;
  inflightIdFor: (call: ToolCall) => string;
  inflightAdd: (id: string) => void;
  runOne: (call: ToolCall, signal: AbortSignal, waveSize: number) => Promise<RunOneToolCallResult>;
  appendAndPersist: (msg: ChatMessage) => void;
  /** Loop-owned set of dispatched call ids whose results have NOT been
   *  appended yet. If the turn generator is force-closed mid-dispatch, the
   *  ids stay behind so the loop can stub them as cancellations. */
  abandonedCalls: Set<string>;
  /** Mutable across iter cycles — single rate-limit warning per step(). */
  rateLimitState: { shown: boolean };
  /** Reports each settled call's outcome so the loop can steer away from a tool
   *  that keeps failing, and so a repeat that returned new output is excused as
   *  progress. Fired once per call, after its result is known. */
  noteToolResult?: (name: string, failed: boolean, args?: string, result?: string) => void;
}

/** A settled tool call counts as failed when it REJECTED, or when it returned a
 *  JSON object carrying an `error` string — the two shapes tools use to report a
 *  failure without throwing. */
function resultLooksFailed(result: string | UserContentPart[]): boolean {
  if (Array.isArray(result)) return false;
  const trimmed = result.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    return typeof parsed.error === "string";
  } catch {
    return false;
  }
}

/** Size of one wave of simultaneous tool work. The wave boundary is a full barrier, and
 *  for a spawn burst that barrier costs a whole child run, so the default is sized for
 *  fan-out rather than for reads alone. */
function readParallelMax(): number {
  const raw = Number.parseInt(process.env.REASONIX_PARALLEL_MAX ?? "", 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 16) : 8;
}

/** Collapse a content-parts tool result to a display string for the string-typed
 *  LoopEvent.content (UI renderer). Image parts are noted, not dumped. */
export function contentPartsToString(parts: UserContentPart[]): string {
  const text = parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  const imageCount = parts.filter((p) => p.type === "image_url").length;
  const imageNote = imageCount > 0 ? `\n[${imageCount} image(s) attached]` : "";
  return `${text}${imageNote}`.trim();
}

/** Env override wins; gpt-* default to SERIAL so their parallel bursts
 *  run one-at-a-time (each settles before the next starts). DeepSeek
 *  keeps parallel chunks; `REASONIX_TOOL_DISPATCH=parallel` restores. */
function readDispatchSerial(model: string): boolean {
  const raw = (process.env.REASONIX_TOOL_DISPATCH ?? "").toLowerCase();
  if (raw === "serial") return true;
  if (raw === "parallel" || raw === "auto") return false;
  return model.startsWith("gpt-");
}

export async function* dispatchToolCallsChunked(
  repairedCalls: ToolCall[],
  ctx: DispatchContext,
): AsyncGenerator<LoopEvent, void, void> {
  const dispatchSerial = readDispatchSerial(ctx.model);
  const parallelMax = readParallelMax();

  let callIdx = 0;
  while (callIdx < repairedCalls.length) {
    const chunk: ToolCall[] = [];
    if (!dispatchSerial) {
      while (
        callIdx < repairedCalls.length &&
        chunk.length < parallelMax &&
        ctx.isParallelSafe(repairedCalls[callIdx]?.function?.name ?? "") &&
        !ctx.isUserIntervention?.(repairedCalls[callIdx]?.function?.name ?? "")
      ) {
        chunk.push(repairedCalls[callIdx++]!);
      }
    }
    if (chunk.length === 0) {
      chunk.push(repairedCalls[callIdx++]!);
    }

    for (const call of chunk) {
      const callId = ctx.inflightIdFor(call);
      ctx.inflightAdd(callId);
      // Track the dispatched call id so a force-closed turn can later stub
      // it as a cancellation if the result never gets appended.
      ctx.abandonedCalls.add(call.id ?? "");
      yield {
        turn: ctx.turn,
        role: "tool_start",
        content: "",
        toolName: call.function?.name ?? "",
        toolArgs: call.function?.arguments ?? "{}",
        callId,
      };
    }

    // Start every call in the wave together. The wave boundary still gates the
    // next chunk and the next model round, but each result streams out the
    // moment its own call settles so parallel cards update independently.
    const pending = new Map<number, Promise<SettledCall>>();
    chunk.forEach((call, index) => {
      pending.set(index, settleCall(ctx, call, index, chunk.length));
    });

    while (pending.size > 0) {
      const settled = await Promise.race(pending.values());
      pending.delete(settled.index);
      const call = chunk[settled.index]!;
      const name = call.function?.name ?? "";
      const args = call.function?.arguments ?? "{}";

      let result: string | UserContentPart[];
      let preWarnings: LoopEvent[] = [];
      let postWarnings: LoopEvent[] = [];
      if (settled.status === "fulfilled") {
        preWarnings = settled.value.preWarnings;
        postWarnings = settled.value.postWarnings;
        result = settled.value.result;
      } else {
        // A rejection that lands because the TURN was cancelled (Send now /
        // queue force / Esc) is a user cancellation, not a tool failure —
        // record it as such, or the model blames the tool for an
        // interruption it never caused.
        const err =
          settled.reason instanceof Error ? settled.reason : new Error(String(settled.reason));
        result = ctx.signal.aborted
          ? JSON.stringify({
              cancelledByUser: true,
              error: `Tool call cancelled because the conversation stopped. ${USER_CANCEL_NOTE}`,
            })
          : JSON.stringify({ error: `${err.name}: ${err.message}` });
      }

      for (const w of preWarnings) yield w;
      for (const w of postWarnings) yield w;

      // A rejection that isn't a user cancel, or an error-shaped JSON result,
      // is a genuine failure — feed it to the failure guard.
      const failed =
        settled.status === "rejected" ? !ctx.signal.aborted : resultLooksFailed(result);
      ctx.noteToolResult?.(name, failed, args, typeof result === "string" ? result : undefined);

      const rateLimited = typeof result === "string" ? parseRateLimitedToolResult(result) : null;
      if (rateLimited && !ctx.rateLimitState.shown) {
        ctx.rateLimitState.shown = true;
        yield {
          turn: ctx.turn,
          role: "warning",
          content: rateLimited.message,
        };
      }

      ctx.appendAndPersist({
        role: "tool",
        tool_call_id: call.id ?? "",
        name,
        content: Array.isArray(result) ? contentPartsToString(result) : result,
      });
      // The result is in the log — the call is no longer abandoned.
      ctx.abandonedCalls.delete(call.id ?? "");

      // Image-bearing tool results (see_image) must reach the model on a USER
      // message — Ollama vision models silently ignore images on tool-role
      // messages (ollama/ollama#16038), so a follow-up user message carrying
      // the image_url parts is the only delivery channel that renders.
      if (Array.isArray(result)) {
        ctx.appendAndPersist({
          role: "user",
          content: result,
          // Machine-written: the Events tab must not list it as a prompt.
          injected: true,
        });
      }

      yield {
        turn: ctx.turn,
        role: "tool",
        content: Array.isArray(result) ? contentPartsToString(result) : result,
        toolName: name,
        toolArgs: args,
        callId: ctx.inflightIdFor(call),
      };
    }

    // If an interactive user-intervention tool ran or a PauseGate request was opened,
    // prevent subsequent tool calls from running ahead of the user's resolution.
    // Stub remaining calls as cancelled so the API log maintains tool_call_id parity.
    const hadIntervention =
      chunk.some((c) => ctx.isUserIntervention?.(c.function?.name ?? "")) ||
      ctx.hasPendingGate?.() === true;
    if (hadIntervention && callIdx < repairedCalls.length) {
      while (callIdx < repairedCalls.length) {
        const skipped = repairedCalls[callIdx++]!;
        const name = skipped.function?.name ?? "";
        const cancelResult = JSON.stringify({
          cancelledByUser: true,
          error: "Tool call cancelled: user intervention was required before this action.",
        });
        ctx.appendAndPersist({
          role: "tool",
          tool_call_id: skipped.id ?? "",
          name,
          content: cancelResult,
        });
        yield {
          turn: ctx.turn,
          role: "tool",
          content: cancelResult,
          toolName: name,
          toolArgs: skipped.function?.arguments ?? "{}",
          callId: ctx.inflightIdFor(skipped),
        };
      }
    }
  }
}
