/** A tool result's own boolean `success`, when it is a JSON object that declares one. */

import { asJsonRecord, tryParseJson } from "./parse-json.js";

export function structuredToolSuccess(content: string): boolean | undefined {
  const raw = content.trimStart();
  if (!raw.startsWith("{")) return undefined;
  const parsed = tryParseJson(raw);
  const record = parsed.ok ? asJsonRecord(parsed.value) : undefined;
  return typeof record?.success === "boolean" ? record.success : undefined;
}
