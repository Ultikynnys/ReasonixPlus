/** Window resolution: a server-owned window outranks everything, otherwise per-model,
 *  learned, configured, table. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeConfig } from "../src/config.js";
import { LARGEST_WINDOW_TOKENS, SMALLEST_WINDOW_TOKENS } from "../src/context-window.js";
import {
  emptyModelWindows,
  learnModelWindow,
  loadModelWindows,
  modelWindowsPath,
  saveModelWindows,
} from "../src/model-windows.js";
import { fetchProviderModels } from "../src/provider-models.js";
import {
  DEFAULT_CONTEXT_TOKENS,
  MAX_CONTEXT_TOKENS,
  MIN_CONTEXT_TOKENS,
  contextWindowBounds,
  resolveContextTokens,
  servedWindowTotal,
} from "../src/telemetry/stats.js";

let dir: string;
let cfgPath: string;
let windowsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ctx-window-"));
  cfgPath = join(dir, "config.json");
  windowsPath = join(dir, "model-windows.json");
  writeConfig({}, cfgPath);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function resolved(model: string, configured?: number, now = 2_000): number {
  return resolveContextTokens(model, configured, { path: cfgPath, windowsPath, now });
}

function learn(model: string, tokens: number): void {
  saveModelWindows(learnModelWindow(emptyModelWindows(), model, tokens, 1_000), windowsPath);
}

function setServerWindow(tokens: number): void {
  writeConfig({ providerSettings: { local: { contextTokens: String(tokens) } } }, cfgPath);
}

describe("a server-owned window (llama.cpp)", () => {
  // The provider declares a 32768 default and an 8192 output reserve.
  it("reserves room for the response inside the provider default", () => {
    expect(resolved("local/saluki-27b")).toBe(24_576);
  });

  it("ignores the global override, which cannot raise a serving window", () => {
    expect(resolved("local/saluki-27b", 600_000)).toBe(24_576);
  });

  it("subtracts the reserve from a configured server window", () => {
    setServerWindow(16_384);
    expect(resolved("local/saluki-27b")).toBe(8_192);
  });

  it("prefers the window the server itself reported", () => {
    learn("local/saluki-27b", 65_536);
    expect(resolved("local/saluki-27b")).toBe(57_344);
  });

  it("lets a reported window correct a stale setting", () => {
    setServerWindow(32_768);
    learn("local/saluki-27b", 16_384);
    expect(resolved("local/saluki-27b")).toBe(8_192);
  });

  it("falls back to the provider default when the setting cannot fit the reserve", () => {
    setServerWindow(8_192);
    expect(resolved("local/saluki-27b")).toBe(24_576);
  });

  it("leaves the per-model map to providers without a server window", () => {
    writeConfig(
      {
        modelContextTokens: { "local/saluki-27b": 4_096 },
        providerSettings: { local: { contextTokens: "16384" } },
      },
      cfgPath,
    );
    expect(resolved("local/saluki-27b")).toBe(8_192);
  });
});

describe("every other provider", () => {
  it("honors a per-model window below the 128K cloud floor", () => {
    writeConfig({ modelContextTokens: { "some-future-model": 32_768 } }, cfgPath);
    expect(resolved("some-future-model")).toBe(32_768);
  });

  it("matches a per-model window written without a registered provider qualifier", () => {
    writeConfig({ modelContextTokens: { "edge-model": 16_384 } }, cfgPath);
    expect(resolved("openai/edge-model")).toBe(16_384);
  });

  it("honors a window learned from the server's own refusal", () => {
    learn("some-future-model", 32_768);
    expect(resolved("some-future-model", 600_000)).toBe(32_768);
  });

  it("ignores a learned window for a model the table already places", () => {
    learn("deepseek-v4-pro", 8_192);
    expect(resolved("deepseek-v4-pro", 600_000)).toBe(600_000);
  });

  it("ignores a learned window once it is stale", () => {
    learn("some-future-model", 32_768);
    expect(resolved("some-future-model", 600_000, 1_000 + 36 * 60 * 60_000)).toBe(600_000);
  });

  it("keeps the configured override for a model with no window of its own", () => {
    expect(resolved("some-future-model", 600_000)).toBe(600_000);
  });

  it("keeps the Ollama small-window behaviour", () => {
    expect(resolved("ollama/llama3", 8_192)).toBe(8_192);
  });

  it("leaves a model with no override on its table window", () => {
    expect(resolved("deepseek-v4-pro")).toBe(300_000);
  });

  it("falls back to the safe default when nothing is configured", () => {
    expect(resolved("some-future-model")).toBe(DEFAULT_CONTEXT_TOKENS);
  });
});

describe("a plan-billed model", () => {
  function signIn(): void {
    writeConfig(
      { openaiOAuth: { accessToken: "token", refreshToken: "refresh", expiresAt: 0 } },
      cfgPath,
    );
  }

  it("caps the window at the plan working set, below the global override", () => {
    signIn();
    expect(resolved("gpt-6.1-terra", 535_000)).toBe(200_000);
  });

  it("keeps the model window for a static API key", () => {
    expect(resolved("gpt-6.1-terra", 535_000)).toBe(535_000);
  });

  it("honors a smaller per-model window under the plan", () => {
    signIn();
    writeConfig(
      {
        openaiOAuth: { accessToken: "token", refreshToken: "refresh", expiresAt: 0 },
        modelContextTokens: { "gpt-6.1-terra": 150_000 },
      },
      cfgPath,
    );
    expect(resolved("gpt-6.1-terra", 535_000)).toBe(150_000);
  });

  it("does not cap a proxy endpoint that only shares the provider name", () => {
    signIn();
    writeConfig(
      {
        openaiOAuth: { accessToken: "token", refreshToken: "refresh", expiresAt: 0 },
        providerSettings: { openai: { baseUrl: "https://proxy.example/v1" } },
      },
      cfgPath,
    );
    expect(resolved("gpt-6.1-terra", 535_000)).toBe(535_000);
  });

  it("states the plan budget as the slider's ceiling", () => {
    signIn();
    expect(contextWindowBounds("gpt-6.1-terra", cfgPath)).toEqual({
      min: MIN_CONTEXT_TOKENS,
      max: 200_000,
    });
    // Without a plan credential the control falls back to the API ceiling.
    writeConfig({}, cfgPath);
    expect(contextWindowBounds("gpt-6.1-terra", cfgPath)).toEqual({
      min: MIN_CONTEXT_TOKENS,
      max: MAX_CONTEXT_TOKENS,
    });
  });
});

describe("the window a control states", () => {
  it("states the total a server owns, not the prompt budget", () => {
    setServerWindow(131_072);
    expect(servedWindowTotal("local/saluki-27b", { path: cfgPath, windowsPath, now: 2_000 })).toBe(
      131_072,
    );
  });

  it("follows a window the server reported", () => {
    learn("local/saluki-27b", 262_144);
    expect(servedWindowTotal("local/saluki-27b", { path: cfgPath, windowsPath, now: 2_000 })).toBe(
      262_144,
    );
  });

  it("falls back to the provider default when nothing is set", () => {
    expect(servedWindowTotal("local/saluki-27b", { path: cfgPath, windowsPath, now: 2_000 })).toBe(
      32_768,
    );
  });

  it("has no total for a provider that does not own its window", () => {
    expect(
      servedWindowTotal("deepseek-v4-pro", { path: cfgPath, windowsPath, now: 2_000 }),
    ).toBeUndefined();
  });

  it("allows a sub-128K window only where the server owns it", () => {
    expect(contextWindowBounds("local/saluki-27b")).toEqual({
      min: SMALLEST_WINDOW_TOKENS,
      max: LARGEST_WINDOW_TOKENS,
    });
    expect(contextWindowBounds("deepseek-v4-pro")).toEqual({
      min: MIN_CONTEXT_TOKENS,
      max: MAX_CONTEXT_TOKENS,
    });
  });

  it("tracks a slider write, and a reset returns to the default", () => {
    setServerWindow(65_536);
    const budget = () =>
      resolveContextTokens("local/saluki-27b", undefined, {
        path: cfgPath,
        windowsPath,
        now: 2_000,
      });
    expect(budget()).toBe(65_536 - 8_192);
    writeConfig({}, cfgPath);
    expect(budget()).toBe(24_576);
  });
});

describe("a server that advertises its own window", () => {
  it("records meta.n_ctx from the catalog and budgets against it", async () => {
    const home = join(dir, "home");
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: "saluki-27b", meta: { n_ctx: 65_536 } }] }), {
        status: 200,
      })) as typeof fetch;
    const catalog = await fetchProviderModels({
      provider: "local",
      baseUrl: "http://127.0.0.1:8080/v1",
      fallback: [],
      force: true,
      homeDir: home,
      fetchImpl,
    });
    expect(catalog.models).toEqual(["saluki-27b"]);
    // No provider setting anywhere: the budget can only come from the payload.
    expect(
      resolveContextTokens("local/saluki-27b", 600_000, {
        path: cfgPath,
        windowsPath: modelWindowsPath(home),
      }),
    ).toBe(65_536 - 8_192);
    // Keyed by the ref resolution asks for, never by a bare wire id another provider
    // could serve under the same name.
    expect(Object.keys(loadModelWindows(modelWindowsPath(home)).windows)).toEqual([
      "local/saluki-27b",
    ]);
  });

  it("does not qualify an id the server already qualified", async () => {
    const home = join(dir, "home3");
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: "local/chatty", meta: { n_ctx: 49_152 } }] }), {
        status: 200,
      })) as typeof fetch;
    await fetchProviderModels({
      provider: "local",
      baseUrl: "http://127.0.0.1:8080/v1",
      fallback: [],
      force: true,
      homeDir: home,
      fetchImpl,
    });
    expect(Object.keys(loadModelWindows(modelWindowsPath(home)).windows)).toEqual(["local/chatty"]);
    expect(
      resolveContextTokens("local/chatty", 600_000, {
        path: cfgPath,
        windowsPath: modelWindowsPath(home),
      }),
    ).toBe(49_152 - 8_192);
  });

  it("ignores a catalog that advertises no window", async () => {
    const home = join(dir, "home2");
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 })) as typeof fetch;
    await fetchProviderModels({
      provider: "local",
      baseUrl: "http://127.0.0.1:8080/v1",
      fallback: [],
      force: true,
      homeDir: home,
      fetchImpl,
    });
    expect(loadModelWindows(modelWindowsPath(home)).windows).toEqual({});
  });
});
