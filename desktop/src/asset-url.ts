import { convertFileSrc } from "@tauri-apps/api/core";

let loadSeq = 0;

/** The asset protocol URL is keyed by path alone, so a webview reuses its cached
 *  response after that file is rewritten on disk. Each call gets a unique query
 *  tag; the protocol handler ignores it and reads the current bytes. */
export function freshFileSrc(path: string, tag?: string): string {
  loadSeq += 1;
  const stamp = `${Date.now().toString(36)}-${loadSeq.toString(36)}`;
  const suffix = tag ? `-${encodeURIComponent(tag)}` : "";
  return `${convertFileSrc(path)}?v=${stamp}${suffix}`;
}
