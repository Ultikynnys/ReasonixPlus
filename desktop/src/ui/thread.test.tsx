// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  convertFileSrc: (path: string) => `http://asset.localhost/${encodeURIComponent(path)}`,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn().mockResolvedValue("C:/downloads/output.bin"),
}));

vi.mock("./cards", () => ({
  AssistantText: () => null,
  PlanCardView: () => null,
  ShellCard: () => null,
  ToolCard: () => null,
  ReasoningCard: () => null,
  DiffCard: () => null,
  SubagentCard: () => null,
  WarningCard: () => null,
  PreText: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  isSubagentTool: () => false,
  subagentCallDetails: () => ({ instruction: "", skillName: "" }),
  extractSubagentResultMeta: () => ({}),
  parseEditResult: () => [],
}));

import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { AssistantSegment } from "../App";
import { ApprovalCard, TaskCard, type TaskStepView } from "./extra-cards";
import {
  ActivePlanTaskCard,
  AssistantMsg,
  CheckpointApprovalCard,
  ChoiceApprovalCard,
  ConfirmApprovalCard,
  PathAccessApprovalCard,
  PlanApprovalCard,
  RevisionApprovalCard,
  findBackgroundJob,
  parseBackgroundJobId,
  parseSubmittedPlan,
} from "./thread";

function makeShellPrompt(command: string): import("@reasonix/core-utils").ApprovalPrompt {
  return {
    id: 1,
    kind: "shell",
    tone: "warn",
    title: "Run command",
    subtitle: command,
    preview: command,
    meta: {},
    actions: [
      { id: "run_once", label: "Run once", kind: "allow_once" },
      {
        id: "allow_workspace",
        label: "Add to workspace rules",
        kind: "allow_always",
        scope: "workspace",
      },
      { id: "allow_global", label: "Add to global rules", kind: "allow_always", scope: "global" },
      {
        id: "deny",
        label: "Deny",
        kind: "reject",
        secondaryInput: { hint: "Reason", required: false },
      },
    ],
    data: { prefix: command.split(" ")[0] ?? "" },
  };
}

function makePathPrompt(
  path: string,
  intent: "read" | "write",
): import("@reasonix/core-utils").ApprovalPrompt {
  return {
    id: 2,
    kind: "path",
    tone: "warn",
    title: `Access path — ${intent}`,
    subtitle: path,
    preview: `read_file → ${path}`,
    meta: { sandboxRoot: "/workspace" },
    actions: [
      {
        id: "run_once",
        label: intent === "write" ? "Allow write" : "Allow read",
        kind: "allow_once",
      },
      {
        id: "allow_workspace",
        label: "Add to workspace rules",
        kind: "allow_always",
        scope: "workspace",
      },
      { id: "allow_global", label: "Add to global rules", kind: "allow_always", scope: "global" },
      {
        id: "deny",
        label: "Deny",
        kind: "reject",
        secondaryInput: { hint: "Reason", required: false },
      },
    ],
    data: { prefix: "/workspace", intent },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ConfirmApprovalCard — ApprovalPrompt rendering", () => {
  it("renders immutable Outlook send details without an always-allow action", () => {
    const prompt: import("@reasonix/core-utils").ApprovalPrompt = {
      id: 3,
      kind: "email",
      tone: "error",
      title: "Confirm Outlook email send",
      subtitle: "sender@outlook.com → recipient@example.com",
      preview: "Complete application body",
      meta: {
        From: "sender@outlook.com",
        To: "recipient@example.com",
        Cc: "copy@example.com",
        Bcc: "hidden@example.com",
        Subject: "Application",
        Attachments: "CV.pdf",
      },
      actions: [
        { id: "run_once", label: "Send this email", kind: "allow_once" },
        { id: "deny", label: "Cancel send", kind: "reject" },
      ],
    };
    const { container } = render(
      <ConfirmApprovalCard prompt={prompt} onAllow={() => {}} onDeny={() => {}} />,
    );
    expect(container.textContent).toContain("From: sender@outlook.com");
    expect(container.textContent).toContain("To: recipient@example.com");
    expect(container.textContent).toContain("Bcc: hidden@example.com");
    expect(container.textContent).toContain("Subject: Application");
    expect(container.textContent).toContain("Complete application body");
    expect(container.textContent).toContain("Attachments: CV.pdf");
    expect(screen.getByRole("button", { name: "Send this email" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel send" })).toBeTruthy();
    expect(screen.queryByText(/Always allow/)).toBeNull();
  });

  it("renders title, subtitle, and action buttons from prompt", () => {
    const { container } = render(
      <ConfirmApprovalCard
        prompt={makeShellPrompt("git status")}
        onAllow={() => {}}
        onAddWorkspaceRule={() => {}}
        onAddGlobalRule={() => {}}
        onDeny={() => {}}
      />,
    );
    expect(container.querySelector(".card-head .name")?.textContent).toBe("Run command");
    expect(container.querySelector(".card-head .meta")?.textContent).toBe("git status");
    expect(screen.getByRole("button", { name: "Run once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to workspace rules" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to global rules" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("fires onAllow when primary button is clicked", () => {
    const onAllow = vi.fn();
    render(
      <ConfirmApprovalCard
        prompt={makeShellPrompt("echo hi")}
        onAllow={onAllow}
        onAddWorkspaceRule={() => {}}
        onAddGlobalRule={() => {}}
        onDeny={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run once" }));
    expect(onAllow).toHaveBeenCalledTimes(1);
  });

  it("fires the workspace-rule handler when the tertiary button is clicked", () => {
    const onAddWorkspaceRule = vi.fn();
    render(
      <ConfirmApprovalCard
        prompt={makeShellPrompt("npm test")}
        onAllow={() => {}}
        onAddWorkspaceRule={onAddWorkspaceRule}
        onAddGlobalRule={() => {}}
        onDeny={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add to workspace rules" }));
    expect(onAddWorkspaceRule).toHaveBeenCalledTimes(1);
  });

  it("hides a scope's add-rule button when the prompt already covers it", () => {
    const base = makeShellPrompt("npm test");
    render(
      <ConfirmApprovalCard
        prompt={{ ...base, actions: base.actions.filter((a) => a.scope !== "workspace") }}
        onAllow={() => {}}
        onAddWorkspaceRule={() => {}}
        onAddGlobalRule={() => {}}
        onDeny={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "Add to workspace rules" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add to global rules" })).toBeTruthy();
  });

  it("fires onDeny when secondary button is clicked", () => {
    const onDeny = vi.fn();
    render(
      <ConfirmApprovalCard
        prompt={makeShellPrompt("rm -rf /")}
        onAllow={() => {}}
        onAddWorkspaceRule={() => {}}
        onAddGlobalRule={() => {}}
        onDeny={onDeny}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onDeny).toHaveBeenCalledTimes(1);
  });
});

describe("PathAccessApprovalCard — ApprovalPrompt rendering", () => {
  it("renders title, subtitle, and action buttons from prompt", () => {
    const { container } = render(
      <PathAccessApprovalCard
        prompt={makePathPrompt("/etc/passwd", "read")}
        onAllow={() => {}}
        onAddWorkspaceRule={() => {}}
        onAddGlobalRule={() => {}}
        onDeny={() => {}}
      />,
    );
    expect(container.querySelector(".card-head .name")?.textContent).toBe("Access path — read");
    expect(container.querySelector(".card-head .meta")?.textContent).toBe("/etc/passwd");
    expect(screen.getByRole("button", { name: "Allow read" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("fires the global-rule handler for path access", () => {
    const onAddGlobalRule = vi.fn();
    render(
      <PathAccessApprovalCard
        prompt={makePathPrompt("/tmp", "write")}
        onAllow={() => {}}
        onAddWorkspaceRule={() => {}}
        onAddGlobalRule={onAddGlobalRule}
        onDeny={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add to global rules" }));
    expect(onAddGlobalRule).toHaveBeenCalledTimes(1);
  });
});

describe("ApprovalCard collapse", () => {
  it("hides the fancy card body while preserving its header and metadata", () => {
    render(
      <ApprovalCard
        kind="plan"
        title="Start plan"
        meta="plan approved"
        body={<div>formatted plan steps</div>}
      />,
    );
    const header = screen.getByRole("button");
    expect(screen.getByText("formatted plan steps")).toBeTruthy();
    fireEvent.click(header);
    expect(screen.queryByText("formatted plan steps")).toBeNull();
    expect(screen.getByText("plan approved")).toBeTruthy();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(header);
    expect(screen.getByText("formatted plan steps")).toBeTruthy();
  });
});

describe("structured result card parsing", () => {
  it("preserves submitted plan structure after approval", () => {
    const plan = parseSubmittedPlan(
      JSON.stringify({
        plan: "Implement the fix",
        summary: "UI hardening",
        steps: [{ id: "s1", title: "Update card", action: "Edit the renderer", risk: "low" }],
      }),
    );
    expect(plan).toEqual({
      plan: "Implement the fix",
      summary: "UI hardening",
      steps: [{ id: "s1", title: "Update card", action: "Edit the renderer", risk: "low" }],
    });
    expect(parseSubmittedPlan("plan approved")).toBeUndefined();
  });
});

describe("background job card correlation", () => {
  function job(over: Partial<import("../protocol").JobInfo>): import("../protocol").JobInfo {
    return {
      id: 1,
      tabId: "t1",
      sessionLabel: "session",
      command: "curl -o out.bin https://example.com/big.bin",
      pid: 100,
      running: true,
      exitCode: null,
      startedAt: 0,
      outputTail: "",
      ...over,
    };
  }

  it("parses the job id from a run_background result header", () => {
    expect(
      parseBackgroundJobId("[job 7 started · pid 12168 · running (no ready signal yet)]"),
    ).toBe(7);
    expect(parseBackgroundJobId("[job 12 exited during startup · exit 1]")).toBe(12);
    expect(parseBackgroundJobId("[job 3 failed to start]")).toBe(3);
    expect(parseBackgroundJobId("no header here")).toBeUndefined();
  });

  it("scopes the lookup to the owning tab so ids don't collide across tabs", () => {
    const running = job({ id: 7, tabId: "t1", running: true });
    const exited = job({ id: 7, tabId: "t2", running: false, exitCode: 0 });
    expect(findBackgroundJob([running, exited], "t1", 7)).toBe(running);
    expect(findBackgroundJob([running, exited], "t2", 7)).toBe(exited);
    expect(findBackgroundJob([running, exited], undefined, 7)).toBe(running);
    expect(findBackgroundJob([running], "t1", 99)).toBeUndefined();
    expect(findBackgroundJob(undefined, "t1", 7)).toBeUndefined();
    expect(findBackgroundJob([running], "t1", undefined)).toBeUndefined();
  });
});

describe("QuestionTimerRow — toggle stays in sync with the backend", () => {
  it("signals disable then enable for a choice card with a countdown", () => {
    const onTimerToggle = vi.fn();
    render(
      <ChoiceApprovalCard
        question="Pick one"
        options={[
          { id: "a", title: "A" },
          { id: "b", title: "B" },
        ]}
        countdownMs={30_000}
        onPick={() => {}}
        onCancel={() => {}}
        onTimerToggle={onTimerToggle}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Disable timer" }));
    expect(onTimerToggle).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Enable timer" }));
    expect(onTimerToggle).toHaveBeenLastCalledWith(true);
  });

  it("exposes the same toggle on a plan card, and renders no timer row when there is no countdown", () => {
    const onTimerToggle = vi.fn();
    const props = {
      onApprove: () => {},
      onRefine: () => {},
      onCancel: () => {},
      onTimerToggle,
    };
    const { rerender } = render(
      <PlanApprovalCard
        id={2}
        plan="Do the thing"
        steps={[{ id: "s1", title: "one", action: "edit" }]}
        countdownMs={30_000}
        {...props}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Disable timer" }));
    expect(onTimerToggle).toHaveBeenLastCalledWith(false);

    rerender(<PlanApprovalCard id={2} plan="Do the thing" {...props} />);
    expect(screen.queryByRole("button", { name: "Disable timer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable timer" })).toBeNull();
    expect(screen.queryByText("Question timer disabled")).toBeNull();
  });
});

describe("user-input cards render agent markdown", () => {
  const noop = () => {};

  it("formats the plan confirmation body as markdown", () => {
    const { container } = render(
      <PlanApprovalCard id={1} plan={"**Bold** step\n\n- first\n- second"} onApprove={noop} />,
    );
    expect(container.querySelector(".markdown strong")?.textContent).toBe("Bold");
    expect(container.querySelectorAll(".markdown li")).toHaveLength(2);
  });

  it("puts the plan summary on the header's sub row, not in the title line", () => {
    const summary = "Bound the frontend at 10 workspaces x 100 sessions x 2000 messages";
    const { container } = render(
      <PlanApprovalCard id={1} plan="Body" summary={summary} onApprove={noop} />,
    );
    expect(container.querySelector(".card-head .name")?.textContent).toBe("Start plan");
    expect(container.querySelector(".card-head .sub")?.textContent).toBe(summary);
    expect(container.querySelector(".card-head .meta")).toBeNull();
  });

  it("keeps a step count on the title row when there is no summary", () => {
    const { container } = render(
      <PlanApprovalCard
        id={1}
        plan="Body"
        steps={[
          { id: "s1", title: "one", action: "edit" },
          { id: "s2", title: "two", action: "edit" },
        ]}
        onApprove={noop}
      />,
    );
    expect(container.querySelector(".card-head .meta")?.textContent).toBe("2 step(s)");
    expect(container.querySelector(".card-head .sub")).toBeNull();
  });

  it("formats the choice question as inline markdown without a block wrapper", () => {
    const { container } = render(
      <ChoiceApprovalCard
        question={"Pick **one**"}
        options={[
          { id: "a", title: "A" },
          { id: "b", title: "B" },
        ]}
        onPick={noop}
      />,
    );
    const name = container.querySelector(".card-head .name");
    expect(name?.querySelector("strong")?.textContent).toBe("one");
    expect(name?.querySelector("p")).toBeNull();
  });

  it("lets the choice question wrap instead of ellipsising it away", () => {
    const { container } = render(
      <ChoiceApprovalCard
        question={"Keep the index, re-word it"}
        options={[
          { id: "a", title: "Keep the index" },
          { id: "b", title: "Remove the index" },
        ]}
        onPick={noop}
      />,
    );
    const name = container.querySelector(".card-head .name");
    expect(container.querySelector(".card-head")?.getAttribute("data-wrap")).toBe("true");
    expect(name?.textContent).toBe("Keep the index, re-word it");
  });

  it("formats a checkpoint result as markdown", () => {
    const { container } = render(
      <CheckpointApprovalCard
        c={{ id: 1, stepId: "s1", result: "**done**", completed: 1, total: 2 }}
        onContinue={noop}
        onRevise={noop}
        onStop={noop}
      />,
    );
    expect(container.querySelector(".markdown strong")?.textContent).toBe("done");
  });

  it("formats the email confirmation body as markdown while keeping header fields plain", () => {
    const prompt: import("@reasonix/core-utils").ApprovalPrompt = {
      id: 9,
      kind: "email",
      tone: "error",
      title: "Confirm Outlook email send",
      subtitle: "a@x.com -> b@y.com",
      preview: "**Dear** team",
      meta: { From: "a@x.com", Subject: "Hi" },
      actions: [
        { id: "run_once", label: "Send this email", kind: "allow_once" },
        { id: "deny", label: "Cancel send", kind: "reject" },
      ],
    };
    const { container } = render(
      <ConfirmApprovalCard prompt={prompt} onAllow={noop} onDeny={noop} />,
    );
    expect(container.querySelector(".markdown strong")?.textContent).toBe("Dear");
    expect(container.textContent).toContain("From: a@x.com");
  });
});

describe("AssistantMsg - presented files", () => {
  const noop = () => {};
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
  });
  const stubTextFile = (content: string) => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(content) })
      .mockResolvedValueOnce({ done: true });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => ({ read, cancel }) } }),
    );
    return { read, cancel };
  };
  const renderFile = (name: string) =>
    render(
      <AssistantMsg
        segments={[
          { ...segment, result: JSON.stringify({ path: `C:/repo/${name}`, name, size: 4096 }) },
        ]}
        pending={false}
        pendingConfirms={[]}
        onApproveConfirm={noop}
        onRejectConfirm={noop}
        onRuleConfirm={noop}
        onStopTool={noop}
      />,
    );
  const segment: Extract<AssistantSegment, { kind: "tool" }> = {
    kind: "tool",
    callId: "file-call",
    name: "present_file",
    args: JSON.stringify({ path: "assets/report.bin" }),
    result: JSON.stringify({ path: "C:/repo/assets/report.bin", name: "report.bin", size: 2048 }),
    startedAt: 0,
  };

  it("permits native Windows asset URLs for rendering and fetching in CSP", async () => {
    const { readFile } = await import("node:fs/promises");
    const config = JSON.parse(await readFile("desktop/src-tauri/tauri.conf.json", "utf8"));
    for (const directive of ["img-src", "media-src", "connect-src", "frame-src"]) {
      const policy = config.app.security.csp
        .split(";")
        .find((part: string) => part.trim().startsWith(`${directive} `));
      expect(policy).toContain("http://asset.localhost");
    }
  });

  it.each(["chart.png", "voice.mp3", "clip.mp4"])(
    "shows loading errors for %s without removing file actions",
    (name) => {
      const { container } = renderFile(name);
      fireEvent.error(container.querySelector("img, audio, video")!);
      expect(screen.getByRole("alert").textContent).toContain("Preview could not be loaded");
      expect(screen.getByRole("button", { name: "Save as…" })).toBeTruthy();
      expect(
        screen.getByRole("button", { name: name.endsWith("png") ? "Copy image" : "Copy file" }),
      ).toBeTruthy();
    },
  );

  it("renders video controls and a canvas PDF viewer without a native iframe", () => {
    const video = renderFile("clip.mp4");
    expect(video.container.querySelector("video")?.hasAttribute("controls")).toBe(true);
    video.unmount();
    const pdf = renderFile("report.pdf");
    expect(pdf.container.querySelector("iframe")).toBeNull();
    expect(pdf.container.querySelector("canvas")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next page" })).toBeTruthy();
  });

  it("renders HTML as inert text and bounds the preview to 64 KiB", async () => {
    const { cancel } = stubTextFile(`<script>alert('unsafe')</script>${"x".repeat(70000)}`);
    const { container } = renderFile("example.html");
    await waitFor(() => expect(container.querySelector("pre")?.textContent?.length).toBe(65536));
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText(/Preview limited/)).toBeTruthy();
    expect(cancel).toHaveBeenCalled();
  });

  it.each(["brief.md", "notes.mdx", "guide.markdown"])(
    "renders %s as formatted text instead of its source",
    async (name) => {
      stubTextFile("# OptoFidelity\n\n**bold** answer\n");
      const { container } = renderFile(name);
      await waitFor(() =>
        expect(container.querySelector(".presented-markdown h1")?.textContent).toBe("OptoFidelity"),
      );
      expect(container.querySelector(".presented-markdown strong")?.textContent).toBe("bold");
      expect(container.querySelector(".presented-markdown pre")).toBeNull();
    },
  );

  it("follows the app theme until a page theme is chosen, then opens fullscreen", async () => {
    document.documentElement.dataset.theme = "dark";
    stubTextFile("# OptoFidelity\n\nbody\n");
    const { container } = renderFile("brief.md");
    await waitFor(() =>
      expect(container.querySelector(".presented-markdown h1")?.textContent).toBe("OptoFidelity"),
    );
    const page = container.querySelector(".presented-markdown");
    expect(page?.getAttribute("data-theme")).toBe("dark");

    document.documentElement.dataset.theme = "light";
    await waitFor(() => expect(page?.getAttribute("data-theme")).toBe("light"));

    fireEvent.click(screen.getByRole("button", { name: "Dark mode" }));
    expect(page?.getAttribute("data-theme")).toBe("dark");
    expect(screen.getByRole("button", { name: "Light mode" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("data-theme")).toBe("dark");
    expect(dialog.querySelector(".presented-markdown h1")?.textContent).toBe("OptoFidelity");
    fireEvent.click(within(dialog).getByRole("button", { name: "Exit fullscreen" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    document.documentElement.dataset.theme = "dark";
  });

  it("reports failed text requests", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    renderFile("report.txt");
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Preview could not be loaded"),
    );
  });

  it("offers a native fallback for unsupported files", async () => {
    renderFile("archive.zip");
    expect(screen.getByText(/No inline preview/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open with…" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("open_with_dialog", { path: "C:/repo/archive.zip" }),
    );
  });

  it("renders arbitrary files and invokes the reveal, copy-file and save-as actions", async () => {
    const { container } = render(
      <AssistantMsg
        segments={[segment]}
        pending={false}
        pendingConfirms={[]}
        onApproveConfirm={noop}
        onRejectConfirm={noop}
        onRuleConfirm={noop}
        onStopTool={noop}
      />,
    );
    expect(container.querySelector(".presented-file-name")?.textContent).toBe("report.bin");
    expect(screen.getByText("2.0 KB")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show in file explorer" }));
    await waitFor(() =>
      expect(vi.mocked(invoke)).toHaveBeenCalledWith("reveal_in_explorer", {
        path: "C:/repo/assets/report.bin",
        workspace: null,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy file" }));
    await waitFor(() =>
      expect(vi.mocked(invoke)).toHaveBeenCalledWith("copy_file_to_clipboard", {
        path: "C:/repo/assets/report.bin",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save as…" }));
    await waitFor(() =>
      expect(vi.mocked(saveDialog)).toHaveBeenCalledWith({ defaultPath: "report.bin" }),
    );
    await waitFor(() =>
      expect(vi.mocked(invoke)).toHaveBeenCalledWith("copy_file_to_path", {
        source: "C:/repo/assets/report.bin",
        destination: "C:/downloads/output.bin",
      }),
    );
  });

  it("renders inline audio playback, a volume control and the explorer reveal", () => {
    const audio = {
      ...segment,
      result: JSON.stringify({
        path: "C:/repo/voice sample.mp3",
        name: "voice sample.mp3",
        size: 4096,
      }),
    };
    const { container } = render(
      <AssistantMsg
        segments={[audio]}
        pending={false}
        pendingConfirms={[]}
        onApproveConfirm={noop}
        onRejectConfirm={noop}
        onRuleConfirm={noop}
        onStopTool={noop}
      />,
    );
    const player = container.querySelector("audio");
    expect(player?.getAttribute("src")).toMatch(
      /^http:\/\/asset\.localhost\/C%3A%2Frepo%2Fvoice%20sample\.mp3\?v=/,
    );
    expect(player?.getAttribute("controls")).toBeNull();
    expect(screen.getByRole("button", { name: "Play audio" })).toBeTruthy();
    Object.defineProperty(player, "duration", { configurable: true, value: 125 });
    fireEvent.loadedMetadata(player!);
    const seek = screen.getByRole("slider", { name: "Seek audio" }) as HTMLInputElement;
    expect(seek.max).toBe("125");
    fireEvent.change(seek, { target: { value: "30" } });
    expect(player?.currentTime).toBe(30);
    fireEvent.play(player!);
    expect(screen.getByRole("button", { name: "Pause audio" })).toBeTruthy();
    fireEvent.pause(player!);
    expect(screen.getByRole("button", { name: "Play audio" })).toBeTruthy();
    const volume = screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement;
    fireEvent.change(volume, { target: { value: "0.35" } });
    expect(volume.value).toBe("0.35");
    expect(player?.volume).toBe(0.35);
    fireEvent.click(screen.getByRole("button", { name: "Show in file explorer" }));
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("reveal_in_explorer", {
      path: "C:/repo/voice sample.mp3",
      workspace: null,
    });
  });

  it("offers only one copy action for images and copies their pixels", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(public readonly items: Record<string, Blob>) {}
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        blob: async () => new Blob(["png"], { type: "image/png" }),
      }),
    );
    const image = {
      ...segment,
      result: JSON.stringify({ path: "C:/repo/chart.png", name: "chart.png", size: 12 }),
    };
    render(
      <AssistantMsg
        segments={[image]}
        pending={false}
        pendingConfirms={[]}
        onApproveConfirm={noop}
        onRejectConfirm={noop}
        onRuleConfirm={noop}
        onStopTool={noop}
      />,
    );
    expect(screen.queryByRole("button", { name: "Copy file" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Copy/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Copy image" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(
      (write.mock.calls[0]![0] as Array<{ items: Record<string, Blob> }>)[0]!.items["image/png"],
    ).toBeInstanceOf(Blob);
    vi.unstubAllGlobals();
  });

  it("renders an inline image preview for presented images", () => {
    const image = {
      ...segment,
      result: JSON.stringify({ path: "C:/repo/chart.png", name: "chart.png", size: 12 }),
    };
    const { container } = render(
      <AssistantMsg
        segments={[image]}
        pending={false}
        pendingConfirms={[]}
        onApproveConfirm={noop}
        onRejectConfirm={noop}
        onRuleConfirm={noop}
        onStopTool={noop}
      />,
    );
    expect(container.querySelector(".presented-file-preview")?.getAttribute("src")).toMatch(
      /^http:\/\/asset\.localhost\/C%3A%2Frepo%2Fchart\.png\?v=/,
    );
    expect(screen.getByRole("button", { name: "Copy image" })).toBeTruthy();
  });
});

describe("AssistantMsg - an open gate never stacks a second card", () => {
  const noop = () => {};
  const choiceSegment: AssistantSegment = {
    kind: "tool",
    callId: "c1",
    name: "ask_choice",
    args: JSON.stringify({
      question: "Pick one",
      options: [
        { id: "a", title: "A" },
        { id: "b", title: "B" },
      ],
    }),
    startedAt: 0,
  };
  const renderMsg = (segment: AssistantSegment, interventionPending: boolean) =>
    render(
      <AssistantMsg
        segments={[segment]}
        pending={false}
        pendingConfirms={[]}
        onApproveConfirm={noop}
        onRejectConfirm={noop}
        onRuleConfirm={noop}
        onStopTool={noop}
        isInterventionPending={interventionPending}
      />,
    );

  it("renders no transcript card while the choice gate is open", () => {
    const { container } = renderMsg(choiceSegment, true);
    expect(container.querySelector(".approval")).toBeNull();
  });

  it("renders exactly one record card once the choice is resolved", () => {
    const { container } = renderMsg({ ...choiceSegment, result: "user picked: a" }, false);
    expect(container.querySelectorAll(".approval")).toHaveLength(1);
  });

  it("gives the resolved card the anchor its recorded event jumps to", () => {
    const { container } = renderMsg({ ...choiceSegment, result: "user picked: a" }, false);
    expect(container.querySelector('[data-anchor="call:c1"]')).toBeTruthy();
  });
});

describe("RevisionApprovalCard — plan rewrite diff", () => {
  const noop = () => {};

  it("renders the current and proposed plans in two columns", () => {
    const { container } = render(
      <RevisionApprovalCard
        r={{
          id: 1,
          reason: "tweak the plan",
          previousSteps: [
            { id: "s1", title: "Alpha", action: "a" },
            { id: "s2", title: "Beta", action: "b" },
          ],
          remainingSteps: [
            { id: "s1", title: "Alpha", action: "a" },
            { id: "s3", title: "Gamma", action: "c" },
          ],
        }}
        onAccept={noop}
        onReject={noop}
      />,
    );
    const columns = [...container.querySelectorAll(".plan-rewrite-col")];
    expect(columns.map((el) => el.getAttribute("data-side"))).toEqual(["current", "proposed"]);
    expect(container.textContent).toContain("Current remaining steps");
    expect(container.textContent).toContain("Proposed remaining steps");

    const left = [...columns[0]!.querySelectorAll(".plan-diff-row")].map((el) => el.className);
    expect(left).toEqual([
      expect.stringContaining("plan-diff-unchanged"),
      expect.stringContaining("plan-diff-removed"),
    ]);
    const right = [...columns[1]!.querySelectorAll(".plan-diff-row")].map((el) => el.className);
    expect(right).toEqual([
      expect.stringContaining("plan-diff-unchanged"),
      expect.stringContaining("plan-diff-added"),
    ]);
    expect(columns[0]!.textContent).toContain("Beta");
    expect(columns[1]!.textContent).toContain("Gamma");
    expect(columns[1]!.textContent).toContain("c");
  });

  it("keeps both versions of a rewritten step and shows the changed fields", () => {
    const { container } = render(
      <RevisionApprovalCard
        r={{
          id: 2,
          reason: "retitle",
          previousSteps: [{ id: "s1", title: "Alpha", action: "old action" }],
          remainingSteps: [{ id: "s1", title: "Alpha two", action: "new action" }],
        }}
        onAccept={noop}
        onReject={noop}
      />,
    );
    const columns = [...container.querySelectorAll(".plan-rewrite-col")];
    expect(columns[0]!.textContent).toContain("Alpha");
    expect(columns[0]!.textContent).toContain("old action");
    expect(columns[1]!.textContent).toContain("Alpha two");
    expect(columns[1]!.textContent).toContain("new action");
    expect(columns[1]!.textContent).toContain("title: Alpha -> Alpha two");
    expect(columns[1]!.querySelector(".plan-diff-changed")).toBeTruthy();
  });

  it("shows an empty current column when the event carried no prior steps", () => {
    const { container } = render(
      <RevisionApprovalCard
        r={{
          id: 3,
          reason: "legacy event",
          remainingSteps: [{ id: "s1", title: "Only", action: "x" }],
        }}
        onAccept={noop}
        onReject={noop}
      />,
    );
    const columns = [...container.querySelectorAll(".plan-rewrite-col")];
    expect(columns).toHaveLength(2);
    expect(columns[0]!.textContent).toContain("No prior steps");
    expect(columns[1]!.textContent).toContain("Only");
    expect(columns[1]!.querySelector(".plan-diff-added")).toBeTruthy();
  });
});

// Long approval cards (a submitted plan, a checkpoint, a plan rewrite) ride the
// same bounded row window as the thinking and shell cards, so the body scrolls
// itself and the action buttons stay on screen. A short prompt or an option list
// must never be windowed, or the user answers a question they cannot fully read.
describe("approval card body windowing", () => {
  const steps = [
    { id: "s1", title: "Update card", action: "Edit the renderer", risk: "low" },
    { id: "s2", title: "Add a test", action: "Cover the window", risk: "low" },
  ];
  const planSteps: TaskStepView[] = [
    { n: "1", state: "queued", label: "Update card", hint: "Edit the renderer" },
    { n: "2", state: "queued", label: "Add a test", hint: "Cover the window" },
  ];

  it("windows a submitted plan's body", () => {
    const { container } = render(
      <PlanApprovalCard plan={`## Plan\n\n${"detail\n\n".repeat(40)}`} steps={steps} />,
    );
    const body = container.querySelector(".ap-body");
    expect(body?.classList.contains("row-scroll")).toBe(true);
    // The whole plan stays in the DOM: this is a window, not a truncation.
    expect(body?.textContent?.match(/detail/g)).toHaveLength(40);
  });

  it("leaves the plan's step list to the body's single window", () => {
    const { container } = render(<PlanApprovalCard plan="do it" steps={steps} />);
    const list = container.querySelector(".task-card .tb");
    expect(list?.classList.contains("row-scroll")).toBe(false);
    expect(container.querySelectorAll(".task-step")).toHaveLength(2);
  });

  it("windows a checkpoint's result body", () => {
    const { container } = render(
      <CheckpointApprovalCard
        c={{ id: 1, stepId: "step-1", completed: 1, total: 2, result: "done so far" }}
        onContinue={() => {}}
        onRevise={() => {}}
        onStop={() => {}}
      />,
    );
    expect(container.querySelector(".ap-body")?.classList.contains("row-scroll")).toBe(true);
  });

  it("leaves an ask_choice option list fully visible", () => {
    const { container } = render(
      <ChoiceApprovalCard
        question="Which approach?"
        options={[
          { id: "a", title: "Rewrite the renderer" },
          { id: "b", title: "Patch it" },
        ]}
      />,
    );
    const body = container.querySelector(".ap-body");
    expect(body?.classList.contains("row-scroll")).toBe(false);
    expect(container.textContent).toContain("Rewrite the renderer");
  });

  it("windows a checklist that has no windowed body above it", () => {
    const { container } = render(
      <ApprovalCard kind="plan" title="Steps" body={<TaskCard title="" steps={planSteps} />} />,
    );
    expect(container.querySelector(".task-card .tb")?.classList.contains("row-scroll")).toBe(true);
  });

  it("windows the steps of an executing plan and follows its live edge", () => {
    const pinned = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(500);
    const { container } = render(
      <ActivePlanTaskCard
        plan={{
          plan: "harden the card",
          callId: "c1",
          summary: "harden the card",
          steps: Array.from({ length: 8 }, (_, i) => ({
            id: `s${i}`,
            title: `Step ${i + 1}`,
            action: "do it",
          })),
          completedStepIds: ["s0"],
          stepResults: {},
        }}
      />,
    );
    const list = container.querySelector<HTMLElement>(".task-card .tb");
    expect(list?.classList.contains("row-scroll")).toBe(true);
    // The running step is the live edge, so the window opens on it.
    expect(list?.scrollTop).toBe(500);
    expect(container.querySelectorAll(".task-step")).toHaveLength(8);
    pinned.mockRestore();
  });
});
