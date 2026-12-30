import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));

import { freshFileSrc } from "./asset-url";

describe("freshFileSrc", () => {
  it("tags every load so a rewritten file bypasses the asset cache", () => {
    const first = freshFileSrc("/repo/shots/screen.png");
    const second = freshFileSrc("/repo/shots/screen.png");

    expect(first).toMatch(/^asset:\/\/localhost\/%2Frepo%2Fshots%2Fscreen\.png\?v=/);
    expect(second).toMatch(/^asset:\/\/localhost\/%2Frepo%2Fshots%2Fscreen\.png\?v=/);
    expect(second).not.toBe(first);
  });

  it("appends the caller's stage tag to the version", () => {
    expect(freshFileSrc("/repo/shots/screen.png", "settled")).toMatch(
      /\?v=[a-z0-9]+-[a-z0-9]+-settled$/,
    );
  });
});
