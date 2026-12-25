import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeToolset } from "../src/code/setup.js";
import { ImmutablePrefix } from "../src/memory/runtime.js";

// #700-followup: buildCodeToolset used to eagerly construct a DeepSeekClient
// for the subagent runner, which threw "DEEPSEEK_API_KEY is not set" before
// the wizard could prompt. Now the client is constructed lazily on the first
// subagent dispatch, so the toolset builds without a key.

describe("buildCodeToolset", () => {
  let savedKey: string | undefined;
  let tmpRoot: string;
  let cfgPath: string;

  beforeEach(() => {
    savedKey = process.env.DEEPSEEK_API_KEY;
    // biome-ignore lint/performance/noDelete: setting to "undefined" string would mask test
    delete process.env.DEEPSEEK_API_KEY;
    tmpRoot = mkdtempSync(join(tmpdir(), "reasonix-code-setup-"));
    cfgPath = join(tmpRoot, "config.json");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("builds without DEEPSEEK_API_KEY set", async () => {
    const toolset = await buildCodeToolset({ rootDir: tmpRoot });
    expect(toolset.tools.size).toBeGreaterThan(0);
    await toolset.jobs.shutdown();
  });

  it("keeps see_image dispatchable independently of model capability changes", async () => {
    const toolset = await buildCodeToolset({ rootDir: tmpRoot, configPath: cfgPath });

    expect(toolset.tools.has("see_image")).toBe(true);
    const out = await toolset.tools.dispatch("see_image", "{}");
    expect(out).toContain("no image available");
    expect(out).not.toContain("Unknown tool");
    await toolset.jobs.shutdown();
  });

  it("advertises see_image only for models the capability predicate accepts", async () => {
    const toolset = await buildCodeToolset({
      rootDir: tmpRoot,
      configPath: cfgPath,
      acceptsImages: (model) => model === "vision-model",
    });
    const names = (model: string) => toolset.specsFor(model).map((spec) => spec.function.name);

    expect(toolset.acceptsImages("vision-model")).toBe(true);
    expect(names("vision-model")).toContain("see_image");
    expect(names("text-model")).not.toContain("see_image");
    // Filtering advertisement never unregisters the handler.
    expect(toolset.tools.has("see_image")).toBe(true);
    await toolset.jobs.shutdown();
  });

  it("defaults see_image visibility to the shared declared-capability predicate", async () => {
    const toolset = await buildCodeToolset({ rootDir: tmpRoot, configPath: cfgPath });
    const names = (model: string) => toolset.specsFor(model).map((spec) => spec.function.name);

    expect(names("glm-5.3")).not.toContain("see_image");
    expect(names("unknown-model")).toContain("see_image");
    await toolset.jobs.shutdown();
  });

  it("reconciles vision-tool visibility in a live prefix after capability evidence changes", async () => {
    let capable = false;
    const toolset = await buildCodeToolset({
      rootDir: tmpRoot,
      configPath: cfgPath,
      acceptsImages: () => capable,
    });
    const prefix = new ImmutablePrefix({ system: "s", toolSpecs: toolset.specsFor("m") });
    const names = () => prefix.toolSpecs.map((spec) => spec.function.name);
    expect(names()).not.toContain("see_image");

    capable = true;
    toolset.syncVisionTools(prefix, "m");
    expect(names()).toContain("see_image");

    capable = false;
    toolset.syncVisionTools(prefix, "m");
    expect(names()).not.toContain("see_image");
    await toolset.jobs.shutdown();
  });

  it("editMode=plan flips the registry's plan-mode gate so write tools refuse to dispatch", async () => {
    writeFileSync(cfgPath, JSON.stringify({ editMode: "plan" }), "utf8");
    const toolset = await buildCodeToolset({ rootDir: tmpRoot, configPath: cfgPath });
    const out = await toolset.tools.dispatch(
      "write_file",
      JSON.stringify({ path: "new.txt", content: "hello" }),
    );
    expect(JSON.parse(out).error).toMatch(/blocked in Read only mode/i);
    await toolset.jobs.shutdown();
  });

  it("accepts a per-tab subagentModel getter and builds without error", async () => {
    // The getter is read lazily at spawn time, so merely passing it must not
    // change build-time behavior (and must not construct a client eagerly).
    let reads = 0;
    const toolset = await buildCodeToolset({
      rootDir: tmpRoot,
      subagentModel: () => {
        reads += 1;
        return "deepseek-v4-flash";
      },
    });
    expect(toolset.tools.size).toBeGreaterThan(0);
    // Never consulted during toolset construction — only on an actual subagent spawn.
    expect(reads).toBe(0);
    await toolset.jobs.shutdown();
  });

  it("registers no spawn tool when subagents are disabled", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const toolset = await buildCodeToolset({ rootDir: tmpRoot, configPath: cfgPath });

    // Knowledge-level gate: the spawn tool is not offered at all.
    expect(toolset.tools.has("spawn_subagent")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    await toolset.jobs.shutdown();
  });

  it("registers exactly one spawn tool when the session opts in", async () => {
    const toolset = await buildCodeToolset({
      rootDir: tmpRoot,
      configPath: cfgPath,
      subagentsEnabled: true,
    });
    expect(toolset.tools.has("spawn_subagent")).toBe(true);
    // The four verb-named wrappers are gone: one tool, one contract.
    for (const name of ["explore", "research", "review", "security_review"]) {
      expect(toolset.tools.has(name)).toBe(false);
    }

    // Session-boundary resync only: binding a session that was minted without the
    // tool removes it, and binding one that opted in brings it back.
    toolset.syncSubagentTools(false);
    expect(toolset.tools.has("spawn_subagent")).toBe(false);

    toolset.syncSubagentTools(true);
    expect(toolset.tools.has("spawn_subagent")).toBe(true);
    // Idempotent in both directions: a re-bind that repeats the current state must
    // neither throw nor leave two registrations behind.
    toolset.syncSubagentTools(true);
    toolset.syncSubagentTools(false);
    toolset.syncSubagentTools(false);
    expect(toolset.tools.has("spawn_subagent")).toBe(false);
    await toolset.jobs.shutdown();
  });
});
