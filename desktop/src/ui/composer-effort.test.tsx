// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

afterEach(cleanup);

import { Composer } from "./composer";
import { makeComposerBaseProps } from "./composer-test-fixtures";

const baseProps = makeComposerBaseProps({ modelLabel: "big-pickle", reasoningEffort: "medium" });

function menuLabels(): string[] {
  const menu = document.querySelector(".effort-menu-list");
  if (!menu) return [];
  return Array.from(menu.querySelectorAll(".popup-item")).map(
    (item) => item.querySelector(".cmd")?.textContent ?? "",
  );
}

describe("Composer reasoning-effort menu", () => {
  it("offers only the model's supported levels and shows the clamped value", () => {
    render(<Composer {...baseProps} supportedEfforts={["low", "high", "max"]} />);

    const pill = screen.getByTitle("Switch reasoning effort");
    // "medium" is unsupported -> clamps to the higher neighbour, "high".
    expect(pill.textContent).toContain("high");

    fireEvent.click(pill);
    expect(menuLabels()).toEqual(["low", "high", "max"]);
  });

  it("disables the pill when the model has no effort control", () => {
    render(<Composer {...baseProps} supportedEfforts={[]} />);
    const pill = screen.getByTitle("Switch reasoning effort");
    expect(pill.hasAttribute("disabled")).toBe(true);
  });

  it("calls onEffortChange with the picked level", () => {
    const onEffortChange = vi.fn();
    render(
      <Composer
        {...baseProps}
        reasoningEffort="low"
        supportedEfforts={["low", "high"]}
        onEffortChange={onEffortChange}
      />,
    );

    fireEvent.click(screen.getByTitle("Switch reasoning effort"));
    const menu = document.querySelector(".effort-menu-list")!;
    const high = Array.from(menu.querySelectorAll(".popup-item")).find(
      (item) => item.querySelector(".cmd")?.textContent === "high",
    )!;
    fireEvent.click(high);
    expect(onEffortChange).toHaveBeenCalledWith("high");
  });

  it("shows and edits the subagent effort when the model picker targets the subagent", () => {
    const onEffortChange = vi.fn();
    const onSubagentEffortChange = vi.fn();
    const { container } = render(
      <Composer
        {...baseProps}
        subagentsEnabled
        modelLabel="deepseek-v4-flash"
        subagentModelLabel="deepseek-v4-pro"
        reasoningEffort="low"
        subagentEffort="max"
        supportedEfforts={["low", "high"]}
        subagentSupportedEfforts={["medium", "max"]}
        onEffortChange={onEffortChange}
        onSubagentEffortChange={onSubagentEffortChange}
      />,
    );

    const effort = screen.getByTitle("Switch reasoning effort");
    expect(effort.getAttribute("data-pill-tag")).toBe("ME");
    expect(effort.textContent).toContain("low");

    fireEvent.click(container.querySelector(".model-pill:not(.effort-pill):not(.mode-pill)")!);
    fireEvent.click(container.querySelectorAll(".model-menu-tab")[1]!);

    expect(effort.getAttribute("data-pill-tag")).toBe("SE");
    expect(effort.textContent).toContain("max");
    fireEvent.click(effort);
    expect(menuLabels()).toEqual(["medium", "max"]);
    const medium = Array.from(document.querySelectorAll(".effort-menu-list .popup-item")).find(
      (item) => item.querySelector(".cmd")?.textContent === "medium",
    )!;
    fireEvent.click(medium);
    expect(onSubagentEffortChange).toHaveBeenCalledWith("medium");
    expect(onEffortChange).not.toHaveBeenCalled();
  });
});
