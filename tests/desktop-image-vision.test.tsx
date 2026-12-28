// @vitest-environment jsdom
// The composer image gate assumes every model can receive images, regardless of
// a catalog's modality declaration.
import { act, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../desktop/src/image-attach", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../desktop/src/image-attach")>();
  return {
    ...actual,
    fileToDataUrl: vi.fn(async () => "data:image/png;base64,AAAA"),
    downscaleImage: vi.fn(async (url: string) => url),
  };
});

import { App } from "../desktop/src/App";
import {
  WS,
  appSettings,
  feed,
  mockDesktopHost,
  resetDesktopHost,
  settle,
} from "./support/desktop-harness";

const composer = () => screen.getByPlaceholderText(/Ask the agent/) as HTMLTextAreaElement;

function pastePng(textarea: HTMLTextAreaElement): void {
  const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { items: [{ type: file.type, getAsFile: () => file }] },
  });
  textarea.dispatchEvent(event);
}

async function boot(model: string, providerCatalogs: Record<string, unknown>): Promise<void> {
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
  await feed({ ...appSettings(WS, model), providerCatalogs }, "t1");
  await feed({ type: "$workspace_initialized", revision: 1 }, "t1");
  await feed({ type: "$ready" }, "t1");
  await feed(
    {
      type: "$session_loaded",
      name: "A",
      messages: [],
      carryover: { cacheHitTokens: 0, cacheMissTokens: 0, totalCompletionTokens: 0 },
    },
    "t1",
  );
  await feed({ type: "$sessions", epoch: "e1", revision: 1, items: [] }, "t1");
  await settle();
}

describe("desktop image capability gate", () => {
  beforeEach(() => {
    mockDesktopHost();
  });
  afterEach(() => {
    resetDesktopHost();
  });

  it("accepts a pasted image for a Synthetic model its catalog marks image-capable", async () => {
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    await boot("hf:deepseek-ai/DeepSeek-V4.1-Flash-1214", {
      synthetic: {
        models: ["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214", "hf:zai-org/GLM-4.7-Flash"],
        visionModels: ["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214"],
        textOnlyModels: ["hf:zai-org/GLM-4.7-Flash"],
        source: "live",
      },
    });

    pastePng(composer());
    await settle(80);

    expect(document.querySelector(".composer-image")).toBeTruthy();
    expect(screen.queryByText(/can't receive images/)).toBeNull();
  });

  it("accepts a pasted image even for a model the catalog marks text-only", async () => {
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    await boot("hf:zai-org/GLM-4.7-Flash", {
      synthetic: {
        models: ["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214", "hf:zai-org/GLM-4.7-Flash"],
        visionModels: ["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214"],
        textOnlyModels: ["hf:zai-org/GLM-4.7-Flash"],
        source: "live",
      },
    });

    pastePng(composer());
    await settle(80);

    expect(document.querySelector(".composer-image")).toBeTruthy();
    expect(screen.queryByText(/can't receive images/)).toBeNull();
  });

  it("accepts a pasted image for an Ollama model a probe marked text-only", async () => {
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    await boot("ollama/deepseek-v4.1-flash:1214", {});
    await feed({
      type: "$ollama_models",
      models: ["deepseek-v4.1-flash:1214"],
      visionModels: [],
      textOnlyModels: ["deepseek-v4.1-flash:1214"],
    });

    pastePng(composer());
    await settle(80);

    expect(document.querySelector(".composer-image")).toBeTruthy();
    expect(screen.queryByText(/can't receive images/)).toBeNull();
  });
});
