import type { OutputFilterResult } from "../output-filter.js";

const HEADINGS: Readonly<Record<string, string>> = {
  "Changes to be committed:": "staged",
  "Changes not staged for commit:": "unstaged",
  "Untracked files:": "untracked",
  "Unmerged paths:": "conflicts",
};

const MAX_PATHS_PER_GROUP = 50;

export function filterGitStatus(raw: string): OutputFilterResult {
  const clean = raw.trim();
  if (!clean)
    return { commandFamily: "git-status", mode: "passthrough", output: raw, omitted: false };
  if (/^(?:##|[ MADRCU?!]{2}\s)/m.test(clean)) {
    return { commandFamily: "git-status", mode: "passthrough", output: raw, omitted: false };
  }
  const branch = clean.match(/^On branch (.+)$/m)?.[1];
  const grouped: Record<string, string[]> = {
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
  };
  let active: string | null = null;
  for (const line of clean.split(/\r?\n/)) {
    const key = line.trim();
    const heading = Object.hasOwn(HEADINGS, key) ? HEADINGS[key] : undefined;
    if (heading) {
      active = heading;
      continue;
    }
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      active = null;
      continue;
    }
    if (!active) continue;
    const entry = line.trim();
    if (entry.startsWith("(")) continue;
    if (active === "untracked" || /^[^:]+:\s+\S+/.test(entry)) grouped[active]!.push(entry);
  }

  const lines: string[] = [branch ? `branch ${branch}` : "git status"];
  for (const [name, entries] of Object.entries(grouped)) {
    if (entries.length === 0) continue;
    lines.push(`${name}:`);
    for (const entry of entries.slice(0, MAX_PATHS_PER_GROUP)) lines.push(`  ${entry}`);
    if (entries.length > MAX_PATHS_PER_GROUP) {
      lines.push(`  [... ${entries.length - MAX_PATHS_PER_GROUP} more paths omitted ...]`);
    }
  }
  const inProgress = clean.match(
    /^(?:You are currently|All conflicts fixed but you are still|interactive rebase in progress).+$/m,
  );
  if (inProgress) lines.push(inProgress[0]);
  if (lines.length === 1) {
    if (/nothing to commit, working tree clean/i.test(clean)) lines.push("clean");
    else {
      return {
        commandFamily: "git-status",
        mode: "degraded",
        output: raw,
        warning: "git status shape not recognized; raw output preserved",
        omitted: false,
      };
    }
  }
  const output = lines.join("\n");
  if (output.length >= clean.length) {
    return { commandFamily: "git-status", mode: "passthrough", output: raw, omitted: false };
  }
  return { commandFamily: "git-status", mode: "filtered", output, omitted: true };
}
