// Layout contracts that jsdom cannot check are pinned by asserting on the real
// stylesheet: read `desktop/src/styles.css` and match a rule's declarations.
// Shared by the MCP / models / composer / card-head layout tests.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Source text of a repo file. Tests run from the repo root, which a jsdom
 *  environment keeps where its module URL does not resolve to the repo. */
export function sourceFile(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), "utf8");
}

export const stylesCss = sourceFile("desktop/src/styles.css");

/** Declarations of the first rule whose selector list holds exactly `selector`. */
export function cssRule(selector: string, css: string = stylesCss): string {
  return cssRules(selector, css)[0] ?? "";
}

/** Every rule whose selector list holds exactly `selector`, in source order: an
 *  element's declarations can be split over a shared block plus its own. */
export function cssRules(selector: string, css: string = stylesCss): string[] {
  // Comment text would otherwise be read as part of the next rule's selector.
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: string[] = [];
  for (const rule of bare.matchAll(/^([^{}]+)\{([^}]*)\}/gm)) {
    const selectors = (rule[1] ?? "").split(",").map((s) => s.trim());
    if (selectors.includes(selector)) found.push(rule[2] ?? "");
  }
  return found;
}
