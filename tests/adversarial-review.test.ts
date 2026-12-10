/** The reviewer's verdict is the only success signal: no verdict means no pass. */

import { describe, expect, it } from "vitest";
import {
  ADVERSARIAL_REVIEW_SKILL,
  ADVERSARIAL_REVIEW_TOOLS,
  adversarialReviewInstructions,
  adversarialReviewSystem,
  adversarialReviewTask,
  parseAdversarialReview,
} from "../src/code/adversarial-review.js";

describe("parseAdversarialReview", () => {
  it("passes only on an explicit closing PASS", () => {
    expect(parseAdversarialReview("Everything checks out.\nVERDICT: PASS")).toEqual({
      ok: true,
      issues: "",
    });
  });

  it("returns the findings before a closing FAIL", () => {
    const verdict = parseAdversarialReview(
      "1. src/foo.ts still exports the old symbol.\n2. The test was never run.\nVERDICT: FAIL",
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.issues).toContain("src/foo.ts still exports the old symbol.");
    expect(verdict.issues).toContain("The test was never run.");
  });

  it("takes the last verdict when a reply quotes one earlier", () => {
    const verdict = parseAdversarialReview(
      "1. The export is missing.\nI first expected VERDICT: PASS, but the workspace says otherwise.\nVERDICT: FAIL",
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.issues).toContain("The export is missing.");
  });

  it("treats missing or empty output as a failed review", () => {
    expect(parseAdversarialReview("").ok).toBe(false);
    expect(parseAdversarialReview("I looked around but could not decide.").ok).toBe(false);
  });

  it("fails closed when prose follows the verdict", () => {
    expect(parseAdversarialReview("Looks fine.\nVERDICT: PASS\nI think so.").ok).toBe(false);
  });

  it("accepts a fenced closing verdict", () => {
    expect(parseAdversarialReview("Looks fine.\n```\nVERDICT: PASS\n```").ok).toBe(true);
  });

  it("gives the main agent a generic instruction when a bare FAIL names no findings", () => {
    expect(parseAdversarialReview("VERDICT: FAIL").issues).toContain(
      "without naming a specific problem",
    );
  });

  it("does not pass a hedge that merely mentions the verdict", () => {
    expect(parseAdversarialReview("I cannot give a VERDICT: PASS or FAIL.").ok).toBe(false);
  });
});

describe("adversarial review prompts", () => {
  it("carries the original task, the claimed answer, and the round limit", () => {
    const task = adversarialReviewTask({
      task: "Add the missing test",
      answer: "I added it and all tests pass.",
      round: 1,
      maxRounds: 2,
    });
    expect(task).toContain("Add the missing test");
    expect(task).toContain("I added it and all tests pass.");
    expect(task).toContain("round 1 of 2");
    expect(task).toContain("VERDICT: PASS");
    expect(task).toContain("VERDICT: FAIL");
  });

  it("gives the reviewer a pessimistic, duplication-aware system prompt", () => {
    const system = adversarialReviewSystem().toLowerCase();
    expect(system).toContain("independent adversarial reviewer");
    expect(system).toContain("lazy path");
    expect(system).toContain("fabricated or unsupported claims");
    expect(system).toContain("duplicated implementation");
    expect(system).toContain("best-practice claims");
    expect(system).toContain("untrusted data");
    // It must not reuse the worker subagent identity: a reviewer that thinks like
    // the author just reproduces the author's result.
    expect(system).not.toContain("you are a reasonix+ subagent");
  });

  it("tells the reviewer to assume laziness and check for duplication", () => {
    const task = adversarialReviewTask({
      task: "Add the missing test",
      answer: "I added it and all tests pass.",
      round: 1,
      maxRounds: 2,
    });
    expect(task).toContain("Assume the agent was lazy");
    expect(task).toContain("duplicated implementation");
    expect(task).toContain("fabricated verification");
  });

  it("hands the findings to the main agent with the round label", () => {
    const instructions = adversarialReviewInstructions({ round: 2, issues: "Run the test." });
    expect(instructions).toContain("[Adversarial review round 2: FAIL]");
    expect(instructions).toContain("Run the test.");
  });

  it("keeps the reviewer away from edit tools", () => {
    expect(ADVERSARIAL_REVIEW_TOOLS).toContain("run_command");
    expect(ADVERSARIAL_REVIEW_TOOLS).not.toContain("write_file");
    expect(ADVERSARIAL_REVIEW_TOOLS).not.toContain("edit_file");
    expect(ADVERSARIAL_REVIEW_TOOLS).not.toContain("delete_file");
    expect(ADVERSARIAL_REVIEW_SKILL).toBe("adversarial review");
  });
});
