import { describe, expect, it } from "vitest";
import { cssRules } from "../../../tests/support/css.js";

/** Every rule that targets the element, so a shared block and its own corner count. */
const geometry = (selector: string) => cssRules(selector).join("\n");

describe("composer attachment chip controls", () => {
  it("puts reveal and remove in opposite corners of one identical button box", () => {
    // Both float over the thumbnail, so they must share the button box and differ only
    // in the corner: one corner would stack them on top of each other.
    const reveal = geometry(".composer-image-reveal");
    const remove = geometry(".composer-image-remove");
    for (const rule of [remove, reveal]) {
      expect(rule).toMatch(/position:\s*absolute/);
      expect(rule).toMatch(/top:\s*-6px/);
      expect(rule).toMatch(/width:\s*18px/);
      expect(rule).toMatch(/height:\s*18px/);
    }
    expect(remove).toMatch(/right:\s*-6px/);
    expect(remove).not.toMatch(/left:/);
    expect(reveal).toMatch(/left:\s*-6px/);
    expect(reveal).not.toMatch(/right:/);
  });
});
