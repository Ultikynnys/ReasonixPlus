/** A ChatGPT plan model owns a cold cache and a small working set: entering it from
 *  another model rewrites the transcript, and a user trigger must not reach the window edge. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planAutoCompactTrigger, planModelSwitchBlocked } from "../src/cli/commands/desktop.js";
import { writeConfig } from "../src/config.js";
import { appendSessionMessage } from "../src/memory/session.js";

describe("switching a chat onto ChatGPT plan billing", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reasonix-plan-switch-"));
    path = join(dir, "config.json");
    writeConfig(
      { openaiOAuth: { accessToken: "token", refreshToken: "refresh", expiresAt: 0 } },
      path,
    );
    vi.stubEnv("REASONIX_CONFIG", path);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const tab = (currentModel: string, messages: number) => ({
    currentModel,
    currentSession: "",
    runtime: { loop: { log: { length: messages } } },
  });

  it("refuses to move a conversation from another model onto plan billing", () => {
    expect(planModelSwitchBlocked(tab("deepseek-flash", 3), "gpt-6.1-terra")).toBe(true);
  });

  it("allows a fresh chat to start on a plan model", () => {
    expect(planModelSwitchBlocked(tab("deepseek-flash", 0), "gpt-6.1-terra")).toBe(false);
  });

  it("blocks a plan-to-plan switch too: the new model's cache is still cold", () => {
    expect(planModelSwitchBlocked(tab("gpt-6.1-terra", 3), "gpt-6.3-astra")).toBe(true);
  });

  it("has no opinion on a non-plan target", () => {
    expect(planModelSwitchBlocked(tab("gpt-6.1-terra", 3), "deepseek-flash")).toBe(false);
  });

  it("blocks a resumed conversation before its runtime is built", () => {
    vi.stubEnv("REASONIX_HOME", join(dir, "home"));
    appendSessionMessage("resumed", { role: "user", content: "hello" });
    expect(
      planModelSwitchBlocked(
        { currentModel: "deepseek-flash", currentSession: "resumed", runtime: null },
        "gpt-6.1-terra",
      ),
    ).toBe(true);
  });
});

describe("plan auto-compaction trigger", () => {
  it("clamps a plan model to the provider's trigger", () => {
    expect(planAutoCompactTrigger(0.95, 0.6, true)).toBe(0.6);
  });

  it("never raises a stricter user trigger", () => {
    expect(planAutoCompactTrigger(0.5, 0.6, true)).toBe(0.5);
  });

  it("leaves a non-plan model on the user's trigger", () => {
    expect(planAutoCompactTrigger(0.95, 0.6, false)).toBe(0.95);
  });
});
