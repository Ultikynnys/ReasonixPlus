/** CacheFirstLoop compaction integration: auto trigger, overflow recovery,
 *  manual compactNow, and the session checkpoint, seeded past real thresholds. */

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeepSeekClient } from "../src/client.js";
import { writeConfig } from "../src/config.js";
import { Eventizer } from "../src/core/eventize.js";
import { EventType } from "../src/core/events.js";
import { costPolicyForModel } from "../src/cost-policy.js";
import { CacheFirstLoop } from "../src/loop.js";
import { COMPACTION_SUMMARY_PREFIX, DROPPED_WORK_NOTICE_PREFIX } from "../src/loop/compaction.js";
import { buildCompactionRequest, buildVerificationRequest } from "../src/loop/compaction.js";
import type { CompactionPlan } from "../src/loop/compaction.js";
import { AUTO_COMPACT_TRIGGER_RATIO } from "../src/loop/compaction.js";
import type { LoopEvent } from "../src/loop/types.js";
import { ImmutablePrefix } from "../src/memory/runtime.js";
import { loadSessionMessages } from "../src/memory/session.js";
import { DEFAULT_CONTEXT_TOKENS } from "../src/telemetry/stats.js";
import { estimateConversationTokens, estimateRequestTokens } from "../src/tokenizer.js";
import type { ChatMessage, ToolCall } from "../src/types.js";
import { jsonResponse, makeFakeClient } from "./support/fake-client.js";

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/** Append tool round-trips until the log's own estimate reaches `minTokens`. */
function seedLogTo(loop: CacheFirstLoop, minTokens: number, marker: string): void {
  for (let n = 0; n < 4_000 && estimateConversationTokens(loop.log.entries) < minTokens; n++) {
    const id = `${marker}-${n}`;
    loop.log.append({
      role: "assistant",
      content: "",
      tool_calls: [call(id, "run_command", { command: `echo ${marker} ${n}` })],
    });
    loop.log.append({
      role: "tool",
      tool_call_id: id,
      content: `output line for ${marker} ${n}\n`.repeat(120),
    });
  }
}

/** Like `seedLogTo`, but each round opens with a user prompt and ends in a plain answer,
 *  so the fold's spare target budget has older work to keep beyond the recent tail. */
function seedFinalsTo(loop: CacheFirstLoop, minTokens: number, marker: string): void {
  for (let n = 0; n < 4_000 && estimateConversationTokens(loop.log.entries) < minTokens; n++) {
    const id = `${marker}-${n}`;
    loop.log.append({ role: "user", content: `phase ${marker} ${n}` });
    loop.log.append({
      role: "assistant",
      content: "",
      tool_calls: [call(id, "run_command", { command: `echo ${marker} ${n}` })],
    });
    loop.log.append({
      role: "tool",
      tool_call_id: id,
      content: `output line for ${marker} ${n}\n`.repeat(20),
    });
    loop.log.append({ role: "assistant", content: `Finished step ${marker} ${n}.\n`.repeat(20) });
  }
}

async function drain(gen: AsyncGenerator<LoopEvent>): Promise<LoopEvent[]> {
  const events: LoopEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

describe("CacheFirstLoop.compactNow (manual, LLM path)", () => {
  it("summarizes with a verification probe and replaces the log with the rolling summary first", async () => {
    const client = makeFakeClient([
      { content: "candidate summary of older work" },
      { content: "improved summary of older work" },
    ]).client;
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
    });
    seedLogTo(loop, 30_000, "a");
    loop.log.append({ role: "user", content: "first ask" });
    loop.log.append({ role: "user", content: "latest ask" });
    loop.log.append({ role: "assistant", content: "latest answer" });
    const before = loop.log.length;

    const outcome = await loop.compactNow({ trigger: "manual" });

    expect(outcome.status).toBe("done");
    expect(outcome.method).toBe("summary");
    expect(outcome.tokensAfter!).toBeLessThan(outcome.tokensBefore!);
    expect(loop.log.length).toBeLessThan(before);
    const first = String(loop.log.entries[0]!.content);
    expect(first).toContain(COMPACTION_SUMMARY_PREFIX);
    // The probe's improved summary won over the candidate.
    expect(first).toContain("improved summary of older work");
    // Real user prompts survive verbatim.
    expect(loop.log.entries.some((m) => m.role === "user" && m.content === "latest ask")).toBe(
      true,
    );
    expect(loop.log.entries.some((m) => m.role === "user" && m.content === "first ask")).toBe(true);
    const retracted = outcome.events.find((e) => e.role === "session_retracted");
    expect(retracted?.sessionRetractedKind).toBe("compact");
    expect(retracted?.afterMessages).toBe(loop.log.length);
    const warning = outcome.events.find((e) => e.role === "warning");
    expect(warning?.content).toContain("Context compacted");
    // The summary body rides along so the card shows the actual compacted context.
    expect(warning?.compactionSummary).toContain("improved summary of older work");
  });

  it("reports summarizer output to the auxiliary throughput observer", async () => {
    const seen: number[] = [];
    const client = makeFakeClient([
      { content: "candidate summary" },
      { content: "improved summary" },
    ]).client;
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      onAuxiliaryOutput: (chars) => seen.push(chars),
    });
    seedLogTo(loop, 30_000, "rate");
    loop.log.append({ role: "user", content: "latest ask" });
    loop.log.append({ role: "assistant", content: "latest answer" });

    const outcome = await loop.compactNow({ trigger: "manual" });

    expect(outcome.status).toBe("done");
    expect(seen.reduce((sum, chars) => sum + chars, 0)).toBe(
      "candidate summary".length + "improved summary".length,
    );
  });

  it("falls back to the deterministic fold when the summarizer returns nothing", async () => {
    const client = makeFakeClient([{ content: "" }, { content: "" }]).client;
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
    });
    seedLogTo(loop, 30_000, "b");
    loop.log.append({ role: "user", content: "latest ask" });
    loop.log.append({ role: "assistant", content: "latest answer" });

    const outcome = await loop.compactNow({ trigger: "manual" });

    expect(outcome.status).toBe("done");
    expect(outcome.method).toBe("fold");
    expect(
      loop.log.entries.some((m) => String(m.content).startsWith(DROPPED_WORK_NOTICE_PREFIX)),
    ).toBe(true);
    expect(loop.log.entries.some((m) => m.role === "user" && m.content === "latest ask")).toBe(
      true,
    );
  });

  it("is a no-op on a small conversation", async () => {
    const client = makeFakeClient([{ content: "x" }]).client;
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
    });
    loop.log.append({ role: "user", content: "hi" });
    loop.log.append({ role: "assistant", content: "hello" });
    const outcome = await loop.compactNow({ trigger: "manual" });
    expect(outcome.status).toBe("noop");
    expect(loop.log.length).toBe(2);
  });

  it("keeps messages appended while the summarizer runs (mid-turn race)", async () => {
    const fake = makeFakeClient([
      { content: "rolling summary" },
      { content: "rolling summary verified" },
    ]);
    const loop = new CacheFirstLoop({
      client: fake.client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
    });
    seedLogTo(loop, 30_000, "race");
    loop.log.append({ role: "user", content: "latest ask" });
    const origChat = fake.client.chat.bind(fake.client);
    let appended = false;
    vi.spyOn(fake.client, "chat").mockImplementation(async (req) => {
      // Simulates a streaming turn appending to the log mid-compaction.
      if (!appended) {
        appended = true;
        loop.log.append({ role: "user", content: "appended mid-compact" });
      }
      return origChat(req);
    });

    const outcome = await loop.compactNow({ trigger: "manual" });

    expect(outcome.status).toBe("done");
    expect(loop.log.entries.some((m) => String(m.content) === "appended mid-compact")).toBe(true);
    const retracted = outcome.events.find((e) => e.role === "session_retracted");
    expect(
      retracted?.replacementMessages?.some((m) => String(m.content) === "appended mid-compact"),
    ).toBe(true);
    expect(retracted?.afterMessages).toBe(loop.log.length);
  });

  it("serializes overlapping compactNow calls", async () => {
    const fake = makeFakeClient([
      { content: "rolling summary" },
      { content: "rolling summary verified" },
    ]);
    const loop = new CacheFirstLoop({
      client: fake.client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
    });
    seedLogTo(loop, 30_000, "mutex");
    const origChat = fake.client.chat.bind(fake.client);
    let active = 0;
    let maxActive = 0;
    vi.spyOn(fake.client, "chat").mockImplementation(async (req) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await origChat(req);
      } finally {
        active--;
      }
    });

    await Promise.all([
      loop.compactNow({ trigger: "manual" }),
      loop.compactNow({ trigger: "manual" }),
    ]);

    // Without the lock the two summarizer runs overlap on the same log.
    expect(maxActive).toBe(1);
  });
});

describe("CacheFirstLoop auto-compaction", () => {
  it("fires pre-turn when the estimate crosses the trigger ratio", async () => {
    const fake = makeFakeClient([
      { content: "rolling summary" },
      { content: "rolling summary verified" },
      { content: "final answer" },
    ]);
    const loop = new CacheFirstLoop({
      client: fake.client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      // Unknown model id: the window falls back to DEFAULT_CONTEXT_TOKENS, so
      // the seeded estimate deterministically crosses the trigger ratio.
      model: "test-model",
    });
    seedLogTo(loop, AUTO_COMPACT_TRIGGER_RATIO * DEFAULT_CONTEXT_TOKENS + 2_000, "auto");

    const requestTokens = estimateRequestTokens(
      [...loop.prefix.toMessages(), ...loop.log.entries],
      loop.prefix.tools(),
    );
    expect(loop.getContextTokens()).toBe(requestTokens);
    expect(requestTokens).toBeGreaterThanOrEqual(
      AUTO_COMPACT_TRIGGER_RATIO * DEFAULT_CONTEXT_TOKENS,
    );

    const events = await drain(loop.step("continue please"));
    const startIdx = events.findIndex((e) => e.role === "compaction_start");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(events[startIdx]!.compactionTrigger).toBe("auto");
    // The start ping precedes the completion pair the UI flips its card on.
    expect(startIdx).toBeLessThan(events.findIndex((e) => e.role === "session_retracted"));
    const retracted = events.find((e) => e.role === "session_retracted");
    expect(retracted?.sessionRetractedKind).toBe("compact");
    expect(String(loop.log.entries[0]!.content)).toContain(COMPACTION_SUMMARY_PREFIX);
    // Compaction ran before the turn's own request: summary, then probe, then turn.
    expect(fake.captured).toHaveLength(3);
    expect(String(fake.captured[0]!.messages[0]!.content)).toContain(
      "compacting an agent conversation",
    );
    expect(events.some((e) => e.role === "assistant_final" && e.content === "final answer")).toBe(
      true,
    );
    // The fresh prompt was never folded away.
    expect(loop.log.entries.some((m) => m.role === "user" && m.content === "continue please")).toBe(
      true,
    );
  });

  it("stays idle below the trigger ratio", async () => {
    const fake = makeFakeClient([{ content: "short answer" }]);
    const loop = new CacheFirstLoop({
      client: fake.client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      model: "test-model",
    });
    seedLogTo(loop, 10_000, "idle");

    const events = await drain(loop.step("hi"));

    expect(events.some((e) => e.role === "session_retracted")).toBe(false);
    expect(events.some((e) => e.role === "compaction_start")).toBe(false);
    expect(fake.captured).toHaveLength(1);
    expect(String(fake.captured[0]!.messages[0]!.content)).not.toContain(
      "compacting an agent conversation",
    );
  });

  it("honors a configured trigger ratio", async () => {
    // Sized between the 0.5 and 0.8 ratios: the default stays idle, an
    // explicit 0.5 fires.
    const seed = Math.round(0.5 * DEFAULT_CONTEXT_TOKENS) + 2_000;

    const idle = new CacheFirstLoop({
      client: makeFakeClient([{ content: "final answer" }]).client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      model: "test-model",
    });
    seedLogTo(idle, seed, "cfg-idle");
    const idleEvents = await drain(idle.step("hi"));
    expect(idleEvents.some((e) => e.role === "session_retracted")).toBe(false);

    const eager = new CacheFirstLoop({
      client: makeFakeClient([
        { content: "rolling summary" },
        { content: "rolling summary verified" },
        { content: "final answer" },
      ]).client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      model: "test-model",
      autoCompactTriggerRatio: 0.5,
    });
    seedLogTo(eager, seed, "cfg-eager");
    const eagerEvents = await drain(eager.step("hi"));
    expect(eagerEvents.some((e) => e.role === "session_retracted")).toBe(true);
  });

  it("applies a reconfigured trigger ratio live", async () => {
    const seed = Math.round(0.5 * DEFAULT_CONTEXT_TOKENS) + 2_000;
    const loop = new CacheFirstLoop({
      client: makeFakeClient([
        { content: "rolling summary" },
        { content: "rolling summary verified" },
        { content: "final answer" },
      ]).client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      model: "test-model",
    });
    seedLogTo(loop, seed, "cfg-live");
    // The default 0.8 would stay idle at this size; the live configure applies.
    loop.configure({ autoCompactTriggerRatio: 0.5 });
    expect(loop.autoCompactTriggerRatio).toBe(0.5);

    const events = await drain(loop.step("hi"));
    expect(events.some((e) => e.role === "session_retracted")).toBe(true);
  });
});

describe("CacheFirstLoop overflow recovery", () => {
  it("folds deterministically on a context-overflow error and retries the iteration", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "This model's maximum context length is 8192 tokens. However, you requested 12000 tokens.",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return jsonResponse({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "recovered answer",
              reasoning_content: null,
              tool_calls: [],
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    });
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
    });
    seedLogTo(loop, 30_000, "ovf");
    const before = loop.log.length;

    const events = await drain(loop.step("keep going"));

    const startIdx = events.findIndex((e) => e.role === "compaction_start");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(events[startIdx]!.compactionTrigger).toBe("overflow");
    // The start ping precedes the completion pair the UI flips its card on.
    expect(startIdx).toBeLessThan(events.findIndex((e) => e.role === "session_retracted"));
    const retracted = events.find((e) => e.role === "session_retracted");
    expect(retracted?.sessionRetractedKind).toBe("compact");
    const warning = events.find((e) => e.role === "warning" && e.severity === "high");
    expect(warning?.content).toContain("Context window exceeded");
    // Fold-only recovery: the log shrank, then the retry answered.
    expect(loop.log.length).toBeLessThan(before);
    expect(
      events.some((e) => e.role === "assistant_final" && e.content === "recovered answer"),
    ).toBe(true);
  });
});

describe("compaction persistence", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "reasonix-compact-"));
    vi.stubEnv("USERPROFILE", tmp); // Windows
    vi.stubEnv("HOME", tmp); // Unix
    vi.spyOn(require("node:os"), "homedir").mockReturnValue(tmp);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("checkpoints the pre-compaction transcript and rewrites the session log", async () => {
    const client = makeFakeClient([
      { content: "rolling summary" },
      { content: "rolling summary" },
    ]).client;
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      session: "compact-test",
    });
    seedLogTo(loop, 30_000, "persist");
    loop.log.append({ role: "user", content: "latest ask" });
    loop.log.append({ role: "assistant", content: "latest answer" });

    const outcome = await loop.compactNow({ trigger: "manual" });

    expect(outcome.status).toBe("done");
    expect(outcome.checkpoint).toBeTruthy();
    expect(existsSync(outcome.checkpoint!)).toBe(true);
    expect(loadSessionMessages("compact-test").length).toBe(loop.log.length);
    const dir = join(tmp, ".reasonix", "sessions", "compact-test");
    expect(readdirSync(dir).some((f) => f.startsWith("messages.precompact-"))).toBe(true);
  });
});

describe("compaction_start eventize mapping", () => {
  const ctx = { model: "test-model", prefixHash: "h", reasoningEffort: "max" } as const;

  it("maps the loop event to compaction.started with its trigger", () => {
    const eventizer = new Eventizer();
    const out = eventizer.consume(
      { turn: 7, role: "compaction_start", compactionTrigger: "overflow", content: "" },
      ctx,
    );
    const started = out.find((e) => e.type === EventType.compactionStarted);
    expect(started).toMatchObject({ type: "compaction.started", trigger: "overflow", turn: 7 });
  });

  it("covers the manual side-channel via emitCompactionStarted", () => {
    const eventizer = new Eventizer();
    const ev = eventizer.emitCompactionStarted(3, "manual");
    expect(ev).toMatchObject({ type: "compaction.started", trigger: "manual", turn: 3 });
  });
});

void homedir;

describe("plan-billed context budget", () => {
  async function withPlanConfig(run: () => Promise<void>): Promise<void> {
    const tmp = mkdtempSync(join(tmpdir(), "reasonix-plan-cap-"));
    const configPath = join(tmp, "config.json");
    writeConfig(
      { openaiOAuth: { accessToken: "token", refreshToken: "refresh", expiresAt: 0 } },
      configPath,
    );
    vi.stubEnv("REASONIX_CONFIG", configPath);
    try {
      await run();
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  function planLoop(client: DeepSeekClient, trigger?: number): CacheFirstLoop {
    return new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      model: "gpt-6.1-terra",
      ctxMaxOverride: 535_000,
      compactionTargetTokens: costPolicyForModel("gpt-6.1-terra").compactionTargetTokens,
      ...(trigger !== undefined ? { autoCompactTriggerRatio: trigger } : {}),
    });
  }

  it("folds a plan-billed model below the plan working set", async () => {
    await withPlanConfig(async () => {
      const client = makeFakeClient([
        { content: "plan summary" },
        { content: "plan summary" },
      ]).client;
      const loop = planLoop(client);
      seedLogTo(loop, 250_000, "plan");
      expect(loop.getContextTokens()).toBeGreaterThan(200_000);

      const outcome = await loop.compactNow({ trigger: "manual" });

      expect(outcome.status).toBe("done");
      expect(outcome.tokensAfter!).toBeLessThan(60_000);
    });
  });

  it("caps a declared target at the default fraction when it asks for more", async () => {
    const client = makeFakeClient([
      { content: "small-window summary" },
      { content: "small-window summary" },
    ]).client;
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "s" }),
      stream: false,
      model: "gpt-6.1-terra",
      ctxMaxOverride: 60_000,
      compactionTargetTokens: 100_000,
    });
    // The explicit 60K override resolves to the 128K floor, so the default fold is
    // 55% of 128K (70.4K); the declared 100K must not widen it.
    seedFinalsTo(loop, 200_000, "small-window");

    const outcome = await loop.compactNow({ trigger: "manual" });

    expect(outcome.status).toBe("done");
    expect(outcome.tokensAfter!).toBeGreaterThan(50_000);
    expect(outcome.tokensAfter!).toBeLessThan(80_000);
  });

  it("fires pre-turn against the plan cap even at a 0.95 trigger", async () => {
    await withPlanConfig(async () => {
      const fake = makeFakeClient([
        { content: "rolling summary" },
        { content: "rolling summary verified" },
        { content: "final answer" },
      ]);
      const loop = planLoop(fake.client, 0.95);
      seedLogTo(loop, 200_000, "plan-auto");

      const events = await drain(loop.step("continue please"));

      expect(events.find((e) => e.role === "compaction_start")?.compactionTrigger).toBe("auto");
      expect(loop.getContextTokens()).toBeLessThan(70_000);
    });
  });
});

describe("compaction request budgets", () => {
  const planFor = (messages: ChatMessage[]): CompactionPlan => ({
    source: messages,
    keptIndices: [],
    foldedIndices: messages.map((_, i) => i),
    legacyIndices: [],
    priorSummary: null,
    tokensBefore: 0,
    tokensKept: 0,
  });

  it("caps the verification probe at the same budget as the summary call", () => {
    const messages: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `entry ${i}: ${"detail ".repeat(300)}`,
    }));
    const plan = planFor(messages);
    const summary = String(buildCompactionRequest(plan, 2_000)[0]!.content);
    const probe = String(buildVerificationRequest(plan, "candidate summary", 2_000)[0]!.content);

    // The raw span is an order of magnitude over the budget, so both calls trim.
    expect(messages.reduce((n, m) => n + String(m.content).length, 0)).toBeGreaterThan(60_000);
    expect(summary).toMatch(/older messages omitted/);
    expect(probe).toMatch(/older messages omitted/);
    // The probe re-reads the same capped span, never the whole folded history.
    expect(probe).not.toContain("entry 0:");
    expect(probe.length).toBeLessThan(summary.length + 1_000);
  });
});
