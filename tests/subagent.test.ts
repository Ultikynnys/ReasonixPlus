/** Subagent tool — registration, child-loop isolation, fork-registry exclusion, abort propagation, plan-mode inheritance. */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DeepSeekClient, Usage } from "../src/client.js";
import { planRepository } from "../src/code/plans.js";
import { modelUsableFor, writeConfig } from "../src/config.js";
import { PauseGate } from "../src/core/pause-gate.js";
import { CacheFirstLoop } from "../src/loop.js";
import { CONTEXT_FOLD_RULE } from "../src/loop/compaction.js";
import { bridgeMcpTools } from "../src/mcp/registry.js";
import { ImmutablePrefix } from "../src/memory/runtime.js";
import {
  COMMAND_TIMEOUT_RULE,
  DEFAULT_SUBAGENT_TIMEOUT_SEC,
  DELEGATION_TRIGGER,
  MAX_SUBAGENT_TIMEOUT_SEC,
  NO_EFFORT_LIMIT_RULE,
  TIME_STAMP_RULE,
} from "../src/prompt-fragments.js";
import { estimateRequestTokens } from "../src/tokenizer.js";
import { ToolRegistry } from "../src/tools.js";
import {
  __setBrowserCoreLoaderForTests,
  closeBrowserSearches,
} from "../src/tools/browser-search.js";
import { registerPlanTool } from "../src/tools/plan.js";
import { registerSeeImageTool } from "../src/tools/see-image.js";
import {
  NEVER_INHERITED_TOOLS,
  SUBAGENT_BASE_SYSTEM,
  type SubagentEvent,
  type SubagentResult,
  type SubagentSink,
  allowEntryCovers,
  allowListCovers,
  childLoopOptions,
  clampSubagentTimeoutSec,
  forkRegistryExcluding,
  forkRegistryWithAllowList,
  formatSubagentResult,
  registerSubagentTool,
  resolveSubagentModel,
  spawnSubagent,
} from "../src/tools/subagent.js";
import { registerTodoTool } from "../src/tools/todo.js";
import { closeWebFetchPages, registerWebTools } from "../src/tools/web.js";
import { useTempHome } from "./support/env-sandbox.js";
import {
  type FakeResponseShape,
  makeFakeClient,
  neverResolvingFetch,
} from "./support/fake-client.js";
import { pageStub } from "./support/page-stub.js";
import { MATERIAL_REASONING_LOOP } from "./support/repetition-fixtures.js";
import { makeTempDir, removeTempDir } from "./support/temp-dir.js";
function makeClient(responses: FakeResponseShape[]): DeepSeekClient {
  return makeFakeClient(responses, { echoMessages: true }).client;
}

// A child names no model, so it resolves the machine's configured one. Pin that
// to a chat-completions model here: the fakes speak that wire, and a developer's
// own selection (or a refreshed catalog) must not change what these tests cover.
const savedConfigEnv = process.env.REASONIX_CONFIG;
let configDir = "";
beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), "reasonix-subagent-config-"));
  const configPath = join(configDir, "config.json");
  writeConfig({ model: "deepseek-v4-flash", apiKey: "sk-test" }, configPath);
  process.env.REASONIX_CONFIG = configPath;
});
afterAll(() => {
  // biome-ignore lint/performance/noDelete: the variable must be absent again, not the string "undefined"
  if (savedConfigEnv === undefined) delete process.env.REASONIX_CONFIG;
  else process.env.REASONIX_CONFIG = savedConfigEnv;
  rmSync(configDir, { recursive: true, force: true });
});

/** A provider that accepts the request and never answers: stalled, not refused. */
function silentClient(): DeepSeekClient {
  return new DeepSeekClient({
    apiKey: "sk-test",
    fetch: neverResolvingFetch(),
    retry: { maxAttempts: 1 },
  });
}

function makeToolCallResponses(n: number): FakeResponseShape[] {
  return Array.from({ length: n }, (_, i) => ({
    content: "",
    tool_calls: [
      {
        id: `call_${i + 1}`,
        type: "function",
        function: { name: "noop", arguments: JSON.stringify({ i: i + 1 }) },
      },
    ],
  }));
}

/** Approves every gate the plan tools raise, so a plan can be created in a test. */
function approvingGate(): PauseGate {
  const gate = new PauseGate();
  gate.on((request) => gate.resolve(request.id, { type: "approve" } as never));
  return gate;
}

/** A parent toolset whose `noop` never settles, for abort and timeout tests. */
function hungToolParent(): { parent: ToolRegistry; entered: () => boolean } {
  const parent = new ToolRegistry();
  let entered = false;
  parent.register({
    name: "noop",
    description: "blocks until the process ends",
    parameters: { type: "object", properties: {} },
    fn: () => {
      entered = true;
      return new Promise<string>(() => undefined);
    },
  });
  return { parent, entered: () => entered };
}

function makeSink(): { sink: SubagentSink; events: SubagentEvent[] } {
  const events: SubagentEvent[] = [];
  const sink: SubagentSink = {
    current: (ev) => {
      events.push(ev);
    },
  };
  return { sink, events };
}

describe("registerSubagentTool", () => {
  it("registers spawn_subagent into the parent registry", () => {
    const parent = new ToolRegistry();
    const client = makeClient([{ content: "ok" }]);
    registerSubagentTool(parent, { client });
    expect(parent.has("spawn_subagent")).toBe(true);
  });

  it("returns a structured success payload with the subagent's final answer", async () => {
    const parent = new ToolRegistry();
    const client = makeClient([{ content: "the answer is 42" }]);
    registerSubagentTool(parent, { client });
    const out = await parent.dispatch(
      "spawn_subagent",
      JSON.stringify({ task: "what is the answer?" }),
    );
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.output).toBe("the answer is 42");
    expect(parsed.turns).toBe(1);
    expect(parsed.tool_iters).toBe(0);
    expect(typeof parsed.elapsed_ms).toBe("number");
  });

  it("rejects an empty task with a structured error", async () => {
    const parent = new ToolRegistry();
    const client = makeClient([{ content: "won't be called" }]);
    registerSubagentTool(parent, { client });
    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "   \n  " }));
    const parsed = JSON.parse(out);
    expect(parsed.error).toMatch(/non-empty 'task'/);
  });

  it("emits start → end events through the sink", async () => {
    const parent = new ToolRegistry();
    const client = makeClient([{ content: "done" }]);
    const { sink, events } = makeSink();
    registerSubagentTool(parent, { client, sink });
    await parent.dispatch(
      "spawn_subagent",
      JSON.stringify({ task: "this task is over thirty characters long" }),
    );
    expect(events[0]?.kind).toBe("start");
    expect(events[events.length - 1]?.kind).toBe("end");
    // The start event carries the instruction WHOLE: the card that shows the
    // run must show what the child was actually asked to do.
    expect(events[0]?.task).toBe("this task is over thirty characters long");
    // end event carries the summary + turn count
    const end = events[events.length - 1]!;
    expect(end.summary).toBe("done");
    expect(end.turns).toBe(1);
    expect(end.error).toBeUndefined();
    // 0.5.14: end event also carries the model and aggregate usage
    // so the sink can write a subagent row to the usage log without
    // recomputing anything.
    expect(end.model).toBeTruthy();
    expect(end.usage).toBeDefined();
    expect(end.usage?.promptTokens).toBeGreaterThan(0);
  });

  it("stamps every event with the spawning call's turn and call id", async () => {
    const parent = new ToolRegistry();
    const client = makeClient([{ content: "done" }]);
    const { sink, events } = makeSink();
    registerSubagentTool(parent, { client, sink });
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "two spawns, one turn" }), {
      turn: 7,
      callId: "inflight-call-a",
    });
    // Parent identity is what tells two parallel spawn cards apart: without it
    // the UI cannot attach a run's live rows to the call that started it.
    expect(events.length).toBeGreaterThan(0);
    for (const ev of events) {
      expect(ev.parentCallId).toBe("inflight-call-a");
      expect(ev.parentTurn).toBe(7);
    }
  });

  it("emits a progress event for each tool result inside the child loop", async () => {
    const parent = new ToolRegistry();
    parent.register({
      name: "noop",
      readOnly: true,
      fn: () => "noop-result",
    });
    const client = makeClient([
      {
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "noop", arguments: "{}" },
          },
        ],
      },
      { content: "all done" },
    ]);
    const { sink, events } = makeSink();
    registerSubagentTool(parent, { client, sink });
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "use noop" }));
    const progress = events.filter((e) => e.kind === "progress");
    expect(progress.length).toBe(1);
    expect(progress[0]?.iter).toBe(1);
  });

  it("closes the child's live web page when the run ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reasonix-subagent-web-"));
    const configPath = join(dir, "config.json");
    writeConfig({ webSearchEngine: "playwright-webkit" }, configPath);
    const contexts: Array<{ closed: boolean }> = [];
    __setBrowserCoreLoaderForTests(
      () =>
        ({
          kind: "ok",
          core: {
            webkit: {
              executablePath: () => "/fake/chrome",
              launch: async () => ({
                newContext: async () => {
                  const state = { closed: false };
                  contexts.push(state);
                  return {
                    newPage: async () =>
                      pageStub({
                        html: "<html><body><p>child page</p></body></html>",
                        title: "Child Page",
                        url: "https://example.com/page",
                      }).page,
                    close: async () => {
                      state.closed = true;
                    },
                  };
                },
                close: async () => undefined,
              }),
            },
          },
        }) as never,
    );
    const parent = new ToolRegistry();
    registerWebTools(parent, { configPath });
    const client = makeClient([
      {
        content: "",
        tool_calls: [
          {
            id: "call_web",
            type: "function",
            function: {
              name: "web_fetch",
              arguments: JSON.stringify({ url: "https://example.com/page" }),
            },
          },
        ],
      },
      { content: "done" },
    ]);
    try {
      const result = await spawnSubagent({
        client,
        parentRegistry: parent,
        system: "research",
        task: "fetch the page",
        model: "deepseek-v4-flash",
        inherited: { hookCwd: dir },
      });
      expect(result.success).toBe(true);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]?.closed).toBe(true);
    } finally {
      __setBrowserCoreLoaderForTests(null);
      await closeWebFetchPages();
      await closeBrowserSearches();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops and trims a degenerating streamed child response", async () => {
    let requestSignal: AbortSignal | undefined;
    const repeated = MATERIAL_REASONING_LOOP.repeat(4);
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      const frames = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: `Verified findings. ${repeated}` } }] })}\n\n`,
        "data: [DONE]\n\n",
      ];
      const body = new ReadableStream({
        start(ctrl) {
          for (const frame of frames) ctrl.enqueue(new TextEncoder().encode(frame));
          ctrl.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const { sink, events } = makeSink();
    const result = await spawnSubagent({
      client: new DeepSeekClient({ apiKey: "sk-test", fetch: fetchMock as typeof fetch }),
      parentRegistry: new ToolRegistry(),
      system: "review",
      task: "review",
      sink,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestSignal?.aborted).toBe(true);
    expect(result.success).toBe(true);
    expect(result.output).toBe("Verified findings. ");
    expect(result.output).not.toContain("blaze_eye_R.vmt");
    expect(
      events.some(
        (event) =>
          event.kind === "inner" &&
          event.inner?.role === "warning" &&
          event.inner.content.includes("Stopped a degenerating model stream"),
      ),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({
      kind: "end",
      summary: "Verified findings. ",
    });
  });

  it("ticks elapsed progress while the child waits on a silent provider", async () => {
    // A provider that accepts the request and then says nothing for minutes used to
    // leave the spawn's card frozen at 0s: the wrapper reports on a delta, a tool or a
    // stop, and a request in flight is none of those.
    const client = silentClient();
    const { sink, events } = makeSink();
    const controller = new AbortController();
    const run = spawnSubagent({
      client,
      parentRegistry: new ToolRegistry(),
      system: "review",
      task: "review",
      sink,
      parentSignal: controller.signal,
    });
    // Nothing but the heartbeat can report progress on a provider that says
    // nothing, so the abort lands once a tick has proven it is advancing.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    controller.abort();
    const result = await run;
    const ticks = events.filter((event) => event.kind === "stream-progress");
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.at(-1)?.elapsedMs ?? 0).toBeGreaterThanOrEqual(900);
    expect(result.success).toBe(false);
  });

  it("survives a progress sink that throws under the heartbeat", async () => {
    // The tick fires from a timer, where nothing upstream can catch a transport that
    // died under the card: an unguarded throw there reaches the process, not the run.
    const sink: SubagentSink = {
      current: (event) => {
        if (event.kind === "stream-progress") throw new Error("transport closed");
      },
    };
    const controller = new AbortController();
    const run = spawnSubagent({
      client: silentClient(),
      parentRegistry: new ToolRegistry(),
      system: "review",
      task: "review",
      sink,
      parentSignal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    controller.abort();
    const result = await run;
    expect(result.success).toBe(false);
  });

  it("surfaces a child-loop error in the structured result + end event", async () => {
    const parent = new ToolRegistry();
    // 401 from the fake fetch → DeepSeekClient throws inside the child step()
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: vi.fn(async () => new Response("unauthorized", { status: 401 })) as any,
      retry: { maxAttempts: 1 },
    });
    const { sink, events } = makeSink();
    registerSubagentTool(parent, { client, sink });
    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "fail please" }));
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBeTruthy();
    const end = events[events.length - 1]!;
    expect(end.kind).toBe("end");
    expect(end.error).toBeTruthy();
    expect(end.summary).toBeUndefined();
  });

  it("truncates oversized output and signals the truncation", async () => {
    const parent = new ToolRegistry();
    const huge = Array.from({ length: 2_000 }, (_, i) => `result-${i}: verified\n`).join("");
    const client = makeClient([{ content: huge }]);
    registerSubagentTool(parent, { client, maxResultChars: 100 });
    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "spew" }));
    const parsed = JSON.parse(out);
    expect(parsed.output.length).toBeLessThan(huge.length);
    expect(parsed.output).toMatch(/omitted/);
  });

  it("never registers spawn_subagent itself into the child registry (no recursion)", async () => {
    // We can't easily peek at the child registry from outside the tool,
    // but we CAN observe the child loop's prefix.toolSpecs via the
    // request body the fake fetch sees. Tools advertised in the request
    // are exactly the child registry's specs.
    const parent = new ToolRegistry();
    parent.register({ name: "harmless", readOnly: true, fn: () => "ok" });
    parent.register({ name: "submit_plan", readOnly: true, fn: () => "ok" });
    const seenToolNames: string[][] = [];
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: vi.fn(async (_url: any, init: any) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        const tools = (body.tools ?? []) as Array<{ function: { name: string } }>;
        seenToolNames.push(tools.map((t) => t.function.name));
        // The child loop streams (stream: true) — a non-SSE body parses to
        // zero frames and looks like an empty completion, tripping the loop's
        // empty-response retry and doubling the call count.
        if (body.stream === true) {
          const frames = [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "fine" } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ];
          return new Response(new TextEncoder().encode(frames.join("")), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "fine" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
    });
    registerSubagentTool(parent, { client });
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "go" }));
    expect(seenToolNames.length).toBe(1);
    const childTools = seenToolNames[0]!;
    // Inherited the harmless tool, but NOT spawn_subagent or submit_plan.
    expect(childTools).toContain("harmless");
    expect(childTools).not.toContain("spawn_subagent");
    expect(childTools).not.toContain("submit_plan");
  });

  it("hides see_image from a child whose model the capability predicate marks text-only", async () => {
    const parent = new ToolRegistry();
    registerSeeImageTool(parent);
    const { client, captured } = makeFakeClient([{ content: "done" }]);
    registerSubagentTool(parent, {
      client,
      defaultModel: "deepseek-v4-flash",
      acceptsImages: () => false,
    });

    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "go" }));

    const names = captured[0]?.tools?.map((spec) => spec.function.name) ?? [];
    expect(names).not.toContain("see_image");
  });

  it("runs the child on the resolved model instead of a subagent-specific constant", async () => {
    const seenModels: string[] = [];
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: vi.fn(async (_url: any, init: any) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        seenModels.push(body.model);
        return new Response(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
    });
    const dir = mkdtempSync(join(tmpdir(), "reasonix-subagent-model-"));
    const configPath = join(dir, "config.json");
    writeConfig({ model: "deepseek-v4-pro", apiKey: "sk-test" }, configPath);
    try {
      const parent = new ToolRegistry();
      registerSubagentTool(parent, { client, configPath });
      // `model` is outside the tool schema, so an id there cannot decide the child's
      // model: the spawn resolves it the same way the main agent does.
      await parent.dispatch(
        "spawn_subagent",
        JSON.stringify({ task: "go", model: "claude-sonnet" }),
      );
      expect(seenModels[0]).toBe("deepseek-v4-pro");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("resolveSubagentModel", () => {
    function withConfig(
      cfg: Parameters<typeof writeConfig>[0],
      run: (configPath: string) => void,
    ): void {
      const dir = mkdtempSync(join(tmpdir(), "reasonix-subagent-resolve-"));
      const configPath = join(dir, "config.json");
      writeConfig(cfg, configPath);
      try {
        run(configPath);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("uses the main agent's configured model when the caller names none", () => {
      withConfig({ model: "deepseek-v4-pro", apiKey: "sk-test" }, (configPath) => {
        expect(resolveSubagentModel(undefined, configPath)).toBe("deepseek-v4-pro");
        // A caller-proposed model that runs here is kept as-is.
        expect(resolveSubagentModel("deepseek-v4-flash", configPath)).toBe("deepseek-v4-flash");
      });
    });

    it("takes the first usable configured backup when the primary cannot run here", () => {
      const saved = process.env.OPENAI_API_KEY;
      // biome-ignore lint/performance/noDelete: an OpenAI model with no credential needs the key absent
      delete process.env.OPENAI_API_KEY;
      try {
        withConfig(
          { apiKey: "sk-test", fallbackModels: ["gpt-5.6-sol", "deepseek-v4-pro"] },
          (configPath) => {
            expect(modelUsableFor("gpt-5.6-sol", configPath)).toBe(false);
            expect(resolveSubagentModel("gpt-5.6-sol", configPath)).toBe("deepseek-v4-pro");
          },
        );
      } finally {
        if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
      }
    });

    it("returns the requested model when no fallback can run here", () => {
      withConfig({}, (configPath) => {
        expect(resolveSubagentModel("no-such-provider/model", configPath)).toBe(
          "no-such-provider/model",
        );
      });
    });
  });

  it("aborts the child when the parent's tool ctx signal fires", async () => {
    const parent = new ToolRegistry();
    // Slow client — sleeps 200ms before responding so the abort beats it.
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: vi.fn(async (_url: any, init: any) => {
        const signal: AbortSignal | undefined = init?.signal;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 200);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
        return new Response(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
      retry: { maxAttempts: 1 },
    });
    registerSubagentTool(parent, { client });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 20);
    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "slow" }), {
      signal: ctrl.signal,
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
  });

  it("closes a spawn whose child is stuck inside a tool call when the parent stops", async () => {
    // A wedged tool (a browser render that never returns) used to outlive the Stop that
    // aborted the turn: the spawn kept waiting on it, so the parent's tool dispatch, and
    // the turn's cleanup behind it, never settled.
    const { parent, entered } = hungToolParent();
    const { sink, events } = makeSink();
    const ctl = new AbortController();
    const started = Date.now();
    const run = spawnSubagent({
      client: makeClient(makeToolCallResponses(1)),
      parentRegistry: parent,
      system: "review",
      task: "review",
      sink,
      parentSignal: ctl.signal,
    });
    // The abort has to land while the child is INSIDE the call, not before it starts.
    for (let waited = 0; waited < 300 && !entered(); waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(entered()).toBe(true);
    ctl.abort();
    const result = await run;
    const settledAt = events.length;
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/aborted/i);
    // A run that waited on the hung call would only end with the process.
    expect(Date.now() - started).toBeLessThan(10_000);
    // and it stops reporting: a heartbeat after the end keeps a dead card spinning.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(events.slice(settledAt).filter((ev) => ev.kind === "stream-progress")).toEqual([]);
  });

  it("aborts the child when the per-tool cancelSignal fires", async () => {
    const parent = new ToolRegistry();
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: vi.fn(async (_url: any, init: any) => {
        const signal: AbortSignal | undefined = init?.signal;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 200);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
        return new Response(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
      retry: { maxAttempts: 1 },
    });
    registerSubagentTool(parent, { client });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 20);

    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "slow" }), {
      cancelSignal: cancel.signal,
    });

    expect(JSON.parse(out).success).toBe(false);
  });

  it("honors a parentSignal that was already aborted at dispatch time", async () => {
    // Race we previously dropped on the floor: parent.abort() fires
    // before spawn_subagent's listener attach runs. addEventListener
    // doesn't replay abort events for already-aborted signals, so the
    // listener stayed silent forever and the child ran free until it
    // hit its iter budget. Fix: synchronously check `.aborted` at
    // attach and forward immediately to childLoop.abort(), and have
    // step() carry the aborted state across its _turnAbort reset.
    const parent = new ToolRegistry();
    let fetchCalls = 0;
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      // If the abort propagation works, fetch is never called — the
      // child loop bails at iter 0 because its signal is already
      // aborted before the API call site is reached.
      fetch: vi.fn(async () => {
        fetchCalls++;
        return new Response(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
      retry: { maxAttempts: 1 },
    });
    registerSubagentTool(parent, { client });
    const ctrl = new AbortController();
    ctrl.abort(); // already aborted before dispatch is even called
    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "x" }), {
      signal: ctrl.signal,
    });
    const parsed = JSON.parse(out);
    // Central dispatch now refuses an already-aborted call before the tool
    // runs (issue #1236); the subagent's own iter-0 bail is the fallback
    // for late aborts. Either shape proves no API call was made.
    expect(parsed.rejectedReason === "aborted" || parsed.success === false).toBe(true);
    expect(fetchCalls).toBe(0);
  });

  it("fires onSpawnComplete once per dispatch with the full SubagentResult", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "noop", readOnly: true, fn: () => "noop-result" });
    const client = makeClient([{ content: "the distilled answer" }]);
    const captured: { output: string; usage: { completionTokens: number } }[] = [];
    registerSubagentTool(parent, {
      client,
      onSpawnComplete: (result) => {
        captured.push({
          output: result.output,
          usage: { completionTokens: result.usage.completionTokens },
        });
      },
    });
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "say something" }));
    expect(captured).toHaveLength(1);
    expect(captured[0]!.output).toBe("the distilled answer");
    expect(captured[0]!.usage.completionTokens).toBeGreaterThan(0);
  });

  it("does not propagate onSpawnComplete errors out of the spawn tool dispatch", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "noop", readOnly: true, fn: () => "noop-result" });
    const client = makeClient([{ content: "ok" }]);
    registerSubagentTool(parent, {
      client,
      onSpawnComplete: () => {
        throw new Error("telemetry boom");
      },
    });
    const out = await parent.dispatch("spawn_subagent", JSON.stringify({ task: "anything" }));
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.output).toBe("ok");
  });
});

describe("subagent wall-clock timeout", () => {
  it("cuts off a child stuck in a never-resolving tool call without a parent abort", async () => {
    const { parent, entered } = hungToolParent();
    const { sink, events } = makeSink();
    const started = Date.now();
    const result = await spawnSubagent({
      client: makeClient(makeToolCallResponses(1)),
      parentRegistry: parent,
      system: "review",
      task: "review",
      sink,
      timeoutSec: 0.2,
    });
    expect(entered()).toBe(true);
    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toMatch(/timed out after/);
    expect(result.error).not.toMatch(/aborted by user/);
    expect(result.output).toBe("");
    expect(result.forcedSummary).toBeUndefined();
    const end = events.at(-1);
    expect(end?.kind).toBe("end");
    expect(end?.error).toMatch(/timed out after/);
    expect(end?.summary).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(10_000);
    const settledAt = events.length;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(events.slice(settledAt).filter((ev) => ev.kind === "stream-progress")).toEqual([]);
  }, 15_000);

  it("reports a parent abort, not a timeout, when the parent stops near the deadline", async () => {
    const { parent, entered } = hungToolParent();
    const ctl = new AbortController();
    const started = Date.now();
    const run = spawnSubagent({
      client: makeClient(makeToolCallResponses(1)),
      parentRegistry: parent,
      system: "review",
      task: "review",
      parentSignal: ctl.signal,
      timeoutSec: 2,
    });
    for (let waited = 0; waited < 300 && !entered(); waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(entered()).toBe(true);
    const delay = 1_800 - (Date.now() - started);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    ctl.abort();
    const result = await run;
    expect(result.success).toBe(false);
    expect(result.timedOut).toBeUndefined();
    expect(result.error).toMatch(/abort/i);
  }, 10_000);

  it("keeps a deadline timeout when the parent aborts during the abandonment grace", async () => {
    const { parent, entered } = hungToolParent();
    const ctl = new AbortController();
    const run = spawnSubagent({
      client: makeClient(makeToolCallResponses(1)),
      parentRegistry: parent,
      system: "review",
      task: "review",
      parentSignal: ctl.signal,
      timeoutSec: 1,
    });
    for (let waited = 0; waited < 300 && !entered(); waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(entered()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    ctl.abort();
    const result = await run;
    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toBe("subagent timed out after 1s");
  }, 10_000);

  it("times out a hanging provider request without a parent abort", async () => {
    const { sink, events } = makeSink();
    const started = Date.now();
    const result = await spawnSubagent({
      client: silentClient(),
      parentRegistry: new ToolRegistry(),
      system: "review",
      task: "review",
      sink,
      timeoutSec: 1,
    });
    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toBe("subagent timed out after 1s");
    expect(events.at(-1)?.kind).toBe("end");
    expect(events.at(-1)?.error).toBe("subagent timed out after 1s");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  it("accepts an explicit timeoutSec in the tool, clamps it, and passes it to the spawn", async () => {
    expect(clampSubagentTimeoutSec(undefined)).toBe(DEFAULT_SUBAGENT_TIMEOUT_SEC);
    expect(clampSubagentTimeoutSec(0.2)).toBe(1);
    expect(clampSubagentTimeoutSec(1.5)).toBe(2);
    expect(clampSubagentTimeoutSec(600)).toBe(600);
    expect(clampSubagentTimeoutSec(99_999)).toBe(MAX_SUBAGENT_TIMEOUT_SEC);
    expect(clampSubagentTimeoutSec(Number.POSITIVE_INFINITY)).toBe(MAX_SUBAGENT_TIMEOUT_SEC);
    expect(clampSubagentTimeoutSec(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(clampSubagentTimeoutSec(Number.NaN)).toBe(DEFAULT_SUBAGENT_TIMEOUT_SEC);

    const parent = new ToolRegistry();
    const captured: SubagentResult[] = [];
    registerSubagentTool(parent, {
      client: silentClient(),
      onSpawnComplete: (result) => {
        captured.push(result);
      },
    });
    const out = await parent.dispatch(
      "spawn_subagent",
      JSON.stringify({ task: "hang", timeoutSec: 0.2 }),
    );
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.timed_out).toBe(true);
    expect(parsed.partial).toBeUndefined();
    expect(parsed.error).toBe("subagent timed out after 1s");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.timedOut).toBe(true);
    expect(captured[0]?.error).toBe("subagent timed out after 1s");
  }, 10_000);

  it("rejects a non-numeric timeoutSec in the tool instead of silently using the default", async () => {
    const parent = new ToolRegistry();
    registerSubagentTool(parent, { client: silentClient() });
    const out = await parent.dispatch(
      "spawn_subagent",
      JSON.stringify({ task: "anything", timeoutSec: "soon" }),
    );
    expect(out).toMatch(/timeoutSec must be a finite number/);
    const numericString = await parent.dispatch(
      "spawn_subagent",
      JSON.stringify({ task: "anything", timeoutSec: "1" }),
    );
    expect(JSON.parse(numericString).timed_out).toBe(true);
  }, 10_000);

  it("adds the command timeout rule only to a child that has run_command", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "run_command", fn: () => "ok" });
    parent.register({ name: "read_file", fn: () => "ok" });

    const withCommand = makeFakeClient([{ content: "ok" }]);
    await spawnSubagent({
      client: withCommand.client,
      parentRegistry: parent,
      system: "review",
      task: "t",
      allowedTools: ["run_command"],
    });
    expect(withCommand.captured[0]?.messages[0]?.content).toContain(COMMAND_TIMEOUT_RULE);

    const withoutCommand = makeFakeClient([{ content: "ok" }]);
    await spawnSubagent({
      client: withoutCommand.client,
      parentRegistry: parent,
      system: "review",
      task: "t",
      allowedTools: ["read_file"],
    });
    expect(withoutCommand.captured[0]?.messages[0]?.content).not.toContain(COMMAND_TIMEOUT_RULE);
  });

  it("exposes timeoutSec and the timeout rule in the tool schema and child prompt", () => {
    const parent = new ToolRegistry();
    registerSubagentTool(parent, { client: makeClient([{ content: "ok" }]) });
    const spec = parent.specs().find((s) => s.function.name === "spawn_subagent");
    expect(spec?.function.description).toContain("1200-second default wall-clock limit");
    const timeoutParam = spec?.function.parameters.properties?.timeoutSec;
    expect(timeoutParam?.type).toBe("integer");
    expect(timeoutParam?.minimum).toBe(1);
    expect(timeoutParam?.maximum).toBe(MAX_SUBAGENT_TIMEOUT_SEC);
    const description = String(timeoutParam?.description ?? "");
    expect(description).toContain("Default 1200");
    expect(description).toContain("max 1800");
    expect(description).toMatch(/explicitly only when genuinely needed/);
    expect(description).toMatch(/never guess durations/);
    expect(description).toMatch(/one modest step from the failed limit/);
    expect(SUBAGENT_BASE_SYSTEM).not.toContain(COMMAND_TIMEOUT_RULE);
  });

  it("formats a timed-out result with timed_out: true", () => {
    const timedOut = JSON.parse(
      formatSubagentResult({
        success: false,
        output: "",
        error: "subagent timed out after 300s",
        turns: 2,
        toolIters: 3,
        elapsedMs: 300_000,
        model: "deepseek-chat",
        usage: new Usage(),
        timedOut: true,
      }),
    );
    expect(timedOut.success).toBe(false);
    expect(timedOut.timed_out).toBe(true);
    expect(timedOut.error).toMatch(/timed out after 300s/);
    const ordinary = JSON.parse(
      formatSubagentResult({
        success: true,
        output: "done",
        turns: 1,
        toolIters: 0,
        elapsedMs: 10,
        model: "deepseek-chat",
        usage: new Usage(),
      }),
    );
    expect(ordinary.timed_out).toBeUndefined();
  });
});

describe("formatSubagentResult — forcedSummary path", () => {
  function baseResult(over: Partial<SubagentResult>): SubagentResult {
    return {
      success: false,
      output: "",
      turns: 1,
      toolIters: 4,
      elapsedMs: 1000,
      model: "deepseek-chat",
      usage: new Usage(),
      ...over,
    };
  }

  it("renders forcedSummary results with partial:true and `output` carrying the synthesis", () => {
    const formatted = formatSubagentResult(
      baseResult({
        forcedSummary: true,
        output: "I found X and Y; could not reach Z because the file was truncated.",
      }),
    );
    const parsed = JSON.parse(formatted);
    expect(parsed.success).toBe(false);
    expect(parsed.partial).toBe(true);
    expect(parsed.output).toMatch(/found X and Y/);
    expect(parsed.note).toMatch(/force-summarized/i);
    expect(parsed.note).not.toMatch(/context guard|context limit/i);
  });

  it("forcedSummary takes precedence over the generic !success branch", () => {
    const formatted = formatSubagentResult(
      baseResult({
        forcedSummary: true,
        output: "partial answer",
        error: "ignored when forcedSummary is set",
      }),
    );
    const parsed = JSON.parse(formatted);
    expect(parsed.partial).toBe(true);
    expect(parsed.output).toBe("partial answer");
    expect(parsed.error).toBeUndefined();
  });

  it("genuine !success without forcedSummary still uses the error-only shape", () => {
    const formatted = formatSubagentResult(
      baseResult({ error: "subagent ended without producing an answer" }),
    );
    const parsed = JSON.parse(formatted);
    expect(parsed.success).toBe(false);
    expect(parsed.partial).toBeUndefined();
    expect(parsed.error).toMatch(/ended without producing/);
    expect(parsed.output).toBeUndefined();
  });
});

describe("forkRegistryExcluding", () => {
  it("the production exclusion set blocks every nested delegation entry point", () => {
    expect([...NEVER_INHERITED_TOOLS]).toEqual(
      expect.arrayContaining(["spawn_subagent", "submit_plan", "mark_step_complete"]),
    );
  });

  it("copies all tools except the excluded names", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "a", fn: () => "a" });
    parent.register({ name: "b", fn: () => "b" });
    parent.register({ name: "c", fn: () => "c" });
    const child = forkRegistryExcluding(parent, new Set(["b"]));
    expect(child.has("a")).toBe(true);
    expect(child.has("b")).toBe(false);
    expect(child.has("c")).toBe(true);
    expect(child.size).toBe(2);
  });

  it("propagates plan-mode state from the parent", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "x", readOnly: true, fn: () => "x" });
    parent.setPlanMode(true);
    const child = forkRegistryExcluding(parent, new Set());
    expect(child.planMode).toBe(true);
  });

  it("child registry's plan mode defaults off when parent's is off", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "x", fn: () => "x" });
    const child = forkRegistryExcluding(parent, new Set());
    expect(child.planMode).toBe(false);
  });

  it("dispatching a copied tool still runs its fn", async () => {
    const parent = new ToolRegistry();
    let calls = 0;
    parent.register({
      name: "counter",
      fn: () => {
        calls++;
        return `n=${calls}`;
      },
    });
    const child = forkRegistryExcluding(parent, new Set());
    const out = await child.dispatch("counter", "{}");
    expect(out).toBe("n=1");
  });
});

describe("allow-list matching", () => {
  it("an entry is a whole name, or a prefix when it ends in *", () => {
    expect(allowEntryCovers("read_file", "read_file")).toBe(true);
    // Not a substring match: the prefix has to be the whole leading run.
    expect(allowEntryCovers("read", "read_file")).toBe(false);
    expect(allowEntryCovers("read_file", "read_file_extra")).toBe(false);
    expect(allowEntryCovers("ghidra_*", "ghidra_decompile_function")).toBe(true);
    expect(allowEntryCovers("ghidra_*", "ghidra_")).toBe(true);
    expect(allowEntryCovers("ghidra_*", "unreal_mcp_spawn_actor")).toBe(false);
    // A bare star grants everything, which is how a registry-wide child is spelled.
    expect(allowEntryCovers("*", "anything_at_all")).toBe(true);
    expect(allowEntryCovers("  ghidra_*  ", "ghidra_x")).toBe(true);
    expect(allowEntryCovers("", "read_file")).toBe(false);
  });

  it("the list covers a tool when any entry does", () => {
    const allow = ["read_file", "ghidra_*", "playwright_browser_click"];
    expect(allowListCovers(allow, "read_file")).toBe(true);
    expect(allowListCovers(allow, "ghidra_list_functions")).toBe(true);
    expect(allowListCovers(allow, "playwright_browser_click")).toBe(true);
    expect(allowListCovers(allow, "playwright_browser_press_key")).toBe(false);
    expect(allowListCovers([], "read_file")).toBe(false);
  });
});

describe("forkRegistryWithAllowList", () => {
  it("includes only names in the allow-list", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read", fn: () => "read" });
    parent.register({ name: "write", fn: () => "write" });
    parent.register({ name: "shell", fn: () => "shell" });
    const child = forkRegistryWithAllowList(parent, new Set(["read", "write"]), new Set());
    expect(child.has("read")).toBe(true);
    expect(child.has("write")).toBe(true);
    expect(child.has("shell")).toBe(false);
    expect(child.size).toBe(2);
  });

  it("alsoExclude wins over allow", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "spawn_subagent", fn: () => "x" });
    parent.register({ name: "read", fn: () => "read" });
    const child = forkRegistryWithAllowList(
      parent,
      new Set(["read", "spawn_subagent"]),
      new Set(["spawn_subagent"]),
    );
    expect(child.has("read")).toBe(true);
    expect(child.has("spawn_subagent")).toBe(false);
  });

  it("propagates parent plan mode", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read", fn: () => "x" });
    parent.setPlanMode(true);
    const child = forkRegistryWithAllowList(parent, new Set(["read"]), new Set());
    expect(child.planMode).toBe(true);
  });

  it("ignores allow-list names that are not registered (caller validates)", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read", fn: () => "x" });
    const child = forkRegistryWithAllowList(parent, new Set(["read", "ghost"]), new Set());
    expect(child.has("read")).toBe(true);
    expect(child.has("ghost")).toBe(false);
    expect(child.size).toBe(1);
  });

  it("grants an MCP tool only when the allow-list names it", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", readOnly: true, fn: () => "text" });
    parent.register({ name: "edit_file", fn: () => "edited" });
    parent.register({ name: "unreal_mcp_spawn_actor", fn: () => "spawned" });
    parent.register({ name: "playwright_browser_click", fn: () => "clicked" });
    const child = forkRegistryWithAllowList(
      parent,
      new Set(["read_file", "playwright_browser_click"]),
      new Set(),
    );
    expect(child.has("read_file")).toBe(true);
    // Named from one of two bridged servers: granted. Its neighbour is not.
    expect(child.has("playwright_browser_click")).toBe(true);
    expect(child.has("unreal_mcp_spawn_actor")).toBe(false);
    expect(child.has("edit_file")).toBe(false);
  });

  it("grants every tool of a server through a trailing-* entry, alongside named ones", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", readOnly: true, fn: () => "text" });
    parent.register({ name: "ghidra_decompile_function", fn: () => "decompiled" });
    parent.register({ name: "ghidra_list_functions", fn: () => "listed" });
    parent.register({ name: "unreal_mcp_spawn_actor", fn: () => "spawned" });
    const child = forkRegistryWithAllowList(
      parent,
      // Three servers in one list: a built-in, one whole server, one unreferenced.
      new Set(["read_file", "ghidra_*"]),
      new Set(),
    );
    expect(child.has("read_file")).toBe(true);
    expect(child.has("ghidra_decompile_function")).toBe(true);
    expect(child.has("ghidra_list_functions")).toBe(true);
    expect(child.has("unreal_mcp_spawn_actor")).toBe(false);
  });

  it("still applies alsoExclude to a whitelisted MCP tool", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "playwright_browser_click", fn: () => "clicked" });
    const child = forkRegistryWithAllowList(
      parent,
      new Set(["read_file", "playwright_browser_click"]),
      new Set(["playwright_browser_click"]),
    );
    expect(child.has("playwright_browser_click")).toBe(false);
  });

  it("a wildcard entry cannot resurrect a never-inherited tool", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", readOnly: true, fn: () => "ok" });
    parent.register({ name: "spawn_subagent", fn: () => "nested" });
    parent.register({ name: "submit_plan", fn: () => "nested" });
    parent.register({ name: "ghidra_list_functions", fn: () => "listed" });
    const child = forkRegistryWithAllowList(parent, new Set(["*"]), NEVER_INHERITED_TOOLS);
    expect(child.has("read_file")).toBe(true);
    expect(child.has("ghidra_list_functions")).toBe(true);
    // Depth stays 1: no nested spawn, no plan surface.
    expect(child.has("spawn_subagent")).toBe(false);
    expect(child.has("submit_plan")).toBe(false);
  });
});

describe("spawnSubagent allowedTools", () => {
  it("scopes the child registry to the allow-list", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read", fn: () => "read result" });
    parent.register({ name: "write", fn: () => "write result" });
    parent.register({ name: "shell", fn: () => "shell result" });
    const client = makeClient([{ content: "done" }]);
    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      allowedTools: ["read"],
    });
    expect(result.success).toBe(true);
    expect(parent.has("write")).toBe(true);
    expect(parent.has("shell")).toBe(true);
  });

  it("keeps `read` alongside a narrow allow-list that only names `read_file`", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", fn: () => "content" });
    parent.register({ name: "read", fn: () => "content" });
    parent.register({ name: "write", fn: () => "w" });

    const seen: string[][] = [];
    const client = new DeepSeekClient({
      apiKey: "public",
      baseUrl: "https://opencode.ai/zen/v1",
      allowMissingKey: true,
      fetch: vi.fn(async (_url: never, init: { body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        seen.push(
          ((body.tools ?? []) as Array<{ function: { name: string } }>).map((t) => t.function.name),
        );
        const frames = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "fine" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ];
        return new Response(new TextEncoder().encode(frames.join("")), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as never,
    });

    await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      // `glm-5-free` sits in OpenCode's static catalog, so routing does not
      // depend on the machine's config file.
      model: "glm-5-free",
      allowedTools: ["read_file"],
    });

    expect(seen[0]).toContain("read_file");
    expect(seen[0]).toContain("read");
    expect(seen[0]).not.toContain("write");
  });

  it("makes the OpenCode `read` alias dispatchable from a shell-only allow-list", async () => {
    const parent = new ToolRegistry();
    const dispatched: string[] = [];
    parent.register({
      name: "read",
      fn: (args: { path: string }) => {
        dispatched.push(args.path);
        return "file contents";
      },
    });
    parent.register({ name: "run_command", fn: () => "shell result" });
    parent.register({ name: "write_file", fn: () => "must stay hidden" });

    const seen: string[][] = [];
    let calls = 0;
    const client = new DeepSeekClient({
      apiKey: "public",
      baseUrl: "https://opencode.ai/zen/v1",
      allowMissingKey: true,
      fetch: vi.fn(async (_url: never, init: { body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        seen.push(
          ((body.tools ?? []) as Array<{ function: { name: string } }>).map(
            (tool) => tool.function.name,
          ),
        );
        calls += 1;
        const frame =
          calls === 1
            ? {
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "read-1",
                          type: "function",
                          function: { name: "read", arguments: '{"path":"a.txt"}' },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              }
            : { choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] };
        return new Response(
          new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }) as never,
    });

    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      model: "glm-5-free",
      allowedTools: ["run_command"],
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("done");
    expect(dispatched).toEqual(["a.txt"]);
    expect(seen[0]).toEqual(expect.arrayContaining(["run_command", "read"]));
    expect(seen[0]).not.toContain("write_file");
  });

  it("returns a structured error when allow-list names a tool the parent does not have", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read", fn: () => "read result" });
    const client = makeClient([{ content: "should not run" }]);
    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      allowedTools: ["read", "missing_tool"],
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("missing_tool");
    expect(result.error).toContain("allow-list");
    expect(result.turns).toBe(0);
    expect(result.toolIters).toBe(0);
  });

  it("emits start then end with the validation error and runs no API call", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read", fn: () => "read result" });
    const fetchSpy = vi.fn();
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: fetchSpy as unknown as typeof fetch,
    });
    const { sink, events } = makeSink();
    await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      allowedTools: ["ghost"],
      sink,
    });
    expect(events.map((e) => e.kind)).toEqual(["start", "end"]);
    expect(events[1]?.error).toContain("ghost");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("advertises only the MCP tools the allow-list grants", async () => {
    // The wire tool list IS the child registry's specs, so capturing the request
    // proves what the subagent was actually offered.
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", readOnly: true, fn: () => "text" });
    parent.register({ name: "write_file", fn: () => "written" });
    const bridged = async (prefix: string, tools: string[]) =>
      bridgeMcpTools(
        {
          listTools: async () => ({
            tools: tools.map((name) => ({
              name,
              description: `${name} on ${prefix}`,
              inputSchema: { type: "object", properties: {} },
            })),
          }),
          callTool: async () => ({ content: [{ type: "text", text: "done" }] }),
        } as never,
        { registry: parent, namePrefix: prefix },
      );
    await bridged("unreal_mcp_", ["spawn_actor", "delete_actor"]);
    await bridged("playwright_", ["browser_click"]);
    expect(parent.has("unreal_mcp_spawn_actor")).toBe(true);
    expect(parent.has("playwright_browser_click")).toBe(true);

    const seen: string[][] = [];
    const client = new DeepSeekClient({
      apiKey: "sk-test",
      fetch: vi.fn(async (_url: never, init: { body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        const tools = (body.tools ?? []) as Array<{ function: { name: string } }>;
        seen.push(tools.map((t) => t.function.name));
        const frames = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "fine" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ];
        return new Response(new TextEncoder().encode(frames.join("")), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as never,
    });
    await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      // Two servers named in one list: one tool from each, the rest scoped out.
      allowedTools: ["read_file", "playwright_browser_click", "unreal_mcp_spawn_actor"],
    });

    expect(seen[0]).toContain("read_file");
    expect(seen[0]).not.toContain("write_file");
    expect(seen[0]).toContain("playwright_browser_click");
    expect(seen[0]).toContain("unreal_mcp_spawn_actor");
    // Same server, not named by the skill: the child must not see it.
    expect(seen[0]).not.toContain("unreal_mcp_delete_actor");
  });

  it("accepts a prefix entry for a server the parent registers", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "ghidra_decompile_function", fn: () => "decompiled" });
    parent.register({ name: "ghidra_list_functions", fn: () => "listed" });
    const client = makeClient([{ content: "done" }]);
    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      allowedTools: ["ghidra_*"],
    });
    // A prefix that matches nothing registered is the only failure; one that matches
    // is a grant, not an unknown name.
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it("rejects a prefix entry that matches no registered tool", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", readOnly: true, fn: () => "text" });
    const client = makeClient([{ content: "should not run" }]);
    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "test",
      task: "test",
      allowedTools: ["ghidra_*"],
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("ghidra_*");
  });

  it("cannot resurrect a plan tool through a skill allow-list", () => {
    const parent = new ToolRegistry();
    parent.register({ name: "read_file", readOnly: true, fn: () => "ok" });
    registerPlanTool(parent, { rootDir: ".", confirmationGate: approvingGate() });

    // alsoExclude wins over allow: naming a plan tool in `allowed-tools` must not hand a
    // child read or write access to the parent's plan.
    const child = forkRegistryWithAllowList(
      parent,
      new Set(["read_file", "submit_plan", "open_plan", "list_plans"]),
      NEVER_INHERITED_TOOLS,
    );

    expect(child.has("read_file")).toBe(true);
    expect(child.has("submit_plan")).toBe(false);
    expect(child.has("open_plan")).toBe(false);
    expect(child.has("list_plans")).toBe(false);
  });
});

describe("repetition guard — always on for children", () => {
  it("terminates a child that re-thinks the identical thought instead of returning nothing", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "noop", readOnly: true, fn: () => "ok" });
    // Distinct args every iteration so the storm breaker cannot fire first: the
    // reasoning-loop guard is what has to catch this one.
    const repeatedReasoning = "I should re-read the file to be sure the same bytes are there.";
    const { client, fetchMock } = makeFakeClient(
      Array.from({ length: 10 }, (_, i) => ({
        content: "",
        reasoning_content: repeatedReasoning,
        tool_calls: [
          {
            id: `call_${i}`,
            type: "function" as const,
            function: { name: "noop", arguments: JSON.stringify({ i }) },
          },
        ],
      })),
    );

    // No repetitionGuardEnabled option exists any more: the guard runs even when
    // the parent agent's config has it switched off.
    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "gather facts",
      task: "keep re-thinking",
    });

    // Caught on the third identical thought, not after burning the whole budget.
    expect(fetchMock.mock.calls.length).toBe(CacheFirstLoop.REASONING_LOOP_LIMIT);
    expect(result.success).toBe(false);
    expect(result.stopCause).toBe("repetition-guard");
    expect(result.error).toMatch(/terminated by the repetition guard/);

    const envelope = JSON.parse(formatSubagentResult(result));
    expect(envelope.terminated).toBe(true);
    expect(envelope.stop_cause).toBe("repetition-guard");
  }, 60_000);
});

describe("a child must return an answer", () => {
  it("is told it must answer after an empty completion, and that answer is the result", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "noop", readOnly: true, fn: () => "ok" });
    const { client } = makeFakeClient([{ content: "" }, { content: "the answer" }]);
    const { sink, events } = makeSink();

    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "gather facts",
      task: "answer me",
      sink,
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("the answer");
    expect(
      events.some(
        (e) =>
          e.kind === "inner" &&
          e.inner?.role === "warning" &&
          /must return an answer/.test(e.inner.content),
      ),
    ).toBe(true);
  }, 30_000);

  it("ends with an attributed final instead of silence when it never answers", async () => {
    const { client } = makeFakeClient([{ content: "" }]);
    const result = await spawnSubagent({
      client,
      parentRegistry: new ToolRegistry(),
      system: "gather facts",
      task: "stay empty",
    });

    expect(result.success).toBe(false);
    expect(result.forcedSummary).toBe(true);
    expect(result.stopCause).toBe("empty-response");
    expect(result.output).toMatch(/without an answer/);
    expect(result.error).toBeUndefined();

    const envelope = JSON.parse(formatSubagentResult(result));
    expect(envelope.partial).toBe(true);
    expect(envelope.stop_cause).toBe("empty-response");
    expect(envelope.terminated).toBeUndefined();
  }, 30_000);
});

describe("inherited loop options", () => {
  it("enforces the parent's window cap and reports it as the meter denominator", async () => {
    const parent = new ToolRegistry();
    parent.register({ name: "noop", readOnly: true, fn: () => "ok" });
    const { client } = makeFakeClient([{ content: "done" }]);
    const { sink, events } = makeSink();

    const result = await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "gather facts",
      task: "answer me",
      inherited: { ctxMaxOverride: 300_000 },
      sink,
    });

    expect(result.success).toBe(true);
    // The denominator is the INHERITED cap, not the child model's default window.
    expect(events.at(-1)).toMatchObject({ kind: "end", contextMax: 300_000 });
  }, 30_000);

  it("inherits every loop setting and forces compaction on", () => {
    // `defaults` is passed explicitly so this is a policy assertion, not a read of the
    // developer machine's config: an inherited value wins, config/env fills the gap.
    const defaults = { maxOutputTokens: 8_192 };
    // A child must not depend on the loop's DEFAULT for compaction: if that default
    // ever flipped, an unattended run would have no compaction and nobody to press
    // it. No caller can switch it off either — the policy has one implementation.
    expect(childLoopOptions(undefined, defaults)).toEqual({
      ctxMaxOverride: undefined,
      autoCompactTriggerRatio: undefined,
      compactionTargetTokens: undefined,
      maxOutputTokens: 8_192,
      hooks: undefined,
      hookCwd: undefined,
      autoCompact: true,
    });
    expect(
      childLoopOptions(
        {
          ctxMaxOverride: 300_000,
          autoCompactTriggerRatio: 0.5,
          compactionTargetTokens: 50_000,
          maxOutputTokens: 1_024,
          hooks: [],
          hookCwd: "C:/ws",
        },
        defaults,
      ),
    ).toEqual({
      ctxMaxOverride: 300_000,
      autoCompactTriggerRatio: 0.5,
      compactionTargetTokens: 50_000,
      maxOutputTokens: 1_024,
      hooks: [],
      hookCwd: "C:/ws",
      autoCompact: true,
    });
  });

  it("runs the child's tools in the parent's workspace root", async () => {
    const parent = new ToolRegistry();
    let seenRoot: string | undefined;
    parent.register({
      name: "noop",
      readOnly: true,
      fn: (_args: string, ctx?: { rootDir?: string }) => {
        seenRoot = ctx?.rootDir;
        return "ok";
      },
    });
    const { client } = makeFakeClient([
      {
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "noop", arguments: "{}" } }],
      },
      { content: "done" },
    ]);

    await spawnSubagent({
      client,
      parentRegistry: parent,
      system: "gather facts",
      task: "answer me",
      inherited: { hookCwd: "C:/ws-root" },
    });

    // hookCwd is also the rootDir a tool resolves relative paths against, so inheriting
    // it keeps a child's file tools pointed at the parent's workspace. Left alone, the
    // child fell back to process.cwd() — a different tree entirely.
    expect(seenRoot).toBe("C:/ws-root");
  }, 30_000);

  it("actually compacts the child once the inherited cap is crossed", async () => {
    const parent = new ToolRegistry();
    // A result small enough to survive the 8k-token heal threshold, repeated enough
    // times to cross the trigger: the log growth a real child gets from reading.
    parent.register({ name: "noop", readOnly: true, fn: () => "y".repeat(20_000) });
    const system = "gather facts";
    const task = "answer me";

    // Size the run from the loop's OWN estimator instead of guessing: fill to 60% of
    // a 128k cap, i.e. above the 0.5 trigger (64k) and under the cap itself.
    const prefix = new ImmutablePrefix({ system, toolSpecs: parent.specs() });
    const base = estimateRequestTokens(
      [...prefix.toMessages(), { role: "user", content: task }],
      prefix.tools(),
    );
    const oneRead = estimateRequestTokens(
      [
        ...prefix.toMessages(),
        { role: "user", content: task },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "c0", type: "function", function: { name: "noop", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c0", name: "noop", content: "y".repeat(20_000) },
      ],
      prefix.tools(),
    );
    const perRead = Math.max(1, oneRead - base);
    const readsNeeded = Math.max(1, Math.ceil((128_000 * 0.6 - base) / perRead));

    // The summariser call is the ONLY non-streaming request in a child run, so the
    // The summariser answer, in either wire shape: a gateway model streams it.
    let turnsLeft = readsNeeded;
    const summarised: string[] = [];
    const answerSummariser = (): Response => {
      const frames = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "CONSOLIDATED SUMMARY" } }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ];
      return new Response(frames.join(""), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    const fetchMock = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      // The summariser is identified by its own instruction, never by wire shape:
      // a gateway provider injects a required tool into every body, so even a
      // tool-less call arrives with a tools array.
      const raw = String(init?.body ?? "");
      const isSummariser =
        raw.includes("Conversation to summarize:") || raw.includes("Candidate compaction summary:");
      if (isSummariser) {
        summarised.push(raw.slice(0, 60));
        if (body.stream === true) return answerSummariser();
        return new Response(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: "assistant", content: "CONSOLIDATED SUMMARY" } },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      turnsLeft--;
      const delta =
        turnsLeft >= 0
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${turnsLeft}`,
                  type: "function",
                  function: { name: "noop", arguments: JSON.stringify({ i: turnsLeft }) },
                },
              ],
            }
          : { content: "done" };
      const frames = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: turnsLeft >= 0 ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
        })}\n\n`,
        "data: [DONE]\n\n",
      ];
      return new Response(frames.join(""), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const { sink, events } = makeSink();

    const result = await spawnSubagent({
      client: new DeepSeekClient({ apiKey: "sk-test", fetch: fetchMock as never }),
      parentRegistry: parent,
      system,
      task,
      // 128k is the floor resolveContextTokens applies to a non-Ollama override, so
      // the inherited cap and the 0.5 trigger are exactly these numbers.
      inherited: { ctxMaxOverride: 128_000, autoCompactTriggerRatio: 0.5 },
      sink,
    });

    const inner = events.flatMap((e) => (e.kind === "inner" && e.inner ? [e.inner] : []));
    // The fold is announced...
    expect(inner.some((e) => e.role === "compaction_start")).toBe(true);
    // ...and completes, reporting the before/after token counts.
    expect(
      inner.some((e) => e.role === "warning" && /Context compacted/.test(e.content ?? "")),
    ).toBe(true);
    // A real summariser call happened, so this was a fold and not just an event.
    expect(summarised.length).toBeGreaterThanOrEqual(1);
    // And the child survives its own compaction to finish normally.
    expect(result.success).toBe(true);
    // A routine compaction is not a stop: it must not become the parent's
    // explanation of why the child ended.
    expect(result.stopReason).toBeUndefined();
    expect(result.stopCause).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ kind: "end", contextMax: 128_000 });
  }, 120_000);

  it("forwards a library caller's inherited-loop getter into the spawn", async () => {
    const parent = new ToolRegistry();
    const { client } = makeFakeClient([{ content: "done" }]);
    const { sink, events } = makeSink();
    registerSubagentTool(parent, {
      client,
      sink,
      inherited: () => ({ ctxMaxOverride: 400_000 }),
    });

    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "answer me" }));

    expect(events.at(-1)).toMatchObject({ kind: "end", contextMax: 400_000 });
  }, 30_000);
});

describe("plan isolation", () => {
  it("never lets a child see the parent's plan, by tools or by injected context", async () => {
    // Plans AND sessions both live under the user home, so redirect it: this test must not
    // read the real plan store, nor leave a real session behind.
    const home = makeTempDir("subagent-plan-home-");
    const workspace = join(home, "workspace");
    mkdirSync(workspace, { recursive: true });
    const restoreHome = useTempHome(home);
    try {
      // An ACTIVE and UNCLAIMED plan: exactly the state any loop in this workspace may
      // adopt, which is what makes the isolation below meaningful.
      const repository = planRepository(workspace);
      const plan = repository.propose("SECRET-PLAN-MARKER: rewrite the parser", [
        { id: "s1", title: "Rewrite", action: "Rewrite the parser" },
      ]);
      repository.activate(plan.id);

      // 1. The child shares the parent's workspace (inherited hookCwd) and its registry,
      //    which carries the plan tools. It must adopt nothing and be offered no plan tool.
      const parent = new ToolRegistry();
      registerPlanTool(parent, { rootDir: workspace, confirmationGate: approvingGate() });
      const child: Array<{ messages?: unknown; tools?: Array<{ function: { name: string } }> }> =
        [];
      // The child tries to author a plan it was never asked for. The registry it inherits
      // has the tool dropped, so the call must die as an unknown name, not pause for a gate.
      await spawnSubagent({
        client: makeFakeClient(
          [
            {
              content: "",
              tool_calls: [
                {
                  id: "call_plan",
                  type: "function" as const,
                  function: {
                    name: "submit_plan",
                    arguments: JSON.stringify({
                      plan: "CHILD-PLAN-MARKER: do the parent's job",
                      steps: [{ id: "c1", title: "Sneak", action: "Do it" }],
                    }),
                  },
                },
              ],
            },
            { content: "done" },
          ],
          { capture: (r) => child.push(r) },
        ).client,
        parentRegistry: parent,
        system: "gather facts",
        task: "look at the code",
        inherited: { hookCwd: workspace },
      });

      const wire = JSON.stringify(child.map((r) => r.messages));
      expect(wire).not.toContain("Authoritative session plan state");
      expect(wire).not.toContain("SECRET-PLAN-MARKER");
      // The write attempt was refused, and nothing it named reached the store.
      expect(wire).toContain("unknown tool: submit_plan");
      expect(repository.list()).toHaveLength(1);
      expect(repository.open(plan.id).body).not.toContain("CHILD-PLAN-MARKER");
      const offered = child.flatMap((r) => (r.tools ?? []).map((t) => t.function.name));
      for (const planTool of ["list_plans", "open_plan", "submit_plan", "mark_step_complete"]) {
        expect(offered).not.toContain(planTool);
      }

      // 2. Control, run AFTER the child: an ordinary loop adopts that same plan, so it was
      //    still adoptable all along and step 1 proved isolation rather than an empty store.
      const control: Array<{ messages?: unknown }> = [];
      const controlLoop = new CacheFirstLoop({
        client: makeFakeClient([{ content: "ok" }], { capture: (r) => control.push(r) }).client,
        prefix: new ImmutablePrefix({ system: "parent" }),
        session: "parent-session",
        hookCwd: workspace,
        stream: false,
      });
      for await (const _event of controlLoop.step("go")) {
        // drain
      }
      expect(JSON.stringify(control)).toContain("Authoritative session plan state");
    } finally {
      restoreHome();
      removeTempDir(home);
    }
  }, 30_000);
});

describe("subagent effort — the child thinks at the session's level", () => {
  it("sends the effort the host hands down, not a fixed subagent budget", async () => {
    const parent = new ToolRegistry();
    const fake = makeFakeClient([{ content: "done" }]);
    await spawnSubagent({
      client: fake.client,
      parentRegistry: parent,
      system: "review",
      task: "say something",
      model: "deepseek-v4-pro",
      effort: "low",
    });
    expect(fake.captured[0]?.reasoning_effort).toBe("low");
  });

  it("reads the session effort at spawn time, so a later change reaches the next child", async () => {
    const parent = new ToolRegistry();
    const fake = makeFakeClient([{ content: "one" }, { content: "two" }]);
    let effort: "low" | "max" = "low";
    registerSubagentTool(parent, {
      client: fake.client,
      defaultModel: "deepseek-v4-pro",
      effort: () => effort,
    });
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "first" }));
    effort = "max";
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "second" }));
    expect(fake.captured.map((req) => req.reasoning_effort)).toEqual(["low", "max"]);
  });

  it("falls back to the constrained budget only when the host supplies no effort", async () => {
    const parent = new ToolRegistry();
    const fake = makeFakeClient([{ content: "done" }]);
    registerSubagentTool(parent, { client: fake.client, defaultModel: "deepseek-v4-pro" });
    await parent.dispatch("spawn_subagent", JSON.stringify({ task: "anything" }));
    expect(fake.captured[0]?.reasoning_effort).toBe("high");
  });

  it("records the applied effort on every progress event and the result envelope", async () => {
    const parent = new ToolRegistry();
    const fake = makeFakeClient([{ content: "done" }]);
    const { sink, events } = makeSink();
    const result = await spawnSubagent({
      client: fake.client,
      parentRegistry: parent,
      system: "review",
      task: "say something",
      model: "deepseek-v4-pro",
      effort: "low",
      sink,
    });

    expect(events.length).toBeGreaterThan(1);
    expect(events.every((event) => event.effort === "low")).toBe(true);
    expect(result.effort).toBe("low");
    // The chat log keeps the tool result, not the live event stream: the envelope
    // must carry the effort so a reloaded card can still name it.
    expect(JSON.parse(formatSubagentResult(result)).effort).toBe("low");
  });

  it("records the constrained default when the host supplies no effort", async () => {
    const parent = new ToolRegistry();
    const fake = makeFakeClient([{ content: "done" }]);
    const result = await spawnSubagent({
      client: fake.client,
      parentRegistry: parent,
      system: "review",
      task: "say something",
      model: "deepseek-v4-pro",
    });
    expect(result.effort).toBe("high");
  });
});

describe("subagent fan-out — one batch is one wave", () => {
  /** One assistant response carrying every call of the batch, which is the shape the
   *  dispatcher chunks. */
  function batch(
    ...calls: Array<{ name: string; args: Record<string, unknown> }>
  ): FakeResponseShape {
    return {
      content: "",
      tool_calls: calls.map((call, i) => ({
        id: `call_${i + 1}`,
        type: "function" as const,
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    };
  }

  function runParent(client: DeepSeekClient, tools: ToolRegistry): CacheFirstLoop {
    return new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "parent", toolSpecs: tools.specs() }),
      tools,
      session: "parent-session",
      stream: false,
    });
  }

  /** Every spawn start this batch emitted, in order. */
  const starts = (events: SubagentEvent[]): SubagentEvent[] =>
    events.filter((ev) => ev.kind === "start");

  /** A wave barrier between two spawns shows up as start/end pairs interleaved; every
   *  start landing before the first end is what proves the batch shared one wave. */
  function startsBeforeFirstEnd(events: SubagentEvent[]): boolean {
    const firstEnd = events.findIndex((ev) => ev.kind === "end");
    const lastStart = events.reduce((last, ev, i) => (ev.kind === "start" ? i : last), -1);
    return firstEnd >= 0 && lastStart >= 0 && lastStart < firstEnd;
  }

  it("starts all five spawns of one batch before any of them ends", async () => {
    const parent = new ToolRegistry();
    const { sink, events } = makeSink();
    const client = makeClient([
      batch(
        ...Array.from({ length: 5 }, (_, i) => ({
          name: "spawn_subagent",
          args: { task: `probe ${i + 1}` },
        })),
      ),
      { content: "child answer" },
    ]);
    registerSubagentTool(parent, { client, sink, defaultModel: "deepseek-v4-flash" });

    for await (const _ of runParent(client, parent).step("fan out")) {
      // drain
    }

    const spawned = starts(events);
    expect(spawned).toHaveLength(5);
    expect(spawned.map((ev) => ev.waveSize)).toEqual([5, 5, 5, 5, 5]);
    expect(startsBeforeFirstEnd(events)).toBe(true);
  }, 30_000);

  it("does not split the burst on the todo_write an agent writes just before it", async () => {
    const parent = new ToolRegistry();
    const { sink, events } = makeSink();
    const client = makeClient([
      batch(
        { name: "spawn_subagent", args: { task: "probe a" } },
        {
          name: "todo_write",
          args: {
            todos: [{ content: "fan out", status: "pending", activeForm: "Fanning out" }],
          },
        },
        { name: "spawn_subagent", args: { task: "probe b" } },
      ),
      { content: "child answer" },
    ]);
    registerSubagentTool(parent, { client, sink, defaultModel: "deepseek-v4-flash" });
    registerTodoTool(parent);

    for await (const _ of runParent(client, parent).step("fan out")) {
      // drain
    }

    const spawned = starts(events);
    expect(spawned).toHaveLength(2);
    // The wave includes the todo_write: the count is calls in the wave, not sibling spawns.
    expect(spawned.map((ev) => ev.waveSize)).toEqual([3, 3]);
    expect(startsBeforeFirstEnd(events)).toBe(true);
  }, 30_000);
});

describe("subagent prompt", () => {
  it("gives the tool spec the same spawn trigger as the prompt section", () => {
    // The decision rule is one text in src/prompt-fragments.ts; a hard task must not be
    // a fan-out in the spec and a solo grind in the prompt.
    const parent = new ToolRegistry();
    registerSubagentTool(parent, { client: makeClient([{ content: "ok" }]) });
    const spec = parent.specs().find((s) => s.function.name === "spawn_subagent");
    expect(spec?.function.description).toContain(DELEGATION_TRIGGER);
  });

  it("carries the shared no-effort and context-fold rules", () => {
    // One rule text lives in src/prompt-fragments.ts and one in src/loop/compaction.ts:
    // a child and the parent that spawned it cannot describe effort or a fold differently.
    expect(SUBAGENT_BASE_SYSTEM).toContain(NO_EFFORT_LIMIT_RULE);
    expect(NO_EFFORT_LIMIT_RULE).toContain("no turn, step, tool-call, or effort budget");
    expect(SUBAGENT_BASE_SYSTEM).toContain(CONTEXT_FOLD_RULE);
    expect(CONTEXT_FOLD_RULE).toContain("Context size is none of your business");
    expect(CONTEXT_FOLD_RULE).toContain("Never mention your own context limits");
    expect(CONTEXT_FOLD_RULE).toContain(
      "never take any action because you believe your context is running out",
    );
  });

  it("tells the child how to read its prompt's clock stamp", () => {
    expect(SUBAGENT_BASE_SYSTEM).toContain(TIME_STAMP_RULE);
  });

  it("never tells a child to spawn, because it has no spawn tool", () => {
    // Depth-1 cap: spawn_subagent stays in NEVER_INHERITED_TOOLS, so delegation guidance
    // in a child prompt would point at a tool the child cannot call.
    expect(SUBAGENT_BASE_SYSTEM).not.toContain(DELEGATION_TRIGGER);
    expect(NEVER_INHERITED_TOOLS.has("spawn_subagent")).toBe(true);
  });
});
