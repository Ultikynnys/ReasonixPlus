import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Jimp } from "jimp";
import { describe, expect, it } from "vitest";
import { CacheFirstLoop } from "../src/loop.js";
import { ImmutablePrefix } from "../src/memory/runtime.js";
import { ToolRegistry } from "../src/tools.js";
import { registerSeeImageTool } from "../src/tools/see-image.js";
import { hasClockStamp, withoutClockStamp } from "./support/clock-stamp.js";
import { makeFakeClient } from "./support/fake-client.js";

const DATA_URL = "data:image/png;base64,iVBORw0KGgo=";

/** Image parts the model would see in one captured request. */
function imageParts(messages: readonly { content: unknown }[]): number {
  let total = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if ((part as { type?: string }).type === "image_url") total++;
    }
  }
  return total;
}

async function consume(loop: CacheFirstLoop, text: string, images?: string[]): Promise<void> {
  for await (const ev of loop.step(text, images)) {
    if (ev.role === "done") break;
  }
}

describe("CacheFirstLoop — image attachments (OpenAI vision parts)", () => {
  it("builds OpenAI content parts when images are attached", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    await consume(loop, "what does this show?", [DATA_URL]);

    const userMsg = captured[0]!.messages.find((m) => m.role === "user");
    expect(withoutClockStamp(userMsg?.content)).toEqual([
      { type: "text", text: "what does this show?" },
      { type: "image_url", image_url: { url: DATA_URL, detail: "low" } },
    ]);
  });

  it("sends only as many images as the loop's keepImages allows", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }, { content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
      keepImages: 1,
    });
    await consume(loop, "first", [DATA_URL]);
    await consume(loop, "second", [DATA_URL]);

    // Both turns stay in the log, but the request carries one image: the second
    // is the newest, so the first is dropped from what the provider is billed.
    expect(imageParts(captured[1]!.messages)).toBe(1);
  });

  it("keeps plain string content when no images are attached (prefix-cache stable)", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    await consume(loop, "hello");

    const userMsg = captured[0]!.messages.find((m) => m.role === "user");
    // Still one plain string, so the prefix keeps its shape turn to turn.
    expect(typeof userMsg?.content).toBe("string");
    expect(hasClockStamp(userMsg?.content)).toBe(true);
    expect(withoutClockStamp(userMsg?.content)).toBe("hello");
  });

  it("allows an image-only message with empty text", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    await consume(loop, "", [DATA_URL]);

    const userMsg = captured[0]!.messages.find((m) => m.role === "user");
    expect(withoutClockStamp(userMsg?.content)).toEqual([
      { type: "image_url", image_url: { url: DATA_URL, detail: "low" } },
    ]);
  });

  it("surfaces attached image file paths so the agent can open/modify them", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    await consume(loop, "edit this image", [{ url: DATA_URL, path: "C:\\assets\\logo.png" }]);

    const userMsg = captured[0]!.messages.find((m) => m.role === "user");
    const parts = userMsg?.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    // The file path is surfaced as text so the agent knows where to open/modify it.
    expect(parts.some((p) => p.type === "text" && p.text?.includes("C:\\assets\\logo.png"))).toBe(
      true,
    );
    // The pixels are still attached for the vision model.
    expect(parts.some((p) => p.type === "image_url" && p.image_url?.url === DATA_URL)).toBe(true);
  });

  it("forwards the turn's attached images into tool dispatch (see_image)", async () => {
    const { client, captured } = makeFakeClient([
      {
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "see_image", arguments: "{}" },
          },
        ],
      },
      { content: "ok" },
    ]);
    const tools = new ToolRegistry();
    registerSeeImageTool(tools);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
      tools,
    });
    await consume(loop, "what does this show?", [DATA_URL]);

    const toolMsg = captured[1]!.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("1 image(s) attached to the current turn");
    expect(toolMsg?.content).toContain("visible to you directly");
  });

  it("refuses see_image for a text-only model without delivering pixels", async () => {
    const root = mkdtempSync(join(tmpdir(), "see-image-text-only-"));
    try {
      const bytes = await new Jimp({ width: 4, height: 4, color: 0x00ff00ff }).getBuffer(
        "image/png",
      );
      writeFileSync(join(root, "sprite.png"), bytes);
      const { client, captured } = makeFakeClient([
        {
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "see_image", arguments: JSON.stringify({ path: "sprite.png" }) },
            },
          ],
        },
        { content: "ok" },
      ]);
      const tools = new ToolRegistry();
      registerSeeImageTool(tools, { rootDir: root });
      const loop = new CacheFirstLoop({
        client,
        prefix: new ImmutablePrefix({ system: "be brief" }),
        stream: false,
        tools,
        model: "glm-5.3",
        acceptsImages: () => false,
        hookCwd: root,
      });
      await consume(loop, "describe this");

      const messages = captured[1]!.messages;
      const toolMsg = messages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toContain("glm-5.3");
      expect(toolMsg?.content).toContain("cannot receive images");
      expect(messages.some((m) => m.role === "user" && Array.isArray(m.content))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("delivers a see_image path call's pixels to the model on a USER message", async () => {
    const root = mkdtempSync(join(tmpdir(), "see-image-loop-"));
    try {
      const bytes = await new Jimp({ width: 4, height: 4, color: 0x00ff00ff }).getBuffer(
        "image/png",
      );
      writeFileSync(join(root, "sprite.png"), bytes);
      const { client, captured } = makeFakeClient([
        {
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "see_image", arguments: JSON.stringify({ path: "sprite.png" }) },
            },
          ],
        },
        { content: "ok" },
      ]);
      const tools = new ToolRegistry();
      registerSeeImageTool(tools, { rootDir: root });
      const loop = new CacheFirstLoop({
        client,
        prefix: new ImmutablePrefix({ system: "be brief" }),
        stream: false,
        tools,
        hookCwd: root,
      });
      await consume(loop, "describe this");

      const messages = captured[1]!.messages;
      // The tool result stays a string (text summary) so pairing holds.
      const toolMsg = messages.find((m) => m.role === "tool");
      expect(typeof toolMsg?.content).toBe("string");
      // A follow-up USER message carries the image_url part so the vision model
      // actually receives the pixels (Ollama ignores images on tool messages).
      const imgUserMsg = messages.find((m) => m.role === "user" && Array.isArray(m.content));
      const parts = imgUserMsg?.content as Array<{ type: string; image_url?: { url: string } }>;
      expect(Array.isArray(parts)).toBe(true);
      const image = parts.find((p) => p.type === "image_url");
      // Opaque pixels are re-encoded to JPEG for a smaller request payload.
      expect(image?.image_url?.url?.startsWith("data:image/jpeg;base64,")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prunes image parts older than the retention window at send time, keeping the log intact", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    const img = (n: string) => `data:image/png;base64,${n}`;
    // 6 turns, one image each: the window keeps only the newest 4 in requests.
    for (let i = 1; i <= 6; i++) {
      await consume(loop, `turn ${i}`, [img(`IMG-${i}`)]);
    }
    const lastReq = captured.at(-1)!;
    const sentImages = lastReq.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((p) => p.type === "image_url");
    expect(sentImages).toHaveLength(4);
    expect(sentImages.map((p) => (p as { image_url: { url: string } }).image_url.url)).toEqual([
      img("IMG-3"),
      img("IMG-4"),
      img("IMG-5"),
      img("IMG-6"),
    ]);
    // Older images became placeholder text, not silent drops.
    const notes = lastReq.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((p) => p.type === "text" && /image pruned/.test(p.text ?? ""));
    expect(notes.length).toBeGreaterThanOrEqual(2);
  });

  it("builds MiMo audio/video content parts by attachment kind", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    await consume(loop, "describe these", [
      { url: "data:audio/wav;base64,AAAA", path: "clip.wav", kind: "audio" },
      { url: "data:video/mp4;base64,BBBB", path: "clip.mp4", kind: "video" },
    ]);

    const userMsg = captured[0]!.messages.find((m) => m.role === "user");
    expect(withoutClockStamp(userMsg?.content)).toEqual([
      { type: "text", text: "describe these" },
      {
        type: "text",
        text: "Attached file(s) — you can open and modify these with your file tools:\n- clip.wav\n- clip.mp4",
      },
      { type: "input_audio", input_audio: { data: "data:audio/wav;base64,AAAA" } },
      {
        type: "video_url",
        video_url: { url: "data:video/mp4;base64,BBBB" },
        fps: 2,
        media_resolution: "default",
      },
    ]);
  });

  it("applies MiMo video defaults (fps 2 / default) and honors per-attachment overrides", async () => {
    const { client, captured } = makeFakeClient([{ content: "ok" }]);
    const loop = new CacheFirstLoop({
      client,
      prefix: new ImmutablePrefix({ system: "be brief" }),
      stream: false,
    });
    await consume(loop, "watch", [
      { url: "data:video/mp4;base64,AAAA", kind: "video" },
      { url: "data:video/mp4;base64,BBBB", kind: "video", fps: 5, mediaResolution: "max" },
    ]);

    const userMsg = captured[0]!.messages.find((m) => m.role === "user");
    expect(withoutClockStamp(userMsg?.content)).toEqual([
      { type: "text", text: "watch" },
      {
        type: "video_url",
        video_url: { url: "data:video/mp4;base64,AAAA" },
        fps: 2,
        media_resolution: "default",
      },
      {
        type: "video_url",
        video_url: { url: "data:video/mp4;base64,BBBB" },
        fps: 5,
        media_resolution: "max",
      },
    ]);
  });
});
