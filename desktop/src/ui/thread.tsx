import type { ApprovalAction, ApprovalPrompt } from "@reasonix/core-utils";
import { modelDisplayLabel, sanitizeTerminalText } from "@reasonix/core-utils";
import { formatBytes } from "@reasonix/core-utils";
import type { PickerWindow, PlanStep } from "@reasonix/core-utils";
import { PLAN_INTERACTIVE_TOOL_NAMES } from "@reasonix/core-utils";
import { derivePrefix } from "@reasonix/core-utils/derive-prefix";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Copy, Pause, Play, Volume2 } from "lucide-react";
import { Fragment, memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  ActivePlan,
  AssistantSegment,
  PendingCheckpoint,
  PendingConfirm,
  PendingRevision,
} from "../App";
import { InlineMarkdown, Markdown, revealInExplorer } from "../Markdown";
import { t, useLang } from "../i18n";
import { I } from "../icons";
import type { JobInfo } from "../protocol";
import { THEME, type Theme } from "../theme";
import { useThemeMode } from "../theme-mode";
import { useAutoApproveCountdown } from "./auto-countdown";
import {
  AssistantText,
  DiffCard,
  PreText,
  ReasoningCard,
  ShellCard,
  SubagentCard,
  ToolCard,
  WarningCard,
  extractSubagentResultMeta,
  isSubagentTool,
  parseEditResult,
  subagentCallDetails,
} from "./cards";
import { ApprovalCard, TaskCard, type TaskStepView } from "./extra-cards";
import { ZoomableImage } from "./image-preview";
import { PdfPreview } from "./pdf-preview";
import {
  type PlanStepChangeKind,
  type PlanStepDiffRow,
  type PlanStepFieldChange,
  countPlanStepDiff,
  diffPlanSteps,
} from "./plan-diff";
import { callAnchor } from "./transcript-jump";

function downloadImage(dataUrl: string, mimeType: string): void {
  const ext = mimeType.split("/")[1] || "png";
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = `generated.${ext}`;
  a.click();
}

type PresentedFile = { path: string; name: string; size: number };

function parsePresentedFile(result: string): PresentedFile | null {
  try {
    const value = JSON.parse(result) as Partial<PresentedFile>;
    return typeof value.path === "string" &&
      typeof value.name === "string" &&
      typeof value.size === "number"
      ? { path: value.path, name: value.name, size: value.size }
      : null;
  } catch {
    return null;
  }
}

const TEXT_PREVIEW_LIMIT = 64 * 1024;
const MARKDOWN_FILE_RE = /\.(?:md|markdown|mdx)$/i;

type FileText = { text: string | null; failed: boolean; truncated: boolean };

const PREVIEW_STATUS = {
  failed: "thread.previewFailed",
  loading: "thread.previewLoading",
  truncated: "thread.previewTruncated",
} as const;

/** Shared status line for every preview: failed read, pending read, or truncation note. */
function PreviewStatus({ kind }: { kind: keyof typeof PREVIEW_STATUS }) {
  useLang();
  return (
    <output className="presented-file-status" role={kind === "failed" ? "alert" : undefined}>
      {t(PREVIEW_STATUS[kind])}
    </output>
  );
}

/** Read a file's head for an inline preview, bounded by {@link TEXT_PREVIEW_LIMIT}. */
function useFileText(src: string): FileText {
  const [file, setFile] = useState<FileText>({ text: null, failed: false, truncated: false });
  useEffect(() => {
    const controller = new AbortController();
    setFile({ text: null, failed: false, truncated: false });
    void (async () => {
      try {
        const response = await fetch(src, { signal: controller.signal });
        if (!response.ok || !response.body) throw new Error("preview unavailable");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let content = "";
        let bytes = 0;
        let clipped = false;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const remaining = TEXT_PREVIEW_LIMIT - bytes;
            content += decoder.decode(value.subarray(0, remaining), { stream: true });
            bytes += value.byteLength;
            if (bytes > TEXT_PREVIEW_LIMIT) {
              clipped = true;
              break;
            }
          }
          content += decoder.decode();
        } finally {
          await reader.cancel();
        }
        if (!controller.signal.aborted)
          setFile({ text: content, failed: false, truncated: clipped });
      } catch {
        if (!controller.signal.aborted) setFile({ text: null, failed: true, truncated: false });
      }
    })();
    return () => controller.abort();
  }, [src]);
  return file;
}

function PresentedTextPreview({ src }: { src: string }) {
  const { text, failed, truncated } = useFileText(src);
  if (failed) return <PreviewStatus kind="failed" />;
  if (text === null) return <PreviewStatus kind="loading" />;
  return (
    <div className="presented-file-text">
      <pre>{text}</pre>
      {truncated ? <PreviewStatus kind="truncated" /> : null}
    </div>
  );
}

/** The page a markdown file renders on. The frame carries its own `data-theme`, so a
 *  document can sit in a different mode than the app around it. */
function MarkdownPage({
  text,
  mode,
  truncated,
}: { text: string | null; mode: Theme; truncated: boolean }) {
  if (text === null) return <PreviewStatus kind="loading" />;
  return (
    <div className="presented-markdown" data-theme={mode}>
      <Markdown source={text} codeTheme={mode} />
      {truncated ? <PreviewStatus kind="truncated" /> : null}
    </div>
  );
}

/** Flips the document frame between the light and dark page, labelled with the
 *  mode the click switches to. */
function DocModeButton({ mode, onToggle }: { mode: Theme; onToggle: () => void }) {
  useLang();
  const next = mode === THEME.DARK ? THEME.LIGHT : THEME.DARK;
  const label = t(next === THEME.LIGHT ? "thread.lightMode" : "thread.darkMode");
  return (
    <button type="button" className="mini-btn" title={label} onClick={onToggle}>
      {next === THEME.LIGHT ? <I.sun size={11} /> : <I.moon size={11} />}
      {label}
    </button>
  );
}

function MarkdownViewer({
  name,
  text,
  truncated,
  mode,
  onToggleMode,
  onClose,
}: {
  name: string;
  text: string | null;
  truncated: boolean;
  mode: Theme;
  onToggleMode: () => void;
  onClose: () => void;
}) {
  useLang();
  const dialog = useRef<HTMLDialogElement>(null);
  const exit = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    exit.current?.focus();
    return () => dialog.current?.close();
  }, []);
  const close = () => {
    dialog.current?.close();
    onClose();
  };
  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: a backdrop click needs a pointer; Escape closes via onCancel.
    <dialog
      ref={dialog}
      className="doc-viewer"
      data-theme={mode}
      aria-label={name}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="preview-toolbar">
        <span className="doc-viewer-name" title={name}>
          {name}
        </span>
        <DocModeButton mode={mode} onToggle={onToggleMode} />
        <button ref={exit} type="button" onClick={close}>
          {t("thread.exitFullscreen")}
        </button>
      </div>
      <div className="doc-viewer-body">
        <MarkdownPage text={text} mode={mode} truncated={truncated} />
      </div>
    </dialog>,
    document.body,
  );
}

/** A markdown file reads as a document: formatted instead of its source, on a page that
 *  follows the app theme until the toggle pins it, and again in a fullscreen viewer. */
function PresentedMarkdownPreview({ src, name }: { src: string; name: string }) {
  useLang();
  const { text, failed, truncated } = useFileText(src);
  const appMode = useThemeMode();
  const [chosen, setChosen] = useState<Theme | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const mode = chosen ?? appMode;
  const toggleMode = () => setChosen(mode === THEME.DARK ? THEME.LIGHT : THEME.DARK);
  if (failed) return <PreviewStatus kind="failed" />;
  return (
    <div className="presented-markdown-wrap">
      <div className="presented-markdown-bar">
        <DocModeButton mode={mode} onToggle={toggleMode} />
        <button
          ref={trigger}
          type="button"
          className="mini-btn"
          title={t("thread.fullscreen")}
          onClick={() => setFullscreen(true)}
        >
          <I.expand size={11} />
          {t("thread.fullscreen")}
        </button>
      </div>
      <MarkdownPage text={text} mode={mode} truncated={truncated} />
      {fullscreen ? (
        <MarkdownViewer
          name={name}
          text={text}
          truncated={truncated}
          mode={mode}
          onToggleMode={toggleMode}
          onClose={() => {
            setFullscreen(false);
            trigger.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}

function audioTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function PresentedAudio({
  src,
  name,
  onError,
}: { src: string; name: string; onError: () => void }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [volume, setVolume] = useState(1);
  const [failed, setFailed] = useState(false);
  const fail = () => {
    setFailed(true);
    setPlaying(false);
    onError();
  };
  return (
    <div className="presented-file-audio">
      {/* biome-ignore lint/a11y/useMediaCaption: Arbitrary audio files do not include captions. */}
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        aria-label={name}
        onLoadedMetadata={(event) =>
          setDuration(
            Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0,
          )
        }
        onDurationChange={(event) =>
          setDuration(
            Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0,
          )
        }
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={fail}
      />
      <button
        type="button"
        className="presented-audio-toggle"
        disabled={failed}
        aria-label={playing ? t("thread.audioPause") : t("thread.audioPlay")}
        onClick={() => {
          const element = audio.current;
          if (!element) return;
          if (element.paused) void element.play().catch(fail);
          else element.pause();
        }}
      >
        {playing ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <div className="presented-audio-timeline">
        <input
          type="range"
          min="0"
          max={duration || 1}
          step="0.1"
          value={Math.min(position, duration)}
          disabled={!duration || failed}
          aria-label={t("thread.audioSeek")}
          aria-valuetext={`${audioTime(position)} / ${audioTime(duration)}`}
          style={{
            background: `linear-gradient(to right, var(--accent) ${duration ? (position / duration) * 100 : 0}%, var(--border) 0%)`,
          }}
          onChange={(event) => {
            const value = Number(event.currentTarget.value);
            if (audio.current) audio.current.currentTime = value;
            setPosition(value);
          }}
        />
        <div className="presented-audio-time">
          <span>{audioTime(position)}</span>
          <span>{audioTime(duration)}</span>
        </div>
      </div>
      <label className="presented-audio-volume">
        <Volume2 size={14} aria-hidden="true" />
        <input
          type="range"
          min="0"
          max="1"
          step="0.01"
          value={volume}
          aria-label={t("thread.audioVolume")}
          onChange={(event) => {
            const value = Number(event.currentTarget.value);
            setVolume(value);
            if (audio.current) audio.current.volume = value;
          }}
        />
      </label>
    </div>
  );
}

function PresentedFileCard({ file }: { file: PresentedFile }) {
  useLang();
  const [message, setMessage] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const src = convertFileSrc(file.path);
  const isImage = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp|ico)$/i.test(file.name);
  const isAudio = /\.(?:aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)$/i.test(file.name);
  const isVideo = /\.(?:mp4|m4v|webm|ogv|mov)$/i.test(file.name);
  const isPdf = /\.pdf$/i.test(file.name);
  const isMarkdown = MARKDOWN_FILE_RE.test(file.name);
  const isText =
    !isMarkdown &&
    /\.(?:txt|csv|tsv|json|jsonl|ya?ml|toml|xml|html?|css|[cm]?[jt]sx?|py|rs|go|java|c|h|cpp|hpp|sh|ps1|sql|log|ini|cfg)$/i.test(
      file.name,
    );
  useEffect(() => setPreviewFailed(false), [src]);
  const copyImage = async () => {
    try {
      const response = await fetch(src);
      if (!response.ok) throw new Error("image could not be loaded");
      const blob = await response.blob();
      if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
        throw new Error("image clipboard is unavailable");
      }
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
      setMessage(t("thread.imageCopied"));
    } catch {
      setMessage(t("thread.imageCopyFailed"));
    }
  };
  const copyFile = async () => {
    try {
      await invoke("copy_file_to_clipboard", { path: file.path });
      setMessage(t("thread.fileCopied"));
    } catch {
      setMessage(t("thread.fileCopyFailed"));
    }
  };
  const saveFile = async () => {
    try {
      const destination = await saveDialog({ defaultPath: file.name });
      if (!destination) return;
      await invoke("copy_file_to_path", { source: file.path, destination });
      setMessage(t("thread.fileSaved"));
    } catch {
      setMessage(t("thread.fileSaveFailed"));
    }
  };
  return (
    <div className="presented-file">
      {isAudio ? (
        <PresentedAudio
          key={src}
          src={src}
          name={file.name}
          onError={() => setPreviewFailed(true)}
        />
      ) : null}
      {isImage && !previewFailed ? (
        <ZoomableImage
          className="presented-file-preview"
          src={src}
          alt={file.name}
          onError={() => setPreviewFailed(true)}
        />
      ) : null}
      {isVideo ? (
        // biome-ignore lint/a11y/useMediaCaption: Agent-provided videos do not necessarily include caption tracks.
        <video
          className="presented-file-preview"
          controls
          preload="metadata"
          src={src}
          aria-label={file.name}
          onError={() => setPreviewFailed(true)}
        />
      ) : null}
      {isPdf ? <PdfPreview src={src} name={file.name} /> : null}
      {isMarkdown ? <PresentedMarkdownPreview src={src} name={file.name} /> : null}
      {isText ? <PresentedTextPreview src={src} /> : null}
      {previewFailed ? <PreviewStatus kind="failed" /> : null}
      {!isImage && !isAudio && !isVideo && !isPdf && !isText && !isMarkdown ? (
        <output className="presented-file-status">{t("thread.previewUnsupported")}</output>
      ) : null}
      <div className="presented-file-info">
        <span className="presented-file-name" title={file.path}>
          {file.name}
        </span>
        <span className="presented-file-size">{formatBytes(file.size)}</span>
      </div>
      <div className="presented-file-actions">
        <button
          type="button"
          className="mini-btn"
          onClick={() => {
            void revealInExplorer(file.path).catch(() => setMessage(t("thread.fileRevealFailed")));
          }}
        >
          {t("fileMenu.showInExplorer")}
        </button>
        <button
          type="button"
          className="mini-btn"
          onClick={() => {
            void invoke("open_with_dialog", { path: file.path }).catch(() =>
              setMessage(t("thread.fileOpenFailed")),
            );
          }}
        >
          {t("thread.openFile")}
        </button>
        {isImage ? (
          <button type="button" className="mini-btn" onClick={() => void copyImage()}>
            {t("thread.copyImage")}
          </button>
        ) : (
          <button type="button" className="mini-btn" onClick={() => void copyFile()}>
            {t("thread.copyFile")}
          </button>
        )}
        <button type="button" className="mini-btn" onClick={() => void saveFile()}>
          {t("thread.saveFile")}
        </button>
      </div>
      {message ? <output className="presented-file-status">{message}</output> : null}
    </div>
  );
}

const AssistantImage = memo(function AssistantImage({
  dataUrl,
  mimeType,
}: {
  dataUrl: string;
  mimeType: string;
}) {
  useLang();
  return (
    <div className="msg-image-wrap">
      <ZoomableImage className="msg-image" src={dataUrl} loading="eager" />
      <button
        type="button"
        className="copy-btn"
        onClick={() => downloadImage(dataUrl, mimeType)}
        title={t("thread.downloadImage")}
      >
        <I.download size={12} />
      </button>
    </div>
  );
});

export function TurnDivider({ label }: { label: string }) {
  return (
    <div className="turn-divider">
      <span>{label}</span>
      <span className="line" />
    </div>
  );
}

export const UserMsg = memo(function UserMsg({
  text,
  images,
  time,
}: {
  text: string;
  images?: string[];
  time?: string;
}) {
  useLang();
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* ignore */
    }
  };
  return (
    <div className="msg user">
      <div className="avatar">YOU</div>
      <div className="body">
        <div className="who">
          <span className="name">{t("thread.you")}</span>
          {time ? <span className="time">{time}</span> : null}
        </div>
        {images && images.length > 0 ? (
          <div className="msg-images">
            {images.map((src, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: per-message image list is immutable
              <ZoomableImage key={i} className="msg-image" src={src} loading="eager" />
            ))}
          </div>
        ) : null}
        <PreText className="msg-text">{text}</PreText>
        <div className="msg-actions">
          <button
            type="button"
            className={`copy-btn ${copied ? "done" : ""}`}
            onClick={onCopy}
            title={t("thread.copyMessage")}
          >
            <Copy size={11} />
            {copied ? t("markdown.copied") : null}
          </button>
        </div>
      </div>
    </div>
  );
});

/** Tool calls that pause the loop on a user gate (choice, plan confirmation,
 *  plan revision, step acknowledgement). While such a gate is open the approval
 *  strip owns the card, so the transcript must not render one too. */
const GATED_TOOL_NAMES = new Set<string>(["ask_choice", ...PLAN_INTERACTIVE_TOOL_NAMES]);

export const AssistantMsg = memo(function AssistantMsg({
  segments,
  pending,
  model,
  time,
  onApproveConfirm,
  onRejectConfirm,
  onRuleConfirm,
  onStopTool,
  pendingConfirms,
  activePlan,
  jobs,
  tabId,
  onStopJob,
  isInterventionPending,
  history,
}: {
  segments: AssistantSegment[];
  pending: boolean;
  model?: string;
  time?: string;
  onApproveConfirm: (id: number) => void;
  onRejectConfirm: (id: number) => void;
  onRuleConfirm: (id: number, scope: "workspace" | "global", prefix: string) => void;
  onStopTool: (callId: string) => void;
  pendingConfirms: PendingConfirm[];
  activePlan?: ActivePlan;
  /** Live background-job snapshots (all tabs). A `run_background` shell card
   *  renders from its own job's status here so it never reads as finished while
   *  the process is still alive. */
  jobs?: JobInfo[];
  /** Id of the tab this transcript belongs to — scopes the job lookup, since
   *  per-tab registries restart their job ids at 1 (collision-prone). */
  tabId?: string;
  onStopJob?: (jobId: number, tabId: string) => void;
  isInterventionPending?: boolean;
  /** A card restored from history (or sealed by a boundary), outside the live turn:
   *  its sub-cards start collapsed so a long transcript mounts no card bodies. */
  history?: boolean;
}) {
  // A gate that is waiting on the user is owned by the approval strip; the
  // transcript must not stack a second (record) card for the same call. The
  // paused call is the last tool segment still missing a result.
  let blockingToolIndex = -1;
  if (isInterventionPending) {
    for (let k = segments.length - 1; k >= 0; k--) {
      const seg = segments[k];
      if (seg && seg.kind === "tool" && seg.result === undefined) {
        blockingToolIndex = k;
        break;
      }
    }
  }
  return (
    <div className="msg assistant">
      <div className="avatar">DS</div>
      <div className="body">
        <div className="who">
          <span className="name">Reasonix+</span>
          {model ? <span className="model">{modelDisplayLabel(model)}</span> : null}
          {time ? <span className="time">{time}</span> : null}
        </div>
        {segments.map((s, i) => {
          if (s.kind === "text") {
            if (!s.text.trim()) return null;
            // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
            return <AssistantText key={i} text={s.text} />;
          }
          if (s.kind === "reasoning") {
            return (
              <ReasoningCard
                // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
                key={i}
                text={s.text}
                model={s.model ?? model}
                durationMs={s.durationMs}
                streaming={pending && !isInterventionPending && i === segments.length - 1}
              />
            );
          }
          if (s.kind === "warning") {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
              <WarningCard key={i} text={s.text} severity={s.severity} />
            );
          }
          if (s.kind === "image") {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
              <AssistantImage key={i} dataUrl={s.dataUrl} mimeType={s.mimeType} />
            );
          }
          // tool segment
          const pendingConfirm =
            (s.name === "run_command" || s.name === "run_background") && s.result === undefined
              ? pendingConfirms.find((c) => c.command === extractCommand(s.args))
              : undefined;
          const isSubagent =
            (s.subagentRuns !== undefined && s.subagentRuns.length > 0) || isSubagentTool(s.name);
          // A gate waiting on the user is owned by the approval strip; never
          // stack a second (record) card here for the same call. The gate pauses
          // the model on the last tool call with no result yet, so that call is
          // the one to suppress, leaving a running job or subagent visible.
          const isShell = s.name === "run_command" || s.name === "run_background";
          const awaitingGate =
            s.result === undefined &&
            (pendingConfirm !== undefined ||
              GATED_TOOL_NAMES.has(s.name) ||
              (i === blockingToolIndex && !isSubagent && !isShell));
          if (awaitingGate) return null;
          if (isSubagent) {
            const { instruction, skillName, model } = subagentCallDetails(s.name, s.args);
            const status: "running" | "done" | "failed" =
              s.result !== undefined ? (s.ok === false ? "failed" : "done") : "running";
            const resultMeta = extractSubagentResultMeta(s.result);
            const runs =
              s.subagentRuns && s.subagentRuns.length > 0
                ? s.subagentRuns
                : [
                    {
                      runId: s.callId,
                      // The row headline needs SOMETHING: an argless spawn shows the
                      // skill it ran instead of an empty task line.
                      task: instruction || skillName,
                      skillName,
                      model: resultMeta.model ?? model,
                      effort: resultMeta.effort,
                      status,
                      elapsedMs: resultMeta.elapsedMs,
                      turns: resultMeta.turns,
                      tools: [],
                    },
                  ];
            const effectiveRuns =
              s.result !== undefined
                ? runs.map((r) =>
                    r.status === "running"
                      ? { ...r, status: (s.ok === false ? "failed" : "done") as "failed" | "done" }
                      : r,
                  )
                : runs;
            return (
              <SubagentCard
                // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
                key={i}
                name={skillName}
                runs={effectiveRuns}
                args={s.args}
                anchor={callAnchor(s.callId).anchor}
                result={s.result}
                ok={s.ok}
                durationMs={s.durationMs}
              />
            );
          }
          if (s.name === "run_command" || s.name === "run_background") {
            const cmd = extractCommand(s.args) ?? s.args;
            // A `run_background` call returns as soon as its startup wait
            // elapses — long before the process ends. Resolve the card from the
            // job's LIVE status so a still-downloading curl never reads "done".
            // Applies to a persistent `run_command` too (same `[job N …]` header).
            const job =
              s.result !== undefined
                ? findBackgroundJob(jobs, tabId, parseBackgroundJobId(s.result))
                : undefined;
            const state: "await" | "running" | "done" | "failed" =
              s.result === undefined
                ? pendingConfirm
                  ? "await"
                  : "running"
                : job !== undefined
                  ? job.running
                    ? "running"
                    : job.exitCode === 0
                      ? "done"
                      : "failed"
                  : s.ok === false
                    ? "failed"
                    : "done";
            const jobRunning = state === "running" && job !== undefined;
            return (
              <ShellCard
                // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
                key={i}
                history={history}
                command={cmd}
                // While the job runs, the live tail is the source of truth — the
                // tool result only holds the (already stale) startup banner.
                output={jobRunning ? undefined : s.result}
                liveOutput={jobRunning ? job?.outputTail : s.liveOutput}
                state={state}
                background={jobRunning}
                persistent={job?.persistent}
                durationMs={jobRunning ? undefined : s.durationMs}
                onApprove={pendingConfirm ? () => onApproveConfirm(pendingConfirm.id) : undefined}
                onReject={pendingConfirm ? () => onRejectConfirm(pendingConfirm.id) : undefined}
                onAddWorkspaceRule={
                  pendingConfirm && ruleActionFor(pendingConfirm.prompt, "workspace")
                    ? () => onRuleConfirm(pendingConfirm.id, "workspace", derivePrefix(cmd))
                    : undefined
                }
                onAddGlobalRule={
                  pendingConfirm && ruleActionFor(pendingConfirm.prompt, "global")
                    ? () => onRuleConfirm(pendingConfirm.id, "global", derivePrefix(cmd))
                    : undefined
                }
                onStop={
                  jobRunning && job !== undefined && onStopJob
                    ? () => onStopJob(job.id, job.tabId)
                    : () => onStopTool(s.callId)
                }
              />
            );
          }
          if (s.name === "present_file" && s.result) {
            const file = parsePresentedFile(s.result);
            return file ? <PresentedFileCard key={s.callId ?? `file-${i}`} file={file} /> : null;
          }
          if (s.name === "submit_plan") {
            // The card's call id is the Events tab's jump target for this plan.
            const anchor = callAnchor(s.callId).anchor;
            if (activePlan?.callId !== undefined && s.callId === activePlan.callId) {
              return <ActivePlanTaskCard key={s.callId} plan={activePlan} anchor={anchor} />;
            }
            const submittedPlan = parseSubmittedPlan(s.args);
            return submittedPlan ? (
              <PlanApprovalCard
                key={s.callId ?? `plan-${i}`}
                plan={submittedPlan.plan}
                summary={submittedPlan.summary}
                steps={submittedPlan.steps}
                result={s.result}
                ok={s.ok}
                anchor={anchor}
              />
            ) : null;
          }
          if (s.name === "ask_choice") {
            const choice = parseChoiceArgs(s.args);
            return choice ? (
              <ChoiceApprovalCard
                key={s.callId ?? `choice-${i}`}
                question={choice.question}
                options={choice.options}
                result={s.result}
                ok={s.ok}
                anchor={callAnchor(s.callId).anchor}
              />
            ) : null;
          }
          if (s.result && (s.name === "edit_file" || s.name === "multi_edit")) {
            const files = parseEditResult(s.result);
            return files.length > 0 ? (
              <Fragment key={s.callId ?? `edit-${i}`}>
                {files.map((f, fi) => (
                  <DiffCard
                    // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
                    key={`${i}-${fi}`}
                    filename={f.filename}
                    lines={f.lines}
                    applied={s.ok !== false}
                    history={history}
                  />
                ))}
              </Fragment>
            ) : (
              <ToolCard
                // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
                key={i}
                name={s.name}
                args={s.args}
                result={s.result}
                ok={s.ok}
                durationMs={s.durationMs}
              />
            );
          }
          return (
            <ToolCard
              // biome-ignore lint/suspicious/noArrayIndexKey: streamed segments are append-only
              key={i}
              name={s.name}
              args={s.args}
              result={s.result}
              ok={s.ok}
              durationMs={s.durationMs}
              waiting={
                s.result === undefined &&
                Boolean(isInterventionPending || pendingConfirm || GATED_TOOL_NAMES.has(s.name))
              }
            />
          );
        })}
      </div>
    </div>
  );
});

type SubmittedPlan = {
  plan: string;
  summary?: string;
  steps: { id: string; title: string; action: string; risk?: string }[];
};

export function parseSubmittedPlan(args: string): SubmittedPlan | undefined {
  try {
    const value = JSON.parse(args) as { plan?: unknown; summary?: unknown; steps?: unknown };
    if (typeof value.plan !== "string" || !value.plan.trim()) return undefined;
    const steps = Array.isArray(value.steps)
      ? value.steps.flatMap((step) => {
          if (!step || typeof step !== "object") return [];
          const item = step as Record<string, unknown>;
          if (
            typeof item.id !== "string" ||
            typeof item.title !== "string" ||
            typeof item.action !== "string"
          ) {
            return [];
          }
          return [
            {
              id: item.id,
              title: item.title,
              action: item.action,
              ...(typeof item.risk === "string" ? { risk: item.risk } : {}),
            },
          ];
        })
      : [];
    return {
      plan: value.plan,
      ...(typeof value.summary === "string" && value.summary ? { summary: value.summary } : {}),
      steps,
    };
  } catch {
    return undefined;
  }
}

type ChoiceArgs = {
  question: string;
  options: { id: string; title: string; summary?: string }[];
};

export function parseChoiceArgs(args: string): ChoiceArgs | undefined {
  try {
    const value = JSON.parse(args) as { question?: unknown; options?: unknown };
    if (typeof value.question !== "string" || !Array.isArray(value.options)) return undefined;
    const options = value.options.flatMap((option) => {
      if (!option || typeof option !== "object") return [];
      const item = option as Record<string, unknown>;
      if (typeof item.id !== "string" || typeof item.title !== "string") return [];
      return [
        {
          id: item.id,
          title: item.title,
          ...(typeof item.summary === "string" ? { summary: item.summary } : {}),
        },
      ];
    });
    return options.length > 0 ? { question: value.question, options } : undefined;
  } catch {
    return undefined;
  }
}

function selectedChoiceId(result?: string): string | undefined {
  const match = /^user picked:\s*(.+)$/i.exec(result?.trim() ?? "");
  return match?.[1]?.trim();
}

function structuredCardTone(
  result: string | undefined,
  ok: boolean | undefined,
): "ok" | "danger" | "info" {
  return ok === false ? "danger" : result === undefined ? "info" : "ok";
}

function structuredCardMeta(
  result: string | undefined,
  ok: boolean | undefined,
  waitingLabel: string,
): string {
  return result === undefined ? waitingLabel : ok === false ? t("cards.error") : result;
}

function extractCommand(args: string): string | undefined {
  if (!args) return undefined;
  try {
    const v = JSON.parse(args);
    if (v && typeof v === "object" && typeof v.command === "string") return v.command;
  } catch {
    // ignore
  }
  return undefined;
}

/** Parse the job id out of a `run_background` tool result header, e.g.
 *  `[job 7 started · pid 12168 · running (no ready signal yet)]`. Mirrors the
 *  header emitted by `formatJobStart` (src/tools/shell.ts). */
export function parseBackgroundJobId(result: string): number | undefined {
  const m = /^\[job (\d+) (?:started|exited|failed)/.exec(result);
  return m ? Number(m[1]) : undefined;
}

/** Resolve the live job record a `run_background` card points at, scoped to the
 *  owning tab — per-tab registries restart job ids at 1, so id alone collides
 *  across tabs. */
export function findBackgroundJob(
  jobs: JobInfo[] | undefined,
  tabId: string | undefined,
  jobId: number | undefined,
): JobInfo | undefined {
  if (!jobs || jobId === undefined) return undefined;
  return jobs.find((j) => j.id === jobId && (tabId === undefined || j.tabId === tabId));
}

// ---- Approval bindings ----

/** The Never Ask window a picker card mirrors: the countdown it renders and the
 *  backend pause/resume it signals, so the three cards cannot drift apart. */
type PickerTimerProps = Pick<PickerWindow, "countdownMs"> & {
  onTimerToggle?: (enabled: boolean) => void;
};

export function PlanApprovalCard({
  id,
  plan,
  summary,
  steps,
  countdownMs,
  result,
  ok,
  onApprove,
  onRefine,
  onCancel,
  onTimerToggle,
  anchor,
}: {
  id?: number;
  plan: string;
  summary?: string;
  steps?: { id: string; title: string; action: string; risk?: string }[];
  result?: string;
  ok?: boolean;
  onApprove?: () => void;
  onRefine?: () => void;
  onCancel?: () => void;
  anchor?: string;
} & PickerTimerProps) {
  useLang();
  const interactive = Boolean(onApprove);
  const stepViews: TaskStepView[] = (steps ?? []).map((step, index) => ({
    n: String(index + 1),
    state: "queued",
    label: step.title,
    hint: step.action,
    durationLabel: undefined,
  }));
  const stepCount =
    stepViews.length > 0 ? t("thread.planStepCount", { count: stepViews.length }) : undefined;
  return (
    <ApprovalCard
      kind={t("thread.planConfirmationKind")}
      tone={interactive ? "info" : structuredCardTone(result, ok)}
      title={t("thread.startPlan")}
      // A real summary is prose and gets its own row; the step count is a chip.
      sub={summary}
      chip={summary ? undefined : stepCount}
      scrollBody
      body={
        <>
          {interactive ? (
            <QuestionTimerRow
              countdownMs={countdownMs}
              onExpire={() => onApprove?.()}
              onToggleTimer={onTimerToggle}
            />
          ) : null}
          {stepViews.length > 0 ? <TaskCard title="" steps={stepViews} /> : null}
          <Markdown source={plan} />
        </>
      }
      meta={
        interactive
          ? id !== undefined
            ? `plan/#${id}`
            : undefined
          : structuredCardMeta(result, ok, "Waiting for plan approval…")
      }
      primaryLabel={interactive ? t("thread.approve") : undefined}
      onPrimary={onApprove}
      secondaryLabel={interactive ? t("thread.cancel") : undefined}
      onSecondary={onCancel}
      tertiaryLabel={interactive ? t("thread.refine") : undefined}
      onTertiary={onRefine}
      anchor={anchor}
    />
  );
}

export function CheckpointApprovalCard({
  c,
  onContinue,
  onRevise,
  onStop,
}: {
  c: PendingCheckpoint;
  onContinue: () => void;
  onRevise: () => void;
  onStop: () => void;
}) {
  useLang();
  return (
    <ApprovalCard
      kind={t("thread.checkpointKind")}
      tone="brand"
      title={c.title ?? t("thread.checkpointTitle", { completed: c.completed, total: c.total })}
      chip={t("thread.checkpointSub", { completed: c.completed, total: c.total })}
      scrollBody
      body={
        <>
          <Markdown source={c.result} />
          {c.notes ? (
            <div style={{ marginTop: 8, fontSize: "var(--fs-11-5)", color: "var(--muted)" }}>
              <Markdown source={c.notes} />
            </div>
          ) : null}
        </>
      }
      meta={`checkpoint · ${c.stepId}`}
      primaryLabel={t("thread.continue")}
      secondaryLabel={t("thread.stop")}
      tertiaryLabel={t("thread.revise")}
      onPrimary={onContinue}
      onSecondary={onStop}
      onTertiary={onRevise}
    />
  );
}

const PLAN_DIFF_MARK: Record<PlanStepChangeKind, string> = {
  added: "+",
  removed: "-",
  changed: "~",
  unchanged: " ",
};

function planDiffKindLabel(kind: PlanStepChangeKind): string {
  switch (kind) {
    case "added":
      return t("thread.planDiffAdded");
    case "removed":
      return t("thread.planDiffRemoved");
    case "changed":
      return t("thread.planDiffChanged");
    case "unchanged":
      return t("thread.planDiffUnchanged");
  }
}

function planDiffFieldLabel(field: PlanStepFieldChange["field"]): string {
  switch (field) {
    case "title":
      return t("thread.planDiffFieldTitle");
    case "action":
      return t("thread.planDiffFieldAction");
    case "risk":
      return t("thread.planDiffFieldRisk");
  }
}

function PlanRewriteColumn({
  title,
  rows,
  side,
}: {
  title: string;
  rows: readonly PlanStepDiffRow[];
  side: "current" | "proposed";
}) {
  return (
    <section className="plan-rewrite-col" data-side={side}>
      <div className="plan-rewrite-head">
        <span>{title}</span>
        <span className="plan-rewrite-count">{rows.length}</span>
      </div>
      {rows.length === 0 ? (
        <div className="plan-rewrite-empty">
          {side === "current" ? t("thread.planDiffNoPrevious") : t("thread.planDiffNoProposed")}
        </div>
      ) : (
        <ul className="plan-rewrite-list">
          {rows.map((row, index) => (
            <li
              key={`${row.kind}-${row.step.id}-${index}`}
              className={`plan-diff-row plan-diff-${row.kind}`}
              data-side={side}
            >
              <span className="plan-diff-mark" aria-hidden="true">
                {PLAN_DIFF_MARK[row.kind]}
              </span>
              <div className="plan-diff-content">
                <div className="plan-diff-title">{row.step.title}</div>
                {row.step.action ? <div className="plan-diff-action">{row.step.action}</div> : null}
                <div className="plan-diff-meta">
                  {row.kind !== "unchanged" ? (
                    <span className="plan-diff-kind">{planDiffKindLabel(row.kind)}</span>
                  ) : null}
                  {row.step.risk ? (
                    <span className={`plan-diff-risk plan-diff-risk-${row.step.risk}`}>
                      [{row.step.risk}]
                    </span>
                  ) : null}
                </div>
                {side === "proposed" && row.kind === "changed" && row.fields?.length ? (
                  <ul className="plan-diff-fields">
                    {row.fields.map((field) => (
                      <li key={field.field}>
                        <span className="plan-diff-field">{planDiffFieldLabel(field.field)}</span>
                        {": "}
                        <s>{field.from}</s>
                        {" -> "}
                        <span>{field.to}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Render a `revise_plan` rewrite as two columns, the plan as it stands and the plan
 *  the tool proposes. Rows stay in each plan's own order so a reader compares the two
 *  checklists directly instead of reconstructing them from a merged diff. */
function PlanRewriteDiff({
  previousSteps,
  steps,
}: {
  previousSteps?: PlanStep[];
  steps: PlanStep[];
}) {
  const before = previousSteps ?? [];
  const rows = diffPlanSteps(before, steps);
  const byId = new Map(rows.map((row) => [row.step.id, row] as const));
  const current = before.map((step): PlanStepDiffRow => {
    const row = byId.get(step.id);
    if (!row) return { kind: "removed", step };
    return row.kind === "changed" ? { kind: "changed", step, fields: row.fields } : row;
  });
  const proposed = steps.map(
    (step): PlanStepDiffRow => byId.get(step.id) ?? { kind: "added", step },
  );
  const counts = countPlanStepDiff(rows);
  return (
    <div className="plan-rewrite">
      <div className="plan-rewrite-summary">
        {t("thread.planDiffSummary", {
          added: counts.added,
          changed: counts.changed,
          removed: counts.removed,
        })}
      </div>
      <div className="plan-rewrite-grid">
        <PlanRewriteColumn title={t("thread.planDiffCurrent")} rows={current} side="current" />
        <PlanRewriteColumn title={t("thread.planDiffProposed")} rows={proposed} side="proposed" />
      </div>
    </div>
  );
}

export function RevisionApprovalCard({
  r,
  onAccept,
  onReject,
  onTimerToggle,
}: {
  r: PendingRevision;
  onAccept: () => void;
  onReject: () => void;
} & Pick<PickerTimerProps, "onTimerToggle">) {
  useLang();
  return (
    <ApprovalCard
      kind={t("thread.planRevisionKind")}
      tone="warn"
      title={t("thread.rewritePlan")}
      chip={t("thread.keepSteps", { n: r.remainingSteps.length })}
      scrollBody
      body={
        <>
          <QuestionTimerRow
            countdownMs={r.countdownMs}
            onExpire={onAccept}
            onToggleTimer={onTimerToggle}
          />
          <div style={{ marginBottom: 8 }}>
            <Markdown source={r.reason} />
          </div>
          {r.summary ? (
            <div style={{ fontSize: "var(--fs-11-5)", color: "var(--muted)", marginBottom: 8 }}>
              <Markdown source={r.summary} />
            </div>
          ) : null}
          <PlanRewriteDiff previousSteps={r.previousSteps} steps={r.remainingSteps} />
        </>
      }
      meta={t("thread.revisionMeta")}
      primaryLabel={t("thread.approveRewrite")}
      secondaryLabel={t("thread.keepOriginal")}
      onPrimary={onAccept}
      onSecondary={onReject}
    />
  );
}

/** The prompt's "add to <scope> rules" action, or undefined when the daemon dropped it
 *  because that scope already carries a matching rule. Both the inline shell card and the
 *  confirm cards read this single source of truth. */
function ruleActionFor(
  prompt: ApprovalPrompt,
  scope: "workspace" | "global",
): ApprovalAction | undefined {
  return prompt.actions.find((a) => a.kind === "allow_always" && a.scope === scope);
}

function mapTone(tone: ApprovalPrompt["tone"]): import("./extra-cards").CardTone {
  switch (tone) {
    case "error":
      return "danger";
    case "accent":
      return "brand";
    default:
      return tone;
  }
}

export function ConfirmApprovalCard({
  prompt,
  onAllow,
  onDeny,
  onAddWorkspaceRule,
  onAddGlobalRule,
}: {
  prompt: ApprovalPrompt;
  onAllow: () => void;
  onDeny: () => void;
  onAddWorkspaceRule?: () => void;
  onAddGlobalRule?: () => void;
}) {
  useLang();
  const allowAction = prompt.actions.find((a) => a.kind === "allow_once");
  const workspaceRule = ruleActionFor(prompt, "workspace");
  const globalRule = ruleActionFor(prompt, "global");
  const rejectAction = prompt.actions.find((a) => a.kind === "reject");
  return (
    <ApprovalCard
      kind={
        prompt.kind === "email"
          ? t("thread.emailConfirmationKind")
          : t("thread.shellConfirmationKind")
      }
      tone={mapTone(prompt.tone)}
      title={prompt.title}
      chip={prompt.subtitle}
      preview={
        prompt.kind === "email" ? (
          <>
            <PreText>
              {Object.entries(prompt.meta ?? {}).map(([key, value]) => (
                <div key={key}>
                  <strong>{key}:</strong> {value}
                </div>
              ))}
            </PreText>
            {prompt.preview ? (
              <div style={{ marginTop: 8 }}>
                <Markdown source={prompt.preview} />
              </div>
            ) : null}
          </>
        ) : (
          <>
            <span style={{ color: "var(--accent)" }}>$</span>{" "}
            {sanitizeTerminalText(prompt.preview ?? prompt.subtitle ?? "")}
          </>
        )
      }
      meta={prompt.kind === "email" ? t("thread.emailConfirmationMeta") : undefined}
      primaryLabel={allowAction?.label ?? t("thread.execute")}
      secondaryLabel={rejectAction?.label ?? t("thread.reject")}
      tertiaryLabel={workspaceRule?.label}
      quaternaryLabel={globalRule?.label}
      onPrimary={onAllow}
      onSecondary={onDeny}
      onTertiary={workspaceRule ? onAddWorkspaceRule : undefined}
      onQuaternary={globalRule ? onAddGlobalRule : undefined}
    />
  );
}

export function PathAccessApprovalCard({
  prompt,
  onAllow,
  onDeny,
  onAddWorkspaceRule,
  onAddGlobalRule,
}: {
  prompt: ApprovalPrompt;
  onAllow: () => void;
  onDeny: () => void;
  onAddWorkspaceRule?: () => void;
  onAddGlobalRule?: () => void;
}) {
  useLang();
  const intent = String(prompt.data?.intent ?? "read");
  const isWrite = intent === "write";
  const allowAction = prompt.actions.find((a) => a.kind === "allow_once");
  const workspaceRule = ruleActionFor(prompt, "workspace");
  const globalRule = ruleActionFor(prompt, "global");
  const rejectAction = prompt.actions.find((a) => a.kind === "reject");
  return (
    <ApprovalCard
      kind={prompt.kind === "edit" ? t("thread.editConfirmationKind") : t("thread.pathAccessKind")}
      tone={mapTone(prompt.tone)}
      title={prompt.title}
      chip={prompt.subtitle}
      preview={
        <>
          <div>{sanitizeTerminalText(prompt.preview ?? prompt.subtitle ?? "")}</div>
          {prompt.meta?.sandboxRoot ? (
            <div style={{ color: "var(--muted)", marginTop: 4 }}>
              workspace: {prompt.meta.sandboxRoot}
            </div>
          ) : null}
        </>
      }
      primaryLabel={
        allowAction?.label ?? (isWrite ? t("thread.allowWrite") : t("thread.allowRead"))
      }
      secondaryLabel={rejectAction?.label ?? t("thread.reject")}
      tertiaryLabel={workspaceRule?.label}
      quaternaryLabel={globalRule?.label}
      onPrimary={onAllow}
      onSecondary={onDeny}
      onTertiary={workspaceRule ? onAddWorkspaceRule : undefined}
      onQuaternary={globalRule ? onAddGlobalRule : undefined}
    />
  );
}

/** Countdown + enable/disable toggle shared by every picker card: ask_choice, plan
 *  confirmation and plan revision. Renders nothing without a window, so a card
 *  never claims a disabled timer it never had. */
function QuestionTimerRow({
  countdownMs,
  onExpire,
  onToggleTimer,
}: {
  countdownMs?: number;
  onExpire: () => void;
  /** Notifies the backend to pause/resume its matching auto-resolve timer so
   *  the two clocks never desync. */
  onToggleTimer?: (enabled: boolean) => void;
}) {
  useLang();
  const [timerDisabled, setTimerDisabled] = useState(false);
  const remaining = useAutoApproveCountdown(timerDisabled ? undefined : countdownMs, onExpire);
  if (!countdownMs) return null;
  const active = !timerDisabled;
  return (
    <div
      className="ap-timer"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        marginBottom: 2,
        fontSize: "var(--fs-11-5)",
        color: active ? "var(--tone-warn)" : "var(--muted)",
      }}
    >
      <span>
        {active
          ? t("thread.autoApproveIn", { n: remaining ?? 0 })
          : t("thread.questionTimerDisabled")}
      </span>
      <button
        type="button"
        className="mini-btn"
        style={{ fontSize: "var(--fs-11)", cursor: "pointer", padding: "1px 6px" }}
        onClick={() => {
          const next = !timerDisabled;
          setTimerDisabled(next);
          onToggleTimer?.(!next);
        }}
      >
        {timerDisabled ? t("thread.enableTimer") : t("thread.disableTimer")}
      </button>
    </div>
  );
}

function ChoiceOptionText({
  option,
  chosen,
}: {
  option: { id: string; title: string; summary?: string };
  chosen: boolean;
}) {
  return (
    <div>
      <div style={{ fontWeight: 600 }}>
        {option.title}
        {chosen ? " ✓" : ""}
      </div>
      {option.summary ? (
        <div style={{ fontSize: "var(--fs-11)", color: "var(--muted)", marginTop: 2 }}>
          {option.summary}
        </div>
      ) : null}
    </div>
  );
}

export function ChoiceApprovalCard({
  question,
  options,
  countdownMs,
  result,
  ok,
  onPick,
  onCancel,
  onTimerToggle,
  anchor,
}: {
  question: string;
  options: { id: string; title: string; summary?: string }[];
  result?: string;
  ok?: boolean;
  onPick?: (optionId: string) => void;
  onCancel?: () => void;
  anchor?: string;
} & PickerTimerProps) {
  useLang();
  const interactive = Boolean(onPick);
  const selected = selectedChoiceId(result);
  const firstOptionId = options[0]?.id;
  return (
    <ApprovalCard
      kind={t("thread.userChoiceKind")}
      tone={interactive ? "info" : structuredCardTone(result, ok)}
      title={<InlineMarkdown source={question} />}
      chip={t("thread.optionCount", { count: options.length })}
      body={
        <>
          {interactive ? (
            <QuestionTimerRow
              countdownMs={countdownMs}
              onExpire={() => {
                if (firstOptionId) onPick?.(firstOptionId);
              }}
              onToggleTimer={onTimerToggle}
            />
          ) : null}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {options.map((option) =>
              interactive ? (
                <button
                  key={option.id}
                  type="button"
                  className="btn"
                  style={{ justifyContent: "flex-start", textAlign: "left" }}
                  onClick={() => onPick?.(option.id)}
                >
                  <ChoiceOptionText option={option} chosen={false} />
                </button>
              ) : (
                <div
                  key={option.id}
                  className="btn"
                  data-selected={option.id === selected}
                  style={{
                    justifyContent: "flex-start",
                    textAlign: "left",
                    opacity: selected && option.id !== selected ? 0.55 : 1,
                  }}
                >
                  <ChoiceOptionText option={option} chosen={option.id === selected} />
                </div>
              ),
            )}
          </div>
        </>
      }
      meta={interactive ? undefined : structuredCardMeta(result, ok, "Waiting for your choice…")}
      primaryLabel={interactive ? t("thread.cancel") : undefined}
      onPrimary={interactive ? onCancel : undefined}
      anchor={anchor}
    />
  );
}

export function activePlanToTaskSteps(plan: ActivePlan): TaskStepView[] {
  const done = new Set(plan.completedStepIds);
  return plan.steps.map((s, i) => ({
    n: String(i + 1),
    state: done.has(s.id) ? "done" : i === plan.completedStepIds.length ? "running" : "queued",
    label: s.title,
    hint: s.action,
    durationLabel: undefined,
  }));
}

export function ActivePlanTaskCard({ plan, anchor }: { plan: ActivePlan; anchor?: string }) {
  useLang();
  return (
    <TaskCard
      title={t("thread.activePlan")}
      subtitle={plan.summary}
      steps={activePlanToTaskSteps(plan)}
      anchor={anchor}
    />
  );
}
