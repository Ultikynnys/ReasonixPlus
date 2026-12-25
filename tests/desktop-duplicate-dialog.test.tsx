// @vitest-environment jsdom
// Duplicate is immediate: the copy inherits the source session's current capabilities,
// and the user adjusts them afterward in Parameters or the chat panel tabs.
import { act, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../desktop/src/App";
import {
  WS,
  feed,
  mockDesktopHost,
  resetDesktopHost,
  sent,
  appSettings as settings,
  settle,
} from "./support/desktop-harness";

async function boot(subagents = false) {
  await feed({ type: "$connected" });
  await feed({
    type: "$tabs_snapshot",
    tabs: [{ id: "t1", workspaceDir: WS, active: true, groupId: "g1", activeSession: "A" }],
  });
  await feed(
    {
      type: "$tab_opened",
      workspaceDir: WS,
      active: true,
      groupId: "g1",
      sessions: ["A"],
      activeSession: "A",
    },
    "t1",
  );
  await feed(
    {
      type: "$settings",
      ...settings(WS),
      subagents,
      version: "0.50.1",
    },
    "t1",
  );
  await feed({ type: "$ready" }, "t1");
  await feed(
    {
      type: "$session_loaded",
      name: "A",
      messages: [
        { kind: "user", text: "hello from session A" },
        {
          kind: "assistant",
          turn: 1,
          segments: [{ kind: "text", text: "hi there" }],
          pending: false,
        },
      ],
      carryover: { cacheHitTokens: 0, cacheMissTokens: 0, totalCompletionTokens: 0 },
    },
    "t1",
  );
  await feed(
    {
      type: "$sessions",
      epoch: "e1",
      revision: 1,
      items: [{ name: "A", messageCount: 2, mtime: new Date(1).toISOString() }],
    },
    "t1",
  );
  await settle(30);
}

function duplicateFromMenu(): void {
  fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
}

describe("desktop — immediate Duplicate", () => {
  beforeEach(() => {
    mockDesktopHost();
  });

  afterEach(() => {
    resetDesktopHost();
  });

  it("sends duplicate_session immediately without opening a dialog", async () => {
    render(<App />);
    await settle();
    await boot();

    duplicateFromMenu();
    await settle();

    expect(screen.queryByRole("dialog")).toBeNull();
    const duplicate = sent.find((msg) => msg.cmd === "duplicate_session");
    expect(duplicate).toBeDefined();
    expect(typeof duplicate?.markdown).toBe("string");
    expect(duplicate?.markdown).toContain("hello from session A");
    expect(duplicate).not.toHaveProperty("enabled");
    expect(duplicate).not.toHaveProperty("plugins");
    expect(duplicate).not.toHaveProperty("skills");
    expect(duplicate).not.toHaveProperty("subagents");
    expect(typeof duplicate?.requestId).toBe("string");
  });

  it("does not duplicate while another session mutation is in flight", async () => {
    render(<App />);
    await settle();
    await boot();

    duplicateFromMenu();
    await settle();
    const first = sent.filter((msg) => msg.cmd === "duplicate_session").length;

    duplicateFromMenu();
    await settle();
    const second = sent.filter((msg) => msg.cmd === "duplicate_session").length;
    expect(second).toBe(first);
  });
});
