import { useSyncExternalStore } from "react";
import { THEME, type Theme } from "./theme";

/** One theme watcher for the whole app: every themed surface reads this store
 *  instead of mounting its own MutationObserver on <html>. */
const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;

function currentThemeMode(): Theme {
  return document.documentElement.dataset.theme === THEME.LIGHT ? THEME.LIGHT : THEME.DARK;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (observer === null && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && observer !== null) {
      observer.disconnect();
      observer = null;
    }
  };
}

/** The mode the app is showing, re-read whenever a tab's theme changes. */
export function useThemeMode(): Theme {
  return useSyncExternalStore(subscribe, currentThemeMode, currentThemeMode);
}
