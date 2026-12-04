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

// The rule the shipped webview runs, from tauri 2.12.3 src/window/scripts/drag.js,
// reduced to the walk it performs: a press drags when it reaches a deep region, or a
// bare region whose own element is the target; an interactive element without a region,
// or a bare region above the target, stops it.
const CLICKABLE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "menuitem",
  "tab",
  "checkbox",
  "radio",
  "switch",
  "option",
]);

function isClickable(el: Element): boolean {
  return (
    CLICKABLE_TAGS.has(el.tagName) ||
    (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") ||
    (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1") ||
    INTERACTIVE_ROLES.has(el.getAttribute("role") ?? "")
  );
}

/** Would a press on this element start a window drag? */
function dragsFrom(target: Element | null): boolean {
  for (let el = target; el; el = el.parentElement) {
    const region = el.getAttribute("data-tauri-drag-region");
    if (isClickable(el) && region === null) return false;
    if (region === null) continue;
    if (region === "false") return false;
    if (region === "deep") return true;
    return el === target;
  }
  return false;
}

describe("titlebar drag region", () => {
  it("drags when the press lands on the logo, the name, or the cluster around them", () => {
    const { container } = renderTitleBar();
    expect(dragsFrom(container.querySelector(".brand-name"))).toBe(true);
    expect(dragsFrom(container.querySelector(".brand .mark"))).toBe(true);
    expect(dragsFrom(container.querySelector(".brand"))).toBe(true);
    expect(dragsFrom(container.querySelector(".tb-left"))).toBe(true);
  });

  it("does not drag when the press lands on a tab or on a control", () => {
    const { container } = renderTitleBar();
    const tabLabel = container.querySelector(".tab .label");
    expect(tabLabel).not.toBeNull();
    expect(dragsFrom(tabLabel)).toBe(false);

    const strip = container.querySelector(".tabbar");
    // The strip's own surface still drags; only its tabs must not.
    expect(dragsFrom(strip)).toBe(true);

    const toggle = container.querySelector(".tb-left > button");
    expect(toggle).not.toBeNull();
    expect(dragsFrom(toggle)).toBe(false);
  });

  it("marks nothing inside the deep cluster with a bare region", () => {
    // A bare region returns false for a press on any descendant, so one nested inside
    // the cluster would silently re-break the logo and the name.
    const { container } = renderTitleBar();
    const left = container.querySelector(".tb-left");
    const marked = Array.from(left?.querySelectorAll("[data-tauri-drag-region]") ?? []);
    for (const el of marked) {
      expect(el.getAttribute("data-tauri-drag-region")).toBe("deep");
    }
  });

  it("keeps the header itself out of the drag regions", () => {
    const { container } = renderTitleBar();
    const header = container.querySelector("header.titlebar");
    expect(header?.hasAttribute("data-tauri-drag-region")).toBe(false);
    const strip = container.querySelector(".tabbar");
    expect(strip?.getAttribute("data-tauri-drag-region")).not.toBe("deep");
  });
});
