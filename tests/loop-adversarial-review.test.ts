/** The post-turn reviewer is a same-turn continuation: a failed verdict appends
 *  fix instructions as a synthetic user message, never as a second user turn. */

import { describe, expect, it } from "vitest";
import { CacheFirstLoop, type LoopEvent } from "../src/loop.js";
import type { PostTurnReviewContext, PostTurnReviewResult } from "../src/loop/types.js";
import { ImmutablePrefix } from "../src/memory/runtime.js";
import { makeFakeClient } from "./support/fake-client.js";

function buildLoop(
  responses: Array<{ content?: string }>,
  review: (ctx: PostTurnReviewContext) => Promise<PostTurnReviewResult | null>,
) {
  const fake = makeFakeClient(responses);
  const loop = new CacheFirstLoop({
    client: fake.client,
    prefix: new ImmutablePrefix({ system: "System" }),
    model: "deepseek-chat",
    stream: false,
    postTurnReview: review,
  });
  return { loop, captured: fake.captured };
}

async function runTurn(loop: CacheFirstLoop, text: string): Promise<LoopEvent[]> {
  const events: LoopEvent[] = [];
  for await (const event of loop.step(text)) events.push(event);
  return events;
}

function card(round: number, output: string) {
  return {
    callId: `review-1-${round}`,
    toolName: "spawn_subagent",
    args: JSON.stringify({ task: `review task ${round}` }),
    output,
  };
}

describe("post-turn review", () => {
  it("rejects, hands fix instructions back, and continues the same turn", async () => {
    const contexts: PostTurnReviewContext[] = [];
    const { loop, captured } = buildLoop(
      [{ content: "initial answer" }, { content: "fixed answer" }],
      async (ctx) => {
        contexts.push(ctx);
        if (ctx.round === 1) {
          return {
            ok: false,
            retry: true,
            instructions: "Fix the missing test.",
            card: card(1, '{"success":false,"error":"missing test"}'),
          };
        }
        return {
          ok: true,
          card: card(2, '{"success":true,"output":"verified"}'),
        };
      },
    );

    const events = await runTurn(loop, "please fix the thing");

    expect(contexts.map((ctx) => ctx.round)).toEqual([1, 2]);
    expect(contexts.map((ctx) => ctx.task)).toEqual([
      "please fix the thing",
      "please fix the thing",
    ]);
    expect(contexts.map((ctx) => ctx.answer)).toEqual(["initial answer", "fixed answer"]);
    expect(contexts.every((ctx) => ctx.turn === 1)).toBe(true);

    // The repair prompt reaches the model as a user message, marked synthetic in the
    // transcript so it can never count as a user turn or render as a prompt bubble.
    const repair = loop.log.entries.find((message) => message.synthetic === true);
    expect(repair?.role).toBe("user");
    expect(String(repair?.content)).toContain("Fix the missing test.");
    const secondRequest = captured[1]?.messages ?? [];
    expect(
      secondRequest.some(
        (message) =>
          message.role === "user" && String(message.content).includes("Fix the missing test."),
      ),
    ).toBe(true);

    // Both review cards survive as real tool call/result pairs, so a reload renders
    // the same subagent cards the live event stream produced.
    const calls = loop.log.entries.filter(
      (message) => message.role === "assistant" && message.tool_calls?.length,
    );
    expect(calls).toHaveLength(2);
    expect(calls.map((message) => message.tool_calls?.[0]?.function.name)).toEqual([
      "spawn_subagent",
      "spawn_subagent",
    ]);
    expect(calls.map((message) => message.tool_calls?.[0]?.id)).toEqual([
      "review-1-1",
      "review-1-2",
    ]);
    const results = loop.log.entries.filter((message) => message.role === "tool");
    expect(results.map((message) => message.tool_call_id)).toEqual(["review-1-1", "review-1-2"]);

    // One turn, two answers: the fix pass did not start a new user turn.
    const finals = events.filter((event) => event.role === "assistant_final");
    expect(finals.map((event) => event.content)).toEqual(["initial answer", "fixed answer"]);
    expect(finals.every((event) => event.turn === 1)).toBe(true);
    expect(events.at(-1)?.role).toBe("done");
    expect(events.at(-1)?.content).toBe("fixed answer");
  });

  it("stops when the reviewer withholds retry, even though it failed", async () => {
    let calls = 0;
    const { loop } = buildLoop([{ content: "final answer" }], async () => {
      calls += 1;
      return {
        ok: false,
        retry: false,
        instructions: "This must not be sent.",
        card: card(1, '{"success":false,"error":"missing test"}'),
      };
    });

    const events = await runTurn(loop, "do the task");

    expect(calls).toBe(1);
    expect(
      loop.log.entries.some((message) => String(message.content).includes("must not be sent")),
    ).toBe(false);
    expect(events.filter((event) => event.role === "assistant_final")).toHaveLength(1);
    expect(events.at(-1)?.role).toBe("done");
  });

  it("leaves the turn untouched when the host runs no review", async () => {
    const { loop } = buildLoop([{ content: "plain answer" }], async () => null);

    const events = await runTurn(loop, "just answer");

    expect(events.filter((event) => event.role === "assistant_final")).toHaveLength(1);
    expect(loop.log.entries.some((message) => message.role === "tool")).toBe(false);
    expect(events.at(-1)?.content).toBe("plain answer");
  });
});
