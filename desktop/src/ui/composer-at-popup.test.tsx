// @vitest-environment jsdom

import {
  OPENAI_MODELS,
  OPENCODE_MODELS,
  SUPPORTED_OFFICIAL_MODELS,
  ZAI_MODELS,
} from "@reasonix/core-utils";
import { act, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeModelTarget } from "../model-target";
import { Composer } from "./composer";
import { MODEL_PILL, makeComposerBaseProps } from "./composer-test-fixtures";
import { menuPopLeft } from "./menu-pop";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

function renderComposer(props?: Partial<React.ComponentProps<typeof Composer>>) {
  const textareaRef = createRef<HTMLTextAreaElement>();
  const utils = render(
    <Composer
      {...makeComposerBaseProps({
        modelLabel: "deepseek-v4-flash",
        textareaRef,
        workspaceDir: "/repo",
        subagentsEnabled: true,
        ...props,
      })}
    />,
  );

  return { ...utils, textareaRef };
}

describe("desktop Composer model catalog", () => {
  it("scores each Ollama row by the provider's declared multipliers", () => {
    // Ollama's peak window runs 12:00-18:00 UTC on billing weekdays and two rows reprice
    // inside it, so the clock is pinned off-peak: every literal below states one period.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 9, 0)));
    const { container } = renderComposer({
      ollamaModels: ["deepseek-v4.1-flash:1017", "deepseek-v4-pro", "gemma4", "clef"],
      enabledModels: [
        "ollama/deepseek-v4.1-flash:1017",
        "ollama/deepseek-v4-pro",
        "ollama/gemma4",
        "ollama/clef",
      ],
    });
    fireEvent.click(container.querySelector(".model-pill")!);

    /** The cost badge on the row whose label names `id`. */
    const badgeOf = (id: string): HTMLElement | null => {
      const rows = Array.from(container.querySelectorAll(".popup-item"));
      const match = rows.find((el) => el.querySelector(".cmd")?.textContent?.includes(id));
      return (match?.querySelector(".badge.cost") as HTMLElement | null) ?? null;
    };

    // Flash reads 0.5x off-peak and 1.1x inside the peak window; nothing divides it by
    // another model, so the badge states the row's own weighted cost over the divisor.
    expect(badgeOf("deepseek-v4.1-flash")).not.toBeNull();
    expect(badgeOf("deepseek-v4.1-flash")?.textContent).toBe("0.5x");
    // Pro reprices with the same calendar, so off-peak it reads its own multiple.
    expect(badgeOf("deepseek-v4-pro")?.textContent).toBe("2.6x");
    // A column a row leaves out charges nothing, so clef still reads a multiple.
    expect(badgeOf("clef")?.textContent).toBe("0.5x");
    expect(badgeOf("gemma4")?.textContent).toBe("2.4x");
    // The tooltip states the multiple and names what charged it, without repeating the declared numbers.
    expect(badgeOf("deepseek-v4-pro")?.getAttribute("title")).toBe(
      "deepseek-v4-pro: 2.6x, charging input, cached input and output by the declared multipliers and divisor",
    );
    // The multiple rides in the same badge box the vision flag uses, and carries its ramp
    // position so the stylesheet can tint it green to red.
    const pro = badgeOf("deepseek-v4-pro")!;
    expect(pro.className).toBe("badge cost");
    expect(Number(pro.style.getPropertyValue("--cost-t"))).toBeGreaterThan(0.5);
    // Green below 1x, half-way at 2x: flash's 0.5x sits at the green end, pro's 2.6x at 0.8.
    expect(Number(badgeOf("deepseek-v4.1-flash")!.style.getPropertyValue("--cost-t"))).toBe(0);
    expect(Number(badgeOf("gemma4")!.style.getPropertyValue("--cost-t"))).toBeCloseTo(0.68, 2);
  });
  it("puts the score in the same badge box the vision flag uses", () => {
    const { container } = renderComposer({
      ollamaModels: ["deepseek-v4-pro"],
      ollamaVisionModels: new Set(["ollama/deepseek-v4-pro"]),
      enabledModels: ["ollama/deepseek-v4-pro"],
    });
    fireEvent.click(container.querySelector(".model-pill")!);
    const row = Array.from(container.querySelectorAll(".popup-item")).find((el) =>
      el.querySelector(".cmd")?.textContent?.includes("deepseek-v4-pro"),
    )!;
    const badges = Array.from(row.querySelectorAll(".badge"));
    // Two flags, one shape: the vision marker and the cost multiple.
    expect(badges).toHaveLength(2);
    expect(badges.filter((badge) => badge.classList.contains("cost"))).toHaveLength(1);
  });

  it("shows each model's own score, in its own tab", () => {
    const { container } = renderComposer({
      modelLabel: "ollama/deepseek-v4-pro",
      subagentModelLabel: "ollama/gemma4",
      ollamaModels: ["deepseek-v4-pro", "gemma4"],
      enabledModels: ["ollama/deepseek-v4-pro", "ollama/gemma4"],
    });
    expect(container.querySelector(".model-pill .badge.cost")?.textContent).toMatch(
      /^(2\.6|5\.2)x$/,
    );

    fireEvent.click(container.querySelector(".model-pill")!);
    const activeBadge = () =>
      container.querySelector('.popup-item[data-active="true"] .badge.cost')?.textContent ?? null;
    expect(activeBadge()).toMatch(/^(2\.6|5\.2)x$/);

    // A flat id costs the same all day, so its multiple never moves.
    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);
    expect(activeBadge()).toBe("2.4x");
  });

  it("re-prices a peak-priced row when the window flips, without a reload", async () => {
    vi.useFakeTimers();
    try {
      // 11:59 UTC on a weekday: Ollama's peak window opens one minute later.
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 11, 59)));
      const { container } = renderComposer({
        modelLabel: "ollama/deepseek-v4.1-flash:1017",
        ollamaModels: ["deepseek-v4.1-flash:1017"],
        enabledModels: ["ollama/deepseek-v4.1-flash:1017"],
      });
      fireEvent.click(container.querySelector(".model-pill")!);
      const rowCost = () => container.querySelector(".popup-item .badge.cost")?.textContent;
      const pillCost = () => container.querySelector(".model-pill .badge.cost")?.textContent;
      // Off-peak: the row's own multiple, on the row and on its pill.
      expect(rowCost()).toBe("0.5x");
      expect(pillCost()).toBe("0.5x");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });

      // Peak: both surfaces re-read the period they are now in, with no reload.
      expect(rowCost()).toBe("1.1x");
      expect(pillCost()).toBe("1.1x");
    } finally {
      vi.useRealTimers();
    }
  });
  it("re-queries the queried catalogs when the picker opens, with no button for it", () => {
    const onRefreshOllamaModels = vi.fn();
    const onRefreshOpencodeModels = vi.fn();
    const onRefreshProviderCatalogs = vi.fn();
    const { container } = renderComposer({
      ollamaModels: ["llama3.1:latest"],
      enabledModels: ["ollama/llama3.1:latest", "deepseek-v4-flash"],
      onRefreshOllamaModels,
      onRefreshOpencodeModels,
      onRefreshProviderCatalogs,
    });
    // Nothing is fetched for a picker nobody opened; opening it is the refresh trigger.
    expect(onRefreshProviderCatalogs).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector(".model-pill")!);
    expect(onRefreshOllamaModels).toHaveBeenCalledTimes(1);
    expect(onRefreshOpencodeModels).toHaveBeenCalledTimes(1);
    expect(onRefreshProviderCatalogs).toHaveBeenCalledTimes(1);

    // A queried catalog carries no manual refresh control: the list is always current.
    const groups = Array.from(container.querySelectorAll(".model-menu-group"));
    const ollamaGroup = groups.find((group) => group.textContent?.includes("Ollama"));
    expect(ollamaGroup).toBeTruthy();
    expect(ollamaGroup?.querySelector('button[title="Refresh"]')).toBeNull();
  });

  it("renders a subagent tab that shares the main-agent catalog (DRY)", () => {
    const onModelChange = vi.fn();
    const onSubagentModelChange = vi.fn();
    const { container } = renderComposer({
      subagentModelLabel: "deepseek-v4-flash",
      enabledModels: ["deepseek-v4-flash", "deepseek-v4-pro"],
      onModelChange,
      onSubagentModelChange,
    });

    // The agent tab exposes the catalog.
    fireEvent.click(container.querySelector(".model-pill")!);
    const agentList = container.querySelector(".model-menu-list");
    expect(agentList?.textContent).toContain("deepseek-v4-flash");
    expect(agentList?.textContent).toContain("deepseek-v4-pro");

    // One tab away, the same catalog serves the subagent (DRY).
    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);
    const subList = container.querySelector(".model-menu-list");
    expect(subList?.textContent).toContain("deepseek-v4-flash");
    expect(subList?.textContent).toContain("deepseek-v4-pro");

    // A pick there routes to onSubagentModelChange, not to the chat's own model.
    const flash = Array.from(subList!.querySelectorAll(".popup-item")).find((el) =>
      el.textContent?.includes("deepseek-v4-flash"),
    );
    fireEvent.click(flash!);
    expect(onSubagentModelChange).toHaveBeenCalledWith("deepseek-v4-flash");
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it("routes each tab's pick to its own model, never the other", () => {
    const onModelChange = vi.fn();
    const onSubagentModelChange = vi.fn();
    const { container } = renderComposer({
      modelLabel: "deepseek-v4-flash",
      subagentModelLabel: "deepseek-v4-flash",
      enabledModels: ["deepseek-v4-flash", "deepseek-v4-pro"],
      onModelChange,
      onSubagentModelChange,
    });

    const pick = (tab: number) => {
      fireEvent.click(container.querySelector(".model-pill")!);
      if (tab > 0) fireEvent.click(container.querySelectorAll(".model-menu-tab")[tab]!);
      const row = Array.from(container.querySelectorAll(".model-menu-list .popup-item")).find(
        (el) => el.textContent?.includes("deepseek-v4-pro"),
      );
      fireEvent.click(row!);
    };

    // The agent tab switches the chat's own model and leaves the subagent pin alone.
    pick(0);
    expect(onModelChange).toHaveBeenCalledWith("deepseek-v4-pro");
    expect(onSubagentModelChange).not.toHaveBeenCalled();

    // The subagent tab switches only the child model.
    pick(1);
    expect(onSubagentModelChange).toHaveBeenCalledWith("deepseek-v4-pro");
    expect(onModelChange).toHaveBeenCalledTimes(1);
  });

  it("keeps the list open and marks the target it is editing", () => {
    const { container } = renderComposer({
      modelLabel: "deepseek-v4-flash",
      subagentModelLabel: "deepseek-v4-pro",
      enabledModels: ["deepseek-v4-flash", "deepseek-v4-pro"],
    });
    fireEvent.click(container.querySelector(".model-pill")!);
    const tabs = () => Array.from(container.querySelectorAll<HTMLElement>(".model-menu-tab"));
    const selected = () => tabs().map((tab) => tab.getAttribute("aria-selected"));

    // The check marks the target being edited. Both tabs reserve its slot, so a switch
    // cannot shift the labels.
    expect(selected()).toEqual(["true", "false"]);
    expect(tabs().every((tab) => tab.querySelector(".model-menu-tab-tick"))).toBe(true);

    fireEvent.click(tabs()[1]!);

    // The switch keeps the menu open and moves the marker, so the click has a visible
    // effect instead of reading as a dead label.
    expect(container.querySelector(".popup")).toBeTruthy();
    expect(selected()).toEqual(["false", "true"]);
    expect(container.querySelector('.popup-item[data-active="true"]')?.textContent).toContain(
      "deepseek-v4-pro",
    );
  });

  it("keeps a lone target's band plain, like every other menu title", () => {
    const { container } = renderComposer({ subagentsEnabled: false });
    fireEvent.click(container.querySelector(".model-pill")!);
    const tabs = container.querySelectorAll(".model-menu-tab");
    expect(tabs).toHaveLength(1);
    // Nothing to tell apart, so the band carries no marker and reads as a title.
    expect(tabs[0]!.querySelector(".model-menu-tab-tick")).toBeNull();
  });

  it("shows the selected target on the pill and remembers it per session", () => {
    const enabledModels = ["deepseek-v4-flash", "deepseek-v4-pro"];
    // Unique per run: the choice lives in localStorage, which outlives one test body.
    const chatOne = `composer-target-one-${Date.now()}`;
    const chatTwo = `composer-target-two-${Date.now()}`;
    const props = (sessionName: string) =>
      makeComposerBaseProps({
        sessionName,
        modelLabel: "deepseek-v4-flash",
        subagentModelLabel: "deepseek-v4-pro",
        enabledModels,
        subagentsEnabled: true,
        textareaRef: createRef<HTMLTextAreaElement>(),
      });
    const pill = (el: HTMLElement) => el.querySelector<HTMLElement>(MODEL_PILL)!;
    const { container, rerender } = render(<Composer {...props(chatOne)} />);

    expect(pill(container).getAttribute("data-pill-tag")).toBe("M");
    expect(pill(container).textContent).toContain("deepseek-v4-flash");

    // Switching the target moves the pill onto that target's model, notch included.
    fireEvent.click(pill(container));
    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);
    expect(pill(container).getAttribute("data-pill-tag")).toBe("S");
    expect(pill(container).textContent).toContain("deepseek-v4-pro");

    // Another chat opens on its own choice, and coming back restores the first one.
    rerender(<Composer {...props(chatTwo)} />);
    expect(pill(container).getAttribute("data-pill-tag")).toBe("M");
    expect(pill(container).textContent).toContain("deepseek-v4-flash");
    rerender(<Composer {...props(chatOne)} />);
    expect(pill(container).getAttribute("data-pill-tag")).toBe("S");
    expect(pill(container).textContent).toContain("deepseek-v4-pro");
  });

  it("adopts a sibling tab's target when it becomes the visible one", () => {
    const session = `composer-target-shared-${Date.now()}`;
    const props = (shortcutsActive: boolean) =>
      makeComposerBaseProps({
        sessionName: session,
        shortcutsActive,
        subagentsEnabled: true,
        modelLabel: "deepseek-v4-flash",
        subagentModelLabel: "deepseek-v4-pro",
        enabledModels: ["deepseek-v4-flash", "deepseek-v4-pro"],
        textareaRef: createRef<HTMLTextAreaElement>(),
      });
    const pill = (el: HTMLElement) => el.querySelector<HTMLElement>(MODEL_PILL)!;
    const { container, rerender } = render(<Composer {...props(true)} />);
    expect(pill(container).getAttribute("data-pill-tag")).toBe("M");

    // Hidden, this composer keeps what it had while the visible tab on the same chat
    // writes the session's key.
    rerender(<Composer {...props(false)} />);
    writeModelTarget(localStorage, session, "subagent");
    expect(pill(container).getAttribute("data-pill-tag")).toBe("M");

    // Shown again, it reads the shared key instead of its stale copy.
    rerender(<Composer {...props(true)} />);
    expect(pill(container).getAttribute("data-pill-tag")).toBe("S");
  });

  it("moves the target with the arrow keys, towards the pressed side", () => {
    const { container } = renderComposer({ enabledModels: ["deepseek-v4-flash"] });
    fireEvent.click(container.querySelector(".model-pill")!);
    const tabs = () => Array.from(container.querySelectorAll<HTMLElement>(".model-menu-tab"));
    const selected = () => tabs().map((tab) => tab.getAttribute("aria-selected"));

    // Right goes to the second target, left wraps back to the first: the band is one
    // control, so the keys walk its targets rather than guessing a pair.
    fireEvent.keyDown(tabs()[0]!, { key: "ArrowRight" });
    expect(selected()).toEqual(["false", "true"]);
    fireEvent.keyDown(tabs()[1]!, { key: "ArrowRight" });
    expect(selected()).toEqual(["true", "false"]);
    fireEvent.keyDown(tabs()[0]!, { key: "ArrowLeft" });
    expect(selected()).toEqual(["false", "true"]);
  });

  it("preserves an existing uncatalogued active model without a Custom entry control", () => {
    const { container } = renderComposer({ modelLabel: "legacy-gateway-model" });
    fireEvent.click(container.querySelector(".model-pill")!);
    expect(container.querySelector('.popup-item[data-active="true"]')?.textContent).toContain(
      "legacy-gateway-model",
    );
    expect(container.querySelector(".model-menu-list input")).toBeNull();
  });

  it("renders provider category headers without a Custom provider", () => {
    const { container } = renderComposer({
      ollamaModels: ["llama3.1:latest"],
      enabledModels: [
        "ollama/llama3.1:latest",
        ...SUPPORTED_OFFICIAL_MODELS,
        ...OPENAI_MODELS,
        ...ZAI_MODELS,
        ...OPENCODE_MODELS,
      ],
    });
    fireEvent.click(container.querySelector(".model-pill")!);
    const groups = Array.from(container.querySelectorAll(".model-menu-group")).map(
      (el) => el.querySelector(".grow")?.textContent,
    );
    expect(groups).toEqual([
      "DeepSeek",
      "ChatGPT",
      "Z.AI",
      "OpenCode",
      "Ollama",
    ]);
  });

  it("shows dynamically discovered OpenCode vision capability", () => {
    const { container } = renderComposer({
      opencodeModels: ["dynamic-vision-free"],
      opencodeVisionModels: new Set(["dynamic-vision-free"]),
      enabledModels: ["dynamic-vision-free"],
    });
    fireEvent.click(container.querySelector(".model-pill")!);
    const item = Array.from(container.querySelectorAll(".popup-item")).find((el) =>
      el.textContent?.includes("dynamic-vision-free"),
    );
    expect(item?.textContent).toContain("vision");
  });

  it("shows only enabledModels but keeps the active model visible", () => {
    const { container } = renderComposer({
      modelLabel: "glm-4.5",
      enabledModels: ["glm-4.5", "ollama/qwen3:32b"],
      ollamaModels: ["llama3.1:latest", "qwen3:32b"],
    });
    fireEvent.click(container.querySelector(".model-pill")!);
    const agentText = container.querySelector(".model-menu-list")?.textContent ?? "";
    // Allow-list: only enabled ids appear...
    expect(agentText).toContain("glm-4.5");
    expect(agentText).toContain("qwen3:32b");
    expect(agentText).not.toContain("ollama/llama3.1:latest");
    expect(agentText).not.toContain("deepseek-v4-pro");

    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);
    const subText = container.querySelector(".model-menu-list")?.textContent ?? "";
    expect(subText).not.toContain("deepseek-v4-pro");
  });

  it("keeps the active model visible and shows the enable hint when nothing is enabled", () => {
    const { container } = renderComposer({
      modelLabel: "glm-4.5",
      enabledModels: [],
      ollamaModels: ["llama3.1:latest", "qwen3:32b"],
    });
    fireEvent.click(container.querySelector(".model-pill")!);
    const mainText = container.querySelector(".model-menu-list")?.textContent ?? "";
    // Active model escapes the filter so a hidden-but-selected tab never strands.
    expect(mainText).toContain("glm-4.5");
    expect(mainText).not.toContain("qwen3:32b");
    expect(mainText).toContain("No models enabled. Enable them in Settings");
  });

  it("shares discovered Ollama models between agent and subagent", () => {
    const ollamaModels = ["llama3.1:latest", "qwen3:32b", "llava"];
    const { container } = renderComposer({
      subagentModelLabel: "deepseek-v4-flash",
      ollamaModels,
      enabledModels: ollamaModels.map((id) => `ollama/${id}`),
    });

    fireEvent.click(container.querySelector(".model-pill")!);
    const agentText = container.querySelector(".model-menu-list")?.textContent ?? "";

    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);
    const subText = container.querySelector(".model-menu-list")?.textContent ?? "";

    for (const id of ollamaModels) {
      expect(agentText).toContain(id);
      expect(subText).toContain(id);
    }
    expect(subText).toContain("Ollama");
  });

});

describe("desktop Composer picker anchor", () => {
  it("right-aligns the popup with its trigger", () => {
    expect(menuPopLeft({ triggerRight: 600, width: 420, viewportWidth: 1200, pad: 8 })).toBe(180);
  });

  it("slides the popup left instead of letting it leave the viewport", () => {
    expect(menuPopLeft({ triggerRight: 1198, width: 420, viewportWidth: 1200, pad: 8 })).toBe(772);
  });

  it("holds the popup at the viewport gutter when the trigger is near its left edge", () => {
    expect(menuPopLeft({ triggerRight: 100, width: 420, viewportWidth: 1200, pad: 8 })).toBe(8);
  });
});

describe("desktop Composer provider tags", () => {
  it("names the provider on the pill and in the subagent tab", () => {
    const { container } = renderComposer({
      modelLabel: "deepseek-v4-flash",
      subagentModelLabel: "glm-5.3-flash",
    });

    expect(container.querySelector(".model-pill")?.textContent).toBe("DS · deepseek-v4-flash");

    fireEvent.click(container.querySelector(".model-pill")!);
    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);
    expect(container.querySelector('.popup-item[data-active="true"] .cmd')?.textContent).toBe(
      "ZAI · glm-5.3-flash",
    );
  });

  it("tags an id only the live catalog lists", () => {
    const { container } = renderComposer({
      modelLabel: "brand-new-model",
      opencodeModels: ["brand-new-model"],
    });

    expect(container.querySelector(".model-pill")?.textContent).toBe("OC · brand-new-model");
  });

  it("tags each picker row, so a resold id keeps its own provider", () => {
    const { container } = renderComposer({
      modelLabel: "deepseek-v4-flash",
      // The live OpenCode catalog resells an id DeepSeek owns natively.
      opencodeModels: ["deepseek-v4-flash"],
      enabledModels: ["deepseek-v4-flash", "opencode/deepseek-v4-flash"],
    });
    fireEvent.click(container.querySelector(".model-pill")!);

    const rows = Array.from(container.querySelectorAll(".model-menu-list .popup-item .cmd")).map(
      (row) => row.textContent,
    );
    expect(rows).toContain("DS · deepseek-v4-flash");
    expect(rows).toContain("OC · deepseek-v4-flash");
  });
});
