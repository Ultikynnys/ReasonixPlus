// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TitleBar } from "../App";

vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));

afterEach(cleanup);

function renderTitleBar() {
  return render(
    <TitleBar
      sideOn
      ctxOn={false}
      onToggleSide={() => {}}
      onToggleCtx={() => {}}
      tabs={[{ id: "tab-1", workspaceDir: "/ws", label: "reasonix" }]}
      activeId="tab-1"
      setActive={() => {}}
      onCloseTab={() => {}}
      onNewTab={() => {}}
    />,
  );
}

describe("titlebar drag region", () => {
  it("makes the cluster holding the logo and the name a window drag handle", () => {
    const { container } = renderTitleBar();
    const left = container.querySelector("header.titlebar .tb-left");
    // Deep, because a press lands on a span: a bare attribute only starts a drag when
    // the attribute's own element is the target, which is why grabbing the logo did nothing.
    expect(left?.getAttribute("data-tauri-drag-region")).toBe("deep");

    const brand = left?.querySelector(".brand");
    expect(brand?.querySelector(".mark")).not.toBeNull();
    expect(brand?.querySelector(".brand-name")?.textContent).toBe("Reasonix+");
  });

  it("keeps the tab strip from ever starting a window drag", () => {
    // Tabs are divs with a click handler but no role or tabindex, so tauri's drag
    // script does not count them as interactive: a deep region over the strip would
    // move the window instead of switching tabs.
    const { container } = renderTitleBar();
    const header = container.querySelector("header.titlebar");
    expect(header?.hasAttribute("data-tauri-drag-region")).toBe(false);
    const strip = container.querySelector(".tabbar");
    expect(strip?.getAttribute("data-tauri-drag-region")).not.toBe("deep");
  });

  it("leaves the controls inside the ribbon clickable", () => {
    const { container } = renderTitleBar();
    const buttons = Array.from(container.querySelectorAll("header.titlebar button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      // Only the handle drags; a button in the ribbon keeps its own presses.
      expect(button.hasAttribute("data-tauri-drag-region")).toBe(false);
    }
  });
});
