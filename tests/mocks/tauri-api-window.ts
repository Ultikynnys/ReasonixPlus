import { vi } from "vitest";

/** The window surface the frontend touches, stubbed for jsdom. */
export function windowStub() {
  return {
    setTitle: vi.fn(),
    onCloseRequested: vi.fn(),
    isMaximized: vi.fn(async () => false),
    maximize: vi.fn(async () => {}),
    unmaximize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    startDragging: vi.fn(async () => {}),
    listen: vi.fn(async () => () => {}),
    onResized: vi.fn(async () => () => {}),
  };
}

export const getCurrentWindow = vi.fn(() => windowStub());
