import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindSessionSubagents,
  defaultSessionCapabilities,
  normalizeCapabilityState,
  readSessionCapabilities,
  toggleSessionCapability,
  writeSessionCapabilities,
} from "../src/cli/commands/desktop.js";
import { writeConfig } from "../src/config.js";
import { ensureSessionDir, loadSessionMeta, patchSessionMeta } from "../src/memory/session.js";
import { installPlugin } from "../src/plugins/store.js";
import { installSkills } from "../src/skills/store.js";
import { copyTree, stubPluginHome, writePluginTree } from "./support/plugin-fixture.js";
import { writeSkillDir } from "./support/skill-fixture.js";

let home: string;
let root: string;
let configPath: string;
let fixture: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reasonix-session-cap-home-"));
  root = mkdtempSync(join(tmpdir(), "reasonix-session-cap-work-"));
  configPath = join(root, "config.json");
  fixture = join(root, "fixture-plugin");
  stubPluginHome(home, configPath);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("defaultSessionCapabilities", () => {
  it("uses the Settings MCP default, all enabled plugins, all standalone skills, and subagents off", async () => {
    writeConfig({
      mcpServers: {
        github: { command: "npx", args: ["github"], disabled: true },
        slack: { command: "npx", args: ["slack"] },
      },
    });
    writePluginTree(fixture, { name: "notfair", version: "1.0.0" });
    await installPlugin(fixture, {
      homeDir: home,
      configPath,
      copy: copyTree(() => fixture),
    });
    const skillDir = join(root, "churn-analysis");
    writeSkillDir(skillDir, { name: "churn-analysis", description: "Predicts churn." });
    await installSkills(skillDir, { homeDir: home, configPath });

    expect(defaultSessionCapabilities(root)).toEqual({
      mcp: { disabledServers: ["github"] },
      plugins: ["notfair"],
      skills: ["churn-analysis"],
      subagents: false,
    });
  });

  it("keeps a plugin disabled in Settings off in a new chat", async () => {
    writeConfig({ pluginsDisabled: ["notfair"] });
    writePluginTree(fixture, { name: "notfair", version: "1.0.0" });
    await installPlugin(fixture, {
      homeDir: home,
      configPath,
      copy: copyTree(() => fixture),
    });
    expect(defaultSessionCapabilities(root).plugins).toEqual([]);
  });
});

describe("normalizeCapabilityState", () => {
  it("deduplicates and sorts names and coerces non-true subagents", () => {
    expect(
      normalizeCapabilityState({
        mcp: { disabledServers: ["b", "a", "b"] },
        plugins: ["z", "a", "z"],
        skills: ["s2", "s1", "s2"],
        subagents: "yes" as unknown as boolean,
      }),
    ).toEqual({
      mcp: { disabledServers: ["a", "b"] },
      plugins: ["a", "z"],
      skills: ["s1", "s2"],
      subagents: false,
    });
  });
});

describe("toggleSessionCapability", () => {
  const installed = {
    servers: new Set(["github", "slack"]),
    plugins: new Set(["notfair"]),
    skills: new Set(["churn-analysis"]),
    pluginServers: new Map([["relay", "notfair"]]),
  };
  const base = {
    mcp: { disabledServers: ["github"] },
    plugins: [] as string[],
    skills: [] as string[],
    subagents: false,
  };

  it("enables and disables a subagent flag", () => {
    expect(toggleSessionCapability(base, "subagents", undefined, true, installed)).toEqual({
      ok: true,
      state: { ...base, subagents: true },
    });
  });

  it("adds a plugin or skill and removes it again", () => {
    const pluginOn = toggleSessionCapability(base, "plugin", "notfair", true, installed);
    expect(pluginOn.ok && pluginOn.state.plugins).toEqual(["notfair"]);
    if (!pluginOn.ok) throw new Error("expected plugin enable");
    const pluginOff = toggleSessionCapability(
      pluginOn.state,
      "plugin",
      "notfair",
      false,
      installed,
    );
    expect(pluginOff.ok && pluginOff.state.plugins).toEqual([]);

    const skillOn = toggleSessionCapability(base, "skill", "churn-analysis", true, installed);
    expect(skillOn.ok && skillOn.state.skills).toEqual(["churn-analysis"]);
  });

  it("removes a server from the disabled list when enabled, and adds it when disabled", () => {
    const enabled = toggleSessionCapability(base, "mcp", "github", true, installed);
    expect(enabled).toEqual({ ok: true, state: { ...base, mcp: {} } });
    const disabled = toggleSessionCapability(base, "mcp", "slack", false, installed);
    expect(disabled.ok && disabled.state.mcp).toEqual({ disabledServers: ["github", "slack"] });
  });

  it("refuses unknown names, missing ids, and plugin-owned servers", () => {
    expect(toggleSessionCapability(base, "plugin", "missing", true, installed)).toMatchObject({
      ok: false,
    });
    expect(toggleSessionCapability(base, "mcp", "relay", false, installed)).toMatchObject({
      ok: false,
      error: expect.stringContaining("notfair plugin"),
    });
    expect(toggleSessionCapability(base, "skill", "", true, installed)).toMatchObject({
      ok: false,
    });
    expect(toggleSessionCapability(base, "agents" as never, "x", true, installed)).toMatchObject({
      ok: false,
    });
    expect(
      toggleSessionCapability(base, "subagents", undefined, "yes" as unknown as boolean, installed),
    ).toEqual({ ok: true, state: { ...base, subagents: false } });
  });
});

describe("pending and bound session capability state", () => {
  it("edits a new tab's pending defaults without creating a session", () => {
    const tab: {
      rootDir: string;
      currentSession?: string;
      pendingCapabilities?: ReturnType<typeof defaultSessionCapabilities>;
      subagents?: boolean;
    } = { rootDir: root, currentSession: undefined, pendingCapabilities: undefined };
    const before = readSessionCapabilities(tab);
    expect(before.subagents).toBe(false);

    writeSessionCapabilities(tab, { ...before, subagents: true, plugins: ["notfair"] });
    expect(tab.pendingCapabilities).toMatchObject({ subagents: true, plugins: ["notfair"] });
    expect(readSessionCapabilities(tab).subagents).toBe(true);
    expect(tab.currentSession).toBeUndefined();
  });

  it("updates both the registry and the live prefix when subagents toggle", () => {
    ensureSessionDir("agent-chat");
    patchSessionMeta("agent-chat", { mcp: {}, plugins: [], skills: [], subagents: false });
    let enabled = false;
    const spec = {
      type: "function",
      function: { name: "spawn_subagent", description: "spawn", parameters: {} },
    };
    const prefix = {
      addTool: vi.fn(() => true),
      removeTool: vi.fn(() => true),
      replaceSystem: vi.fn(() => true),
    };
    const syncSubagentTools = vi.fn((next: boolean) => {
      enabled = next;
    });
    const tab = {
      rootDir: root,
      currentModel: "deepseek-v4-flash",
      system: "",
      currentSession: "agent-chat",
      subagents: false,
      toolset: {
        tools: {
          specOf: (name: string) => (name === "spawn_subagent" && enabled ? spec : undefined),
        },
        syncSubagentTools,
      },
      runtime: { loop: { prefix } },
    } as unknown as Parameters<typeof bindSessionSubagents>[0];

    bindSessionSubagents(tab, true);
    expect(syncSubagentTools).toHaveBeenCalledWith(true);
    expect(prefix.addTool).toHaveBeenCalledWith(spec);
    expect(prefix.replaceSystem).toHaveBeenCalled();

    prefix.addTool.mockClear();
    bindSessionSubagents(tab, false);
    expect(syncSubagentTools).toHaveBeenCalledWith(false);
    expect(prefix.removeTool).toHaveBeenCalledWith("spawn_subagent");
    expect(prefix.replaceSystem).toHaveBeenCalled();

    // A stale cached flag must not hide a toolset that still holds the spawn tool.
    syncSubagentTools.mockClear();
    prefix.removeTool.mockClear();
    prefix.replaceSystem.mockClear();
    enabled = true;
    bindSessionSubagents(tab, false);
    expect(tab.subagents).toBe(false);
    expect(syncSubagentTools).toHaveBeenCalledWith(false);
    expect(prefix.removeTool).toHaveBeenCalledWith("spawn_subagent");
    expect(prefix.replaceSystem).toHaveBeenCalled();

    // When flag and registry already agree, the spawn closure is left alone.
    syncSubagentTools.mockClear();
    prefix.replaceSystem.mockClear();
    bindSessionSubagents(tab, false);
    expect(syncSubagentTools).not.toHaveBeenCalled();
    expect(prefix.replaceSystem).not.toHaveBeenCalled();
  });

  it("persists bound capabilities and clears a legacy pending marker on read", () => {
    ensureSessionDir("legacy-pending");
    patchSessionMeta("legacy-pending", { mcpPending: true });

    const tab = { rootDir: root, currentSession: "legacy-pending" };
    const defaults = readSessionCapabilities(tab);
    expect(defaults.subagents).toBe(false);
    const meta = loadSessionMeta("legacy-pending");
    expect(meta.mcpPending).toBeUndefined();
    expect(meta.mcp).toEqual({});
    expect(meta.plugins).toEqual([]);
    expect(meta.skills).toEqual([]);

    writeSessionCapabilities(tab, { ...defaults, subagents: true, skills: ["churn-analysis"] });
    expect(loadSessionMeta("legacy-pending")).toMatchObject({
      subagents: true,
      skills: ["churn-analysis"],
    });
  });
});
