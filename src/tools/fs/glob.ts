import { promises as fs } from "node:fs";
import { relativeDisplayPath as displayRel } from "@reasonix/core-utils/path-utils";
import picomatch from "picomatch";
import { walkDir } from "./walk.js";

export interface GlobContext {
  rootDir: string;
  skipDirNames: ReadonlySet<string>;
  /** Cap on total result bytes, derived from the caller's token budget. */
  maxListBytes?: number;
}

export async function globFiles(
  ctx: GlobContext,
  startAbs: string,
  args: {
    pattern: string;
    sort_by?: "mtime" | "name";
    include_deps?: boolean;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  const includeDeps = args.include_deps === true;
  const sortBy = args.sort_by ?? "mtime";
  const limit = Math.max(1, Math.min(1000, Math.floor(args.limit ?? 200)));
  const isMatch = picomatch(args.pattern, { dot: true, nocase: true });

  const hits: { rel: string; mtimeMs: number }[] = [];
  await walkDir(
    startAbs,
    {
      includeDeps,
      skipDirNames: ctx.skipDirNames,
      signal: args.signal,
      label: "glob",
    },
    async (entry) => {
      if (!entry.dirent.isFile() && !entry.dirent.isSymbolicLink()) return true;
      const rel = displayRel(ctx.rootDir, entry.full);
      if (!isMatch(rel)) return true;
      let mtimeMs = 0;
      if (sortBy === "mtime") {
        try {
          const st = await fs.stat(entry.full);
          mtimeMs = st.mtimeMs;
        } catch {
          return true;
        }
      }
      hits.push({ rel, mtimeMs });
      return true;
    },
  );

  if (hits.length === 0) return "(no matches)";
  if (sortBy === "mtime") hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  else hits.sort((a, b) => a.rel.localeCompare(b.rel));

  const shown = hits.slice(0, limit);
  const maxBytes = ctx.maxListBytes ?? Number.MAX_SAFE_INTEGER;
  const lines: string[] = [];
  let bytes = 0;
  for (const hit of shown) {
    if (bytes + hit.rel.length + 1 > maxBytes) break;
    lines.push(hit.rel);
    bytes += hit.rel.length + 1;
  }
  const remaining = hits.length - lines.length;
  if (remaining > 0) {
    const reason =
      hits.length > limit && lines.length === limit
        ? "refine pattern or raise limit (max 1000)"
        : "refine pattern or narrow the path";
    lines.push(`[… ${remaining} more matches: ${reason} …]`);
  }
  return lines.join("\n");
}
