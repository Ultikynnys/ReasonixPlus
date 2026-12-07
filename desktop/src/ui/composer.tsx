import {
  DEFAULT_MODEL,
  type ModelOwnerHints,
  clampReasoningEffort,
  messageOf,
  modelDisplayLabel,
  providerString,
} from "@reasonix/core-utils";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  type ChangeEvent,
  Fragment,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type React from "react";
import type { QueuedSend } from "../App";
import { revealInExplorer } from "../Markdown";
import { recordFrontendFailure } from "../diagnostics";
import { type TKey, t } from "../i18n";
import { I } from "../icons";
import { isAudioVideoPath, isImagePath, resolveImagePath } from "../image-attach";
import {
  HAS_DECLARED_PROVIDERS,
  MODEL_CATALOG_GROUP_LABELS,
  type ProviderCatalogKey,
  type ProviderCatalogView,
  deriveModelCatalog,
  modelProviderHints,
} from "../model-catalog";
import { type ModelCost, modelCost } from "../model-cost";
import {
  type ModelTarget,
  readModelTarget,
  resolveModelTarget,
  writeModelTarget,
} from "../model-target";
import {
  BUILTIN_QUICK_SENDS,
  type EditMode,
  type QuickSend,
  type ReasoningEffort,
  type UserImageAttachment,
} from "../protocol";
import { useRateClock } from "../rate-clock";
import { AudioRecorder, type AudioRecordingProgress } from "../voice/audio-recorder";
import { getSelectedAudioInputDeviceId } from "../voice/device";
import { getVoiceModelOption } from "../voice/model-registry";
import { type VoiceRunOutcome, VoiceTrace, type VoiceTraceRecord } from "../voice/trace";
import { speechTranscriber } from "../voice/transcriber";
import { TRANSCRIBE_WINDOW_SECONDS, windowSecondsLabel } from "../voice/windows";
import { toWorkspaceRelative } from "../workspace-path";
import type { ComposerDraft } from "./composer-draft";
import { DEFAULT_COMPOSER_ROWS } from "./composer-sizing";
import { CostBadge } from "./cost-badge";
import { activationHandler } from "./keyboard";
import { StuckLabel, TimerSpan } from "./live";
import { menuPopLeft } from "./menu-pop";
import { Shortcut } from "./shortcut";
import { StopButton, usePendingStop } from "./stop-button";
export type { EditMode, ReasoningEffort };

export type QueuedSendItem = string | QueuedSend;

type ModeEntry = { k: EditMode; label: TKey; icon: React.ReactNode; hint: TKey };

/** The composer's mutually-exclusive dropdowns — at most one is open at a time. */
type MenuId = "model" | "effort" | "mode" | "quick";

/** What the model menu needs for one target: its name, the model it holds and where a
 *  pick goes. One entry per target drives both the band and the list. */
interface ModelTargetEntry {
  target: ModelTarget;
  label: string;
  model: string;
  pick: (model: string) => void;
}

/** The one width every composer dropdown opens at: the pills sit in a row, so their
 *  menus read as one family instead of sizing themselves per control. */
const MENU_WIDTH = 320;

const EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

/** Clamp a video fps input to MiMo's documented 0.1–10 range (default 2). */
function clampVideoFps(raw: string): number {
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return 2;
  return Math.min(10, Math.max(0.1, n));
}

/** A window that produces no completion within this budget is treated as wedged. */
const TRANSCRIBE_WINDOW_TIMEOUT_MS = 120_000;

/** The host allows 300 s to load a model, and the first window's call carries that
 *  load plus its own generation, so the start budget is both deadlines together. */
const TRANSCRIBE_INIT_TIMEOUT_MS = TRANSCRIBE_WINDOW_TIMEOUT_MS + 300_000;

/** Distinguishes two runs started in the same millisecond. */
let voiceRunSeq = 0;

/** Voice progress as the composer renders it: the live recording position while the
 *  microphone is open, the window a transcription is decoding afterwards. */
interface VoiceProgressView {
  /** 1-based window. */
  window: number;
  /** Windows in the recording; null while recording, since it is still open. */
  windows: number | null;
  /** Seconds inside the current window. */
  windowSeconds: number;
  /** Length of the current window. */
  windowLengthSeconds: number;
  /** Recording length in seconds. */
  totalSeconds: number;
  /** Seconds of the recording transcribed so far; null while recording. */
  processedSeconds: number | null;
  /** Measured decode time of the current window; null while recording. */
  decodeMs: number | null;
}

const MODE_INFO: ModeEntry[] = [
  {
    k: "read-only",
    label: "editMode.readOnly",
    icon: <I.list size={11} />,
    hint: "editMode.readOnlyHint",
  },
  {
    k: "follow",
    label: "editMode.follow",
    icon: <I.shield size={11} />,
    hint: "editMode.followHint",
  },
  {
    k: "never-ask",
    label: "editMode.neverAsk",
    icon: <I.warn size={11} />,
    hint: "editMode.neverAskHint",
  },
];

/** The keys the composer answers to. Always on show above the card, right-aligned in
 *  whichever band is up, and in a band of their own when nothing else is. */
function KeyHints({ busy }: { busy: boolean }) {
  return (
    <span className="band-hints">
      <span>
        <Shortcut keys={["enter"]} /> {t(busy ? "composer.queue" : "composer.send")}
      </span>
      <span>
        {busy ? (
          <>
            <Shortcut keys={["esc"]} /> {t("composer.interrupt")}
          </>
        ) : (
          <>
            <Shortcut keys={["shift", "enter"]} /> {t("composer.newline")}
          </>
        )}
      </span>
    </span>
  );
}

/** The edit gate as one pill: only the active mode shows, and the three sit behind a
 *  menu. It keeps the segmented control's colours, so the state still reads at a
 *  glance without three segments taking the composer's width. */
function ModePill({
  mode,
  open,
  onToggle,
  onSelect,
  wrapRef,
}: {
  mode: EditMode;
  open: boolean;
  onToggle: () => void;
  onSelect: (mode: EditMode) => void;
  wrapRef: (el: HTMLDivElement | null) => void;
}) {
  const current = MODE_INFO.find((m) => m.k === mode) ?? MODE_INFO[1]!;
  return (
    <div ref={wrapRef} className="model-pill-wrap">
      <button
        type="button"
        className="model-pill mode-pill"
        data-pill-tag="G"
        data-k={mode}
        onClick={onToggle}
        title={t(current.hint)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {current.icon}
        <span>{t(current.label)}</span>
        <I.chev size={10} />
      </button>
      {open ? (
        <MenuPop width={MENU_WIDTH}>
          <MenuHeader label={t("editMode.label")} />
          <div className="popup-list">
            {MODE_INFO.map((m) => (
              <MenuRow
                key={m.k}
                label={t(m.label)}
                desc={t(m.hint)}
                active={m.k === mode}
                onPick={() => onSelect(m.k)}
              />
            ))}
          </div>
        </MenuPop>
      ) : null}
    </div>
  );
}

export function StoredComposer({
  draftStore,
  ...props
}: Omit<React.ComponentProps<typeof Composer>, "draft" | "setDraft"> & {
  draftStore: ComposerDraft;
}) {
  const draft = useSyncExternalStore(draftStore.subscribe, draftStore.getSnapshot);
  return <Composer {...props} draft={draft} setDraft={draftStore.setDraft} />;
}

/** One model pill: the box, the truncating label, the cost badge and the trigger. Its
 *  dropdown content is supplied by the caller, because one pill offers both the agent
 *  and subagent targets behind tabs. */
function ModelPickerPill({
  tag,
  title,
  label,
  cost,
  open,
  onToggle,
  wrapRef,
  menu,
}: {
  /** Corner notch letter naming the model the closed pill shows: M for the agent
   *  model. The subagent target lives in the dropdown's tab. */
  tag: string;
  /** The pill's tooltip. */
  title: string;
  label: string;
  /** What this model costs against the declared baseline, when its price is published. */
  cost?: ModelCost | null;
  open: boolean;
  onToggle: () => void;
  wrapRef: (el: HTMLDivElement | null) => void;
  /** Popup content, rendered inside the shared menu shell. */
  menu: React.ReactNode;
}) {
  return (
    <div ref={wrapRef} className="model-pill-wrap">
      <button
        type="button"
        className="model-pill"
        data-pill-tag={tag}
        onClick={onToggle}
        title={title}
      >
        {/* Same label recipe as the effort and gate pills: one fixed size, ellipsized,
            with the full id in the title. */}
        <span title={label}>{label}</span>
        <CostBadge cost={cost} />
        <I.chev size={10} />
      </button>
      {open ? <MenuPop width={MENU_WIDTH}>{menu}</MenuPop> : null}
    </div>
  );
}

/** One target of the model picker. The chosen target carries a check in the header's
 *  own colour, so the switch reads as a menu choice without a brighter label or an
 *  accent line under its text. A lone target gets no marker: there is nothing to tell
 *  apart, so its band stays plain like every other menu title. */
function TargetTab({
  id,
  target,
  label,
  selected,
  marked,
  panelId,
  onTabChange,
  onTabKeyDown,
}: {
  id: string;
  target: ModelTarget;
  label: string;
  selected: boolean;
  marked: boolean;
  panelId: string;
  onTabChange: (tab: ModelTarget) => void;
  onTabKeyDown: (e: KeyboardEvent<HTMLButtonElement>, from: ModelTarget) => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={id}
      className="model-menu-tab"
      data-model-tab={target}
      aria-selected={selected}
      aria-controls={panelId}
      tabIndex={selected ? 0 : -1}
      onClick={() => onTabChange(target)}
      onKeyDown={(e) => onTabKeyDown(e, target)}
    >
      {marked ? (
        // Hidden, the marker still holds its slot, so switching never shifts the labels.
        <span className="model-menu-tab-tick" aria-hidden="true">
          <I.check size={11} />
        </span>
      ) : null}
      {label}
    </button>
  );
}

/** The main pill's dropdown: one catalog, two targets. The agent model is always
 *  offered; the subagent tab exists only for a session minted with subagents, which
 *  is a capability frozen at chat creation. */
function ModelPickerMenu({
  tab,
  onTabChange,
  subagentsEnabled,
  agentModel,
  subagentModel,
  onPickAgent,
  onPickSubagent,
  listProps,
}: {
  /** Already resolved against the chat's capability: the band cannot open on a target
   *  the list below does not offer. */
  tab: ModelTarget;
  onTabChange: (tab: ModelTarget) => void;
  subagentsEnabled: boolean;
  agentModel: string;
  subagentModel: string;
  onPickAgent: (model: string) => void;
  onPickSubagent: (model: string) => void;
  listProps: Omit<React.ComponentProps<typeof ModelList>, "activeModel" | "onPick">;
}) {
  const panelId = useId();
  const tabId = (target: ModelTarget) => `${panelId}-${target}`;
  // One list drives the band, the panel's label and the picker: a target cannot be
  // offered by the header and routed somewhere else. The subagent entry exists only
  // for a session minted with subagents, a capability frozen at chat creation.
  const agentTarget: ModelTargetEntry = {
    target: "agent",
    label: t("composer.agentModel"),
    model: agentModel,
    pick: onPickAgent,
  };
  const targets: ModelTargetEntry[] = [
    agentTarget,
    ...(subagentsEnabled
      ? [
          {
            target: "subagent" as const,
            label: t("composer.subagentModel"),
            model: subagentModel,
            pick: onPickSubagent,
          },
        ]
      : []),
  ];
  // A tab that is no longer offered falls back to the agent model instead of leaving
  // the picker on a target it does not show.
  const active = targets.find((entry) => entry.target === tab) ?? agentTarget;
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, from: ModelTarget) => {
    if (targets.length < 2 || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    const index = targets.findIndex((entry) => entry.target === from);
    const step = e.key === "ArrowRight" ? 1 : -1;
    const next = targets[(index + step + targets.length) % targets.length]!;
    onTabChange(next.target);
    e.currentTarget
      .closest('[role="tablist"]')
      ?.querySelector<HTMLButtonElement>(`[data-model-tab="${next.target}"]`)
      ?.focus();
  };
  return (
    <>
      <div className="model-menu-tabs" role="tablist">
        {targets.map((entry) => (
          <TargetTab
            key={entry.target}
            id={tabId(entry.target)}
            target={entry.target}
            label={entry.label}
            selected={entry.target === active.target}
            marked={targets.length > 1}
            panelId={panelId}
            onTabChange={onTabChange}
            onTabKeyDown={onTabKeyDown}
          />
        ))}
      </div>
      <ModelList
        activeModel={active.model}
        onPick={active.pick}
        {...listProps}
        panelProps={{
          id: panelId,
          role: "tabpanel",
          "aria-labelledby": tabId(active.target),
        }}
      />
    </>
  );
}

export function Composer({
  draft,
  setDraft,
  onSend,
  quickSends,
  activeQuickSendId,
  onPickQuickSend,
  onAbort,
  disabled,
  shortcutsActive = true,
  expanded = false,
  onToggleExpanded,
  busy,
  busyLabel,
  stuckLabel,
  modelLabel,
  subagentModelLabel = DEFAULT_MODEL,
  subagentsEnabled = false,
  sessionName,
  reasoningEffort,
  supportedEfforts,
  onModelChange,
  onSubagentModelChange = () => {},
  onEffortChange,
  editMode,
  onEditModeChange,
  /** Dynamically fetched Ollama models (`GET {base}/models`) — rendered as a scrollable
   *  group under the known models so the hundreds Ollama offers stay browsable. */
  ollamaModels,
  ollamaModelsError,
  ollamaHiddenCount,
  ollamaVisionModels,
  onRefreshOllamaModels,
  antigravityModels,
  antigravityModelsError,
  onRefreshAntigravityModels,
  opencodeModels,
  opencodeModelsError,
  opencodeVisionModels,
  onRefreshOpencodeModels,
  onRefreshProviderCatalogs,
  enabledModels,
  providerCatalogs,
  textareaRef,
  workspaceDir,
  queuedSends,
  onQueueWhileBusy,
  onDequeueSend,
  onEditQueuedSend,
  onSendQueuedNow,
  pendingImages,
  onRemoveImage,
  imageCapable,
  mediaCapable,
  onPasteImage,
  onImageRejected,
  onPickImage,
  onPickMedia,
  onUpdateMedia,
  onVoiceError,
  onVoiceEvent,
  voiceAvailable = true,
}: {
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  onSend: (text?: string | QueuedSend) => void;
  /** Every selectable quick send (built-ins + customs) — drives the quick-send dropdown,
   *  the only surface that renders `shorthand`; sends and chat carry `message`. */
  quickSends?: QuickSend[];
  /** The row the dropdown marks as the composer's default. */
  activeQuickSendId?: string;
  /** Persist a newly picked default, called alongside the send itself. */
  onPickQuickSend?: (id: string) => void;
  onAbort: () => void;
  disabled?: boolean;
  /** Gate for this composer's own hotkeys (Ctrl+Q, Ctrl+1-9): every tab keeps a
   *  live composer mounted, so an inactive one must stay mute. */
  shortcutsActive?: boolean;
  /** The composer owns the main area instead of sharing it with the transcript. */
  expanded?: boolean;
  /** Toggles that; omitted, the control does not render at all. */
  onToggleExpanded?: () => void;
  busy?: boolean;
  /** Drives the status row above the card while the agent is running — typically "Reasoning" or "Calling tool: <name>". */
  busyLabel?: string;
  /** Renders the "stuck Ns" hint once the turn has been silent this long. The 1s
   *  poll lives inside StuckLabel so the conversation never re-renders per second. */
  stuckLabel?: { sinceMs: number; render: (sec: number) => React.ReactNode };
  modelLabel: string;
  /** Subagent model shown in the menu's subagent tab. Defaults to the shared model default. */
  subagentModelLabel?: string;
  /** The chat this composer edits. The model pill's target is remembered per session, so
   *  switching tabs or chats restores the target that chat last used. */
  sessionName?: string;
  /** Whether this session was minted with the subagent tool. Without the tool the
   *  subagent model has nothing to spawn, so its tab is hidden rather than
   *  disabled — the capability is frozen at chat creation, never toggled here. */
  subagentsEnabled?: boolean;
  reasoningEffort: ReasoningEffort;
  /** Effort levels the active model accepts. The menu offers only these and
   *  the pill shows the clamped value. Undefined = all levels apply; empty =
   *  the model has no effort control (pill disabled). */
  supportedEfforts?: readonly ReasoningEffort[];
  onModelChange: (model: string) => void;
  /** Called when the user picks a model in the subagent tab. */
  onSubagentModelChange?: (model: string) => void;
  onEffortChange: (effort: ReasoningEffort) => void;
  editMode: EditMode;
  onEditModeChange: (mode: EditMode) => void;
  /** Dynamically fetched Ollama models (raw ids, e.g. `llama3.1:latest`). */
  ollamaModels?: string[];
  /** Why the fetch failed — replaces the list so the failure isn't silent. */
  ollamaModelsError?: string;
  /** Models hidden because the account's plan doesn't cover them. */
  ollamaHiddenCount?: number;
  /** Re-query the Ollama model list. The picker calls this when it opens, so the
   *  list is current without a refresh button. */
  onRefreshOllamaModels?: () => void;
  /** Prefixed vision-capable Ollama ids (`ollama/llava`) — shown as a badge. */
  ollamaVisionModels?: ReadonlySet<string>;
  /** Exact model ids returned by the signed-in Antigravity account. */
  antigravityModels?: string[];
  /** Why the latest Antigravity auth or model refresh failed. */
  antigravityModelsError?: string;
  /** Re-fetch the signed-in account's Antigravity model ids. */
  onRefreshAntigravityModels?: () => void;
  opencodeModels?: string[];
  opencodeModelsError?: string;
  opencodeVisionModels?: ReadonlySet<string>;
  /** False when free OpenCode ids cannot be served here, so the picker omits them. */
  freeTierReady?: boolean;
  /** Re-query the models.dev catalog when the picker opens (see `onRefreshOllamaModels`). */
  onRefreshOpencodeModels?: () => void;
  /** Re-query every provider's discovery catalog (models-endpoint providers). */
  onRefreshProviderCatalogs?: () => void;
  providerCatalogs?: Partial<Record<ProviderCatalogKey, ProviderCatalogView>>;
  /** Model ids offered by every picker (opt-in allow-list — unlisted models
   *  are hidden). Global persistent setting (`enabledModels` in config.json),
   *  edited from Settings → Models. */
  enabledModels?: string[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  workspaceDir?: string;
  /** Messages typed while busy=true; rendered as removable chips above the textarea and auto-drained FIFO on turn-complete. */
  queuedSends?: QueuedSendItem[];
  /** Called when the user presses Enter or quick send while busy with a non-empty draft, payload, or pending images. Owns clearing the draft and images. */
  onQueueWhileBusy?: (
    send: string | QueuedSend,
    images?: { id: string; thumbnail: string; wire?: UserImageAttachment }[],
  ) => void;
  onDequeueSend?: (index: number) => void;
  /** Brings a queued message back into the composer to edit — removes it from the queue and restores its text + images. */
  onEditQueuedSend?: (index: number) => void;
  /** Sends ONE queued message immediately — the app promotes it to the queue head and,
   *  while a turn is running, stops that turn so the drain fires this message next. */
  onSendQueuedNow?: (index: number) => void;
  /** Vision attachments queued for the next send (ChatGPT models only). */
  pendingImages?: { id: string; thumbnail: string; wire?: UserImageAttachment }[];
  onRemoveImage?: (id: string) => void;
  /** True when the active model accepts image content (gpt-*). */
  imageCapable?: boolean;
  /** Vision path for clipboard images — bytes downscaled and attached. */
  onPasteImage?: (file: File) => Promise<void>;
  /** Fired when a paste is dropped because the active model can't accept
   *  image attachments. Lets the app explain and point at vision models. */
  onImageRejected?: () => void;
  /** Vision path for picked/dropped image paths — daemon reads the bytes. */
  onPickImage?: (path: string) => void;
  /** True when the active model accepts MiMo audio/video attachments. */
  mediaCapable?: boolean;
  /** MiMo path for picked/dropped audio/video paths — daemon reads the bytes. */
  onPickMedia?: (path: string) => void;
  /** Updates per-attachment video settings (MiMo fps / resolution). */
  onUpdateMedia?: (
    id: string,
    patch: { fps?: number; mediaResolution?: "default" | "max" },
  ) => void;
  /** Surfaces every voice-input failure as a durable in-chat error notice. */
  onVoiceError: (message: string) => void;
  /** Records one voice run in the Events tab: its steps, timings and outcome. */
  onVoiceEvent: (event: VoiceTraceRecord) => void;
  /** True when at least one voice model is downloaded — the voice button is
   *  disabled (grayed out) when none are installed. */
  voiceAvailable?: boolean;
}) {
  const effortControlDisabled = supportedEfforts !== undefined && supportedEfforts.length === 0;
  const efforts = supportedEfforts && supportedEfforts.length > 0 ? supportedEfforts : EFFORTS;
  const displayEffort =
    supportedEfforts && supportedEfforts.length > 0
      ? (clampReasoningEffort(supportedEfforts, reasoningEffort) ?? reasoningEffort)
      : reasoningEffort;
  // The interrupt button throbs while an abort is in flight, clearing once the
  // turn actually stops.
  const [interrupting, startInterrupt] = usePendingStop(!busy);
  // One popup at a time from a single source of truth: `openMenu` names the only
  // menu that can be open, so opening one closes the others by itself.
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  // Which target the model pill's band is on. It belongs to the chat, not the tab: the
  // choice is stored per session, so a rebuild or a sibling tab shows the same target.
  const [modelTab, setModelTab] = useState<ModelTarget>(() =>
    readModelTarget(window.localStorage, sessionName),
  );
  const menuWraps = useRef<Partial<Record<MenuId, HTMLDivElement | null>>>({});
  const chooseModelTarget = (next: ModelTarget) => {
    setModelTab(next);
    writeModelTarget(window.localStorage, sessionName, next);
  };
  // The pill shows the target it will edit: that target's model, and the notch letter
  // that names it, so the closed control never claims to hold the other one.
  const modelTarget = resolveModelTarget(modelTab, subagentsEnabled);
  const pillModel = modelTarget === "subagent" ? subagentModelLabel : modelLabel;
  const toggleMenu = (id: MenuId) => {
    setOpenMenu((cur) => (cur === id ? null : id));
  };
  const closeMenu = () => setOpenMenu(null);
  // Every model list the picker shows comes from an endpoint we query, so opening the
  // picker re-queries them: the lists are current without a refresh button. Each source
  // keeps its own cache window in the backend, so reopening inside that window is free.
  useEffect(() => {
    if (openMenu !== "model") return;
    onRefreshOllamaModels?.();
    onRefreshOpencodeModels?.();
    onRefreshProviderCatalogs?.();
  }, [openMenu, onRefreshOllamaModels, onRefreshOpencodeModels, onRefreshProviderCatalogs]);
  // A pill's wrapper doubles as its menu's outside-click boundary, so the ref that
  // registers it is the only thing each wrapper needs to declare.
  const anchor = (id: MenuId) => (el: HTMLDivElement | null) => {
    menuWraps.current[id] = el;
  };
  // macOS Chinese IME fires compositionend BEFORE the confirm keydown.
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const historyRef = useRef<string[]>([]);
  const [browseIdx, setBrowseIdx] = useState(-1);
  const savedDraftRef = useRef("");

  useEffect(() => {
    if (openMenu === null) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      for (const wrap of Object.values(menuWraps.current)) {
        if (wrap?.contains(target)) return;
      }
      setOpenMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [openMenu]);

  // A session switch can take the subagent tab away. Follow the bound chat when it
  // changes, and re-read when this tab becomes the visible one: a sibling tab on the
  // same chat writes the same key, so the stored choice is the shared truth.
  useEffect(() => {
    if (!shortcutsActive) return;
    setModelTab(readModelTarget(window.localStorage, sessionName));
  }, [sessionName, shortcutsActive]);

  const attachFile = async () => {
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        defaultPath: workspaceDir,
      });
      if (typeof picked !== "string" || !picked) return;
      if (imageCapable && onPickImage && isImagePath(picked)) {
        onPickImage(resolveImagePath(picked, workspaceDir));
        return;
      }
      if (mediaCapable && onPickMedia && isAudioVideoPath(picked)) {
        onPickMedia(resolveImagePath(picked, workspaceDir));
        return;
      }
      const rel = toWorkspaceRelative(picked, workspaceDir);
      setDraft((current) => (current ? `${current.replace(/\s+$/, "")} ${rel} ` : `${rel} `));
      textareaRef.current?.focus();
    } catch (err) {
      recordFrontendFailure("frontend.attach_failed", err);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.type.startsWith("image/"));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    if (imageCapable && onPasteImage) {
      try {
        await onPasteImage(file);
      } catch (err) {
        recordFrontendFailure("frontend.image_attach_failed", err);
      }
      return;
    }
    onImageRejected?.();
  };

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setDraft(e.target.value);
  };

  /** Recall history shared by typed sends and quick sends: trimmed, last 100 kept. */
  const rememberInHistory = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    historyRef.current.push(trimmed);
    if (historyRef.current.length > 100) historyRef.current.shift();
    setBrowseIdx(-1);
  };

  // Only the dropdown renders a quick send's shorthand; everything that leaves
  // the composer (chat bubble, queued chip, recall history) carries `message`,
  // because that is the text the model actually receives.
  const runQuickSend = (action: { message: string }) => {
    if (disabled) return;
    // The draft stays recallable; the send is remembered as the message (never
    // the shorthand), so ↑ can't resurrect a truncated command.
    rememberInHistory(draft);
    rememberInHistory(action.message);
    setDraft("");
    const send: QueuedSend = { text: action.message };
    if (busy) {
      if (onQueueWhileBusy) {
        onQueueWhileBusy(send);
      }
    } else {
      onSend(send);
    }
  };

  // The daemon always sends the built-ins with the customs, so the fallback only
  // covers a daemon that predates the quick-sends list.
  const quickSendOptions: QuickSend[] =
    quickSends && quickSends.length > 0 ? quickSends : [...BUILTIN_QUICK_SENDS];
  // One string per picker, shared by its tooltip, its accessible name and its menu
  // header, so the three can never disagree.
  const quickSendTitle = t("composer.quickSendTitle");
  const effortTitle = t("composer.switchEffort");

  // Ctrl+Q toggles the quick-send dropdown; while it is open, Ctrl+1-9 sends that
  // numbered row through the composer's own submit funnel, so an engaged session
  // parks the command in the message queue instead of dropping it. The draft the
  // user is typing is left alone: the queued send carries its own text.
  // Registered once per active composer and read through a ref, because the app
  // rebuilds the quick-send list on every render and deps would re-subscribe per
  // keystroke.
  const quickHotkeys = useRef({ openMenu, disabled, options: quickSendOptions, send: onSend });
  quickHotkeys.current = { openMenu, disabled, options: quickSendOptions, send: onSend };
  useEffect(() => {
    if (!shortcutsActive) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const live = quickHotkeys.current;
      // A composer the session cannot take a send for (not ready) has no menu and
      // no sendable row, so both hotkeys stay inert rather than half-working.
      if (live.disabled) return;
      if (e.key === "q" || e.key === "Q") {
        e.preventDefault();
        setOpenMenu((cur) => (cur === "quick" ? null : "quick"));
        return;
      }
      // Digits only steer a menu the user can see: pressed blind they would queue
      // a command with no way to tell which one.
      if (live.openMenu !== "quick") return;
      const digit = e.key.length === 1 ? Number(e.key) : Number.NaN;
      if (!Number.isInteger(digit) || digit < 1 || digit > 9) return;
      e.preventDefault();
      const picked = live.options[digit - 1];
      if (!picked) return;
      live.send({ text: picked.message });
      setOpenMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcutsActive]);

  const navigateHistory = (dir: -1 | 1) => {
    const hist = historyRef.current;
    if (hist.length === 0) return;
    if (dir === -1) {
      const nextIdx = browseIdx + 1;
      if (nextIdx < hist.length) {
        if (browseIdx === -1) savedDraftRef.current = draft;
        setBrowseIdx(nextIdx);
        setDraft(hist[hist.length - 1 - nextIdx]);
      }
    } else {
      if (browseIdx > 0) {
        const nextIdx = browseIdx - 1;
        setBrowseIdx(nextIdx);
        setDraft(hist[hist.length - 1 - nextIdx]);
      } else if (browseIdx === 0) {
        setBrowseIdx(-1);
        setDraft(savedDraftRef.current);
      }
    }
  };

  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "transcribing">("idle");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceProgress, setVoiceProgress] = useState<VoiceProgressView | null>(null);
  const recorderRef = useRef<AudioRecorder | null>(null);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const transcribeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelReasonRef = useRef<"user" | "timeout" | null>(null);
  /** Latest report, so a stalled run names the window it stalled in. */
  const voiceProgressRef = useRef<VoiceProgressView | null>(null);
  /** Window whose budget is running, so the watchdog re-arms only on a new window. */
  const armedWindowRef = useRef(0);
  /** The run being recorded, null when no voice run is in flight. */
  const voiceTraceRef = useRef<VoiceTrace | null>(null);
  /** Which budget the watchdog is counting, so a stall names the right phase. */
  const watchdogBudgetRef = useRef<"init" | "window">("init");

  const reportVoiceProgress = (view: VoiceProgressView | null) => {
    voiceProgressRef.current = view;
    setVoiceProgress(view);
  };

  const clearTranscribeWatchdog = () => {
    if (transcribeTimerRef.current) {
      clearTimeout(transcribeTimerRef.current);
      transcribeTimerRef.current = null;
    }
    armedWindowRef.current = 0;
  };

  /** Starts (or restarts) the budget for the phase that is running. Re-armed when
   *  a window begins, never by a progress report, so a wedged window still ends. */
  const armTranscribeWatchdog = (budgetMs: number, phase: "init" | "window") => {
    if (transcribeTimerRef.current) clearTimeout(transcribeTimerRef.current);
    watchdogBudgetRef.current = phase;
    transcribeTimerRef.current = setTimeout(() => {
      cancelReasonRef.current = "timeout";
      transcribeAbortRef.current?.abort();
    }, budgetMs);
  };

  /** Writes the settled Events row and forgets the run; a no-op without one. */
  const settleVoiceRun = (outcome: VoiceRunOutcome) => {
    const trace = voiceTraceRef.current;
    if (!trace) return;
    voiceTraceRef.current = null;
    onVoiceEvent(trace.record(outcome));
  };

  useEffect(() => {
    return () => {
      recorderRef.current?.cancel();
      recorderRef.current = null;
      transcribeAbortRef.current?.abort();
      if (transcribeTimerRef.current) clearTimeout(transcribeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!voiceError) return;
    const timer = setTimeout(() => setVoiceError(null), 4000);
    return () => clearTimeout(timer);
  }, [voiceError]);

  const reportVoiceError = (stage: string, err: unknown) => {
    const reason = messageOf(err);
    const message = `Voice input failed during ${stage}: ${reason || "Unknown error."}`;
    setVoiceError(message);
    onVoiceError(message);
  };

  const handleToggleVoice = async () => {
    if (disabled) return;
    setVoiceError(null);

    if (voiceState === "transcribing") {
      // A click while transcribing cancels the in-flight recognition.
      cancelReasonRef.current = "user";
      transcribeAbortRef.current?.abort();
      return;
    }

    if (voiceState === "recording") {
      const recorder = recorderRef.current;
      if (!recorder) {
        reportVoiceError(
          "recording stop",
          new Error("The active microphone recorder was unavailable."),
        );
        settleVoiceRun("failed");
        setVoiceState("idle");
        return;
      }
      setVoiceState("transcribing");
      const controller = new AbortController();
      transcribeAbortRef.current = controller;
      cancelReasonRef.current = null;
      armTranscribeWatchdog(TRANSCRIBE_INIT_TIMEOUT_MS, "init");
      const trace = voiceTraceRef.current;
      let outcome: VoiceRunOutcome = "done";
      try {
        let audioData: Float32Array;
        let durationSeconds: number;
        try {
          const stopped = trace
            ? await trace.step("recording stop", () => recorder.stop())
            : await recorder.stop();
          audioData = stopped.audioData;
          durationSeconds = stopped.durationSeconds;
          recorderRef.current = null;
        } catch (err) {
          outcome = "failed";
          reportVoiceError("recording stop", err);
          return;
        }

        // The recording length is known before the first window report, so the
        // window count is shown from the start instead of after the first window.
        reportVoiceProgress({
          window: 1,
          windows: Math.max(1, Math.ceil(durationSeconds / TRANSCRIBE_WINDOW_SECONDS)),
          windowSeconds: 0,
          windowLengthSeconds: Math.min(TRANSCRIBE_WINDOW_SECONDS, durationSeconds),
          totalSeconds: durationSeconds,
          processedSeconds: 0,
          decodeMs: null,
        });

        const { text } = await speechTranscriber.transcribe(audioData, {
          signal: controller.signal,
          ...(trace ? { trace } : {}),
          onProgress: (progress) => {
            const window = progress.window;
            if (!window) return;
            reportVoiceProgress(window);
            if (window.window !== armedWindowRef.current) {
              armedWindowRef.current = window.window;
              armTranscribeWatchdog(TRANSCRIBE_WINDOW_TIMEOUT_MS, "window");
            }
          },
        });
        if (controller.signal.aborted) {
          outcome = "cancel";
          return;
        }
        if (!text.trim()) {
          throw new Error("The speech recognizer returned no transcript.");
        }
        trace?.result(text.length);
        setDraft((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
        textareaRef.current?.focus();
      } catch (err) {
        if (cancelReasonRef.current === "timeout") {
          outcome = "failed";
          speechTranscriber.reset();
          const stalled = voiceProgressRef.current;
          const where = stalled
            ? ` in window ${stalled.window}${stalled.windows ? ` of ${stalled.windows}` : ""}`
            : "";
          const stalledError =
            watchdogBudgetRef.current === "init"
              ? new Error(
                  `The speech model did not finish loading within ${TRANSCRIBE_INIT_TIMEOUT_MS / 1000} seconds. It will reload.`,
                )
              : new Error(
                  `No window finished within ${TRANSCRIBE_WINDOW_TIMEOUT_MS / 1000} seconds${where}. The speech model may be stuck; it will reload.`,
                );
          trace?.failed(stalledError);
          reportVoiceError("transcription", stalledError);
        } else if (cancelReasonRef.current === null) {
          outcome = "failed";
          trace?.failed(err);
          reportVoiceError("transcription", err);
        } else {
          // A user-initiated cancel is silent in the chat but still settled here.
          outcome = "cancel";
        }
      } finally {
        clearTranscribeWatchdog();
        transcribeAbortRef.current = null;
        cancelReasonRef.current = null;
        recorder.cancel();
        recorderRef.current = null;
        reportVoiceProgress(null);
        settleVoiceRun(outcome);
        setVoiceState("idle");
      }
      return;
    }

    if (voiceState === "idle") {
      const option = getVoiceModelOption(speechTranscriber.activeModel);
      voiceRunSeq += 1;
      const trace = new VoiceTrace({
        id: `voice-${Date.now().toString(36)}-${voiceRunSeq}`,
        model: option.name,
        modelId: option.modelId,
        engine: option.engine,
      });
      voiceTraceRef.current = trace;
      onVoiceEvent(trace.record("started"));

      const recorder = new AudioRecorder({
        onError: (err) => reportVoiceError("audio cleanup", err),
        onProgress: (progress: AudioRecordingProgress) => {
          // A transcription owns the strip once it starts, so a late capture
          // report cannot pull it back to the recording phase.
          if (transcribeAbortRef.current) return;
          reportVoiceProgress({
            ...progress,
            windows: null,
            totalSeconds: progress.seconds,
            processedSeconds: null,
            decodeMs: null,
          });
        },
        deviceId: getSelectedAudioInputDeviceId(),
        trace,
      });
      recorderRef.current = recorder;
      reportVoiceProgress({
        window: 1,
        windows: null,
        windowSeconds: 0,
        windowLengthSeconds: TRANSCRIBE_WINDOW_SECONDS,
        totalSeconds: 0,
        processedSeconds: null,
        decodeMs: null,
      });
      try {
        await trace.step("microphone open", () => recorder.start());
        setVoiceState("recording");
      } catch (err) {
        recorder.cancel();
        recorderRef.current = null;
        reportVoiceProgress(null);
        trace.failed(err);
        settleVoiceRun("failed");
        reportVoiceError("microphone startup", err);
        setVoiceState("idle");
      }
    }
  };

  // One submit path for Enter and the send button, so they can never disagree:
  // while a turn is engaged the message is handed to the queue (the app clears
  // the draft and attachments), idle it goes out now.
  const submitDraft = () => {
    if (disabled) return;
    const text = draft.trim();
    const images = pendingImages && pendingImages.length > 0 ? [...pendingImages] : undefined;
    if (!text && !images) return;
    rememberInHistory(draft);
    if (busy) {
      onQueueWhileBusy?.(text, images);
      return;
    }
    onSend();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const ta = textareaRef.current;
    if (e.key === "ArrowUp" && ta && ta.selectionStart === 0) {
      e.preventDefault();
      navigateHistory(-1);
      return;
    }
    if (e.key === "ArrowDown" && ta && ta.selectionStart === draft.length) {
      e.preventDefault();
      navigateHistory(1);
      return;
    }
    if (e.key === "Escape" && openMenu !== null) {
      e.preventDefault();
      closeMenu();
      return;
    }
    if (composingRef.current || Date.now() - compositionEndedAtRef.current < 50) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      // A held Enter repeats before the cleared draft re-renders, which would park
      // (or send) the same message once per repeat.
      if (e.repeat) return;
      submitDraft();
    }
  };

  // Single source for "a turn is engaged": the status row, its timers and the
  // queue/interrupt hints must never disagree about it.
  const turnActive = busy ?? false;
  const statusText = turnActive && busyLabel ? busyLabel : null;

  // One line for the voice run: the window in flight, the exact audio position
  // inside it, and (while transcribing) how long its decode has run.
  const voiceParams = voiceProgress
    ? {
        window: voiceProgress.window,
        windows: voiceProgress.windows ?? voiceProgress.window,
        seconds: windowSecondsLabel(voiceProgress.windowSeconds),
        windowLength: windowSecondsLabel(voiceProgress.windowLengthSeconds),
      }
    : null;
  const voiceStateText = voiceParams
    ? t(
        voiceState === "recording"
          ? "composer.voiceRecordingState"
          : "composer.voiceTranscribingState",
        voiceParams,
      )
    : null;
  // The button keeps the cancel affordance while the strip carries the plain state.
  const voiceButtonText = voiceParams
    ? t(
        voiceState === "recording"
          ? "composer.voiceRecordingState"
          : "composer.voiceTranscribingStateCancel",
        voiceParams,
      )
    : null;
  const voiceElapsedText =
    voiceState === "transcribing" && voiceProgress?.decodeMs != null
      ? t("composer.voiceDecodeElapsed", {
          elapsed: windowSecondsLabel(voiceProgress.decodeMs / 1000),
        })
      : null;
  // While recording nothing is transcribed yet, so the bar shows the fill of the
  // window being captured; while transcribing it shows the recording's progress.
  const voiceFraction = voiceProgress
    ? voiceState === "recording"
      ? voiceProgress.windowSeconds / Math.max(voiceProgress.windowLengthSeconds, 0.001)
      : (voiceProgress.processedSeconds ?? 0) / Math.max(voiceProgress.totalSeconds, 0.001)
    : 0;
  const voiceFill = Math.max(0, Math.min(1, voiceFraction)) * 100;

  // A pill names its provider, so the model a tab runs on is readable without
  // opening the menu: the live catalogs cover ids discovery added.
  const providerHints = modelProviderHints({
    providerCatalogs,
    discoveredAntigravityModels: antigravityModels,
    opencodeModels,
  });
  // A peak-priced model's multiple follows the clock, so the pills re-price at the
  // same boundary the status bar chip does instead of keeping what they read on mount.
  const rateNow = useRateClock();

  const modelListProps = {
    ollamaModels,
    ollamaModelsError,
    ollamaHiddenCount,
    ollamaVisionModels,
    antigravityModels,
    antigravityModelsError,
    opencodeModels,
    opencodeModelsError,
    opencodeVisionModels,
    enabledModels,
    providerCatalogs,
    providerHints,
    onRefreshAntigravityModels,
  };

  return (
    <div className="composer-wrap">
      <div className="composer-inner">
        {queuedSends && queuedSends.length > 0 ? (
          <div className="composer-queued">
            <span className="composer-queued-label">
              {t("composer.queueCount", { n: queuedSends.length })}
            </span>
            {queuedSends.map((raw, i) => {
              const item = typeof raw === "string" ? { text: raw } : raw;
              const images = item.images;
              const hasImages = Boolean(images && images.length > 0);
              const tooltip = [
                item.text,
                hasImages && images
                  ? `(${images.length} image${images.length > 1 ? "s" : ""})`
                  : null,
              ]
                .filter(Boolean)
                .join(" ");
              // The chip body is the edit affordance; the arrow sends this one now.
              const editQueued = onEditQueuedSend ? () => onEditQueuedSend(i) : undefined;

              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: queue is dequeue-by-index; chips are text-only leaves
                <span key={i} className="composer-queue-chip" title={tooltip}>
                  {hasImages && images ? (
                    <span className="composer-queue-chip-images">
                      {images.map((im) => (
                        <img
                          key={im.id}
                          src={im.thumbnail}
                          alt=""
                          className="composer-queue-chip-img"
                        />
                      ))}
                    </span>
                  ) : null}
                  {item.text ? (
                    <span
                      className={editQueued ? "text editable" : "text"}
                      onClick={editQueued}
                      onKeyDown={editQueued ? activationHandler(editQueued) : undefined}
                    >
                      {item.text}
                    </span>
                  ) : null}
                  {onSendQueuedNow ? (
                    <span
                      className="send-now"
                      title={t("composer.sendQueuedNow")}
                      onClick={() => onSendQueuedNow(i)}
                      onKeyDown={activationHandler(() => onSendQueuedNow(i))}
                    >
                      <I.arrowUp size={11} />
                    </span>
                  ) : null}
                  {onDequeueSend ? (
                    <span
                      className="x"
                      onClick={() => onDequeueSend(i)}
                      onKeyDown={activationHandler(() => onDequeueSend(i))}
                    >
                      <I.x size={10} />
                    </span>
                  ) : null}
                </span>
              );
            })}
            {statusText ? null : <KeyHints busy={false} />}
          </div>
        ) : null}

        {statusText ? (
          <div className="composer-busy-row">
            <span className="composer-busy-pip" />
            <span className="composer-busy-label">{statusText}</span>
            <TimerSpan active={turnActive} className="composer-busy-time" />
            {stuckLabel ? (
              <StuckLabel
                active={turnActive}
                sinceMs={stuckLabel.sinceMs}
                render={(sec) => (
                  <span className="composer-busy-stuck">{stuckLabel.render(sec)}</span>
                )}
              />
            ) : null}
            <KeyHints busy />
          </div>
        ) : null}

        {!statusText && !(queuedSends && queuedSends.length > 0) ? (
          <div className="composer-hints-row">
            <KeyHints busy={false} />
          </div>
        ) : null}

        <div className="composer">
          {onToggleExpanded ? (
            <button
              type="button"
              className="composer-expand-btn"
              data-on={expanded}
              aria-pressed={expanded}
              title={t(expanded ? "composer.collapse" : "composer.expand")}
              aria-label={t(expanded ? "composer.collapse" : "composer.expand")}
              onClick={() => {
                onToggleExpanded();
                textareaRef.current?.focus();
              }}
            >
              {expanded ? <I.collapse size={13} /> : <I.expand size={13} />}
            </button>
          ) : null}
          <textarea
            ref={textareaRef}
            value={draft}
            placeholder={t("composer.placeholder")}
            onChange={handleChange}
            onPaste={(e) => void handlePaste(e)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              compositionEndedAtRef.current = Date.now();
            }}
            rows={DEFAULT_COMPOSER_ROWS}
            disabled={disabled}
          />

          {pendingImages && pendingImages.length > 0 ? (
            <div className="composer-images">
              {pendingImages.map((im) => {
                const wire = im.wire;
                const video = wire?.source === "file" && wire.kind === "video" ? wire : null;
                return (
                  <div key={im.id} className="composer-image">
                    <img src={im.thumbnail} alt="" />
                    {wire?.source === "file" ? (
                      <button
                        type="button"
                        className="composer-image-reveal"
                        title={t("fileMenu.showInExplorer")}
                        aria-label={t("fileMenu.showInExplorer")}
                        onClick={() => {
                          void revealInExplorer(wire.path).catch((err) =>
                            recordFrontendFailure("frontend.reveal_failed", err, {
                              path: wire.path,
                            }),
                          );
                        }}
                      >
                        <I.folder size={11} />
                      </button>
                    ) : null}
                    {onRemoveImage ? (
                      <button
                        type="button"
                        className="composer-image-remove"
                        title={t("composer.removeImage")}
                        onClick={() => onRemoveImage(im.id)}
                      >
                        <I.x size={11} />
                      </button>
                    ) : null}
                    {video && onUpdateMedia ? (
                      <div className="composer-video-opts">
                        <input
                          type="number"
                          min={0.1}
                          max={10}
                          step={0.1}
                          value={video.fps ?? 2}
                          title={t("composer.videoFps")}
                          onChange={(e) =>
                            onUpdateMedia(im.id, { fps: clampVideoFps(e.target.value) })
                          }
                        />
                        <select
                          value={video.mediaResolution ?? "default"}
                          title={t("composer.videoResolution")}
                          onChange={(e) =>
                            onUpdateMedia(im.id, {
                              mediaResolution: e.target.value === "max" ? "max" : "default",
                            })
                          }
                        >
                          <option value="default">{t("composer.videoResolutionDefault")}</option>
                          <option value="max">{t("composer.videoResolutionMax")}</option>
                        </select>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {voiceState !== "idle" && voiceStateText ? (
            <div className="voice-state" data-phase={voiceState}>
              <output className="voice-state-text">
                <span>{voiceStateText}</span>
                {voiceElapsedText ? (
                  <span className="voice-state-elapsed">{voiceElapsedText}</span>
                ) : null}
              </output>
              <div className="voice-state-bar" aria-hidden="true">
                <div className="voice-state-fill" style={{ width: `${voiceFill}%` }} />
              </div>
            </div>
          ) : null}

          <div className="composer-foot">
            <ModelPickerPill
              tag={modelTarget === "subagent" ? "S" : "M"}
              title={t("composer.switchModel")}
              label={modelDisplayLabel(pillModel, providerHints)}
              cost={modelCost(pillModel, providerHints, rateNow)}
              open={openMenu === "model"}
              onToggle={() => toggleMenu("model")}
              wrapRef={anchor("model")}
              menu={
                <ModelPickerMenu
                  tab={modelTarget}
                  onTabChange={chooseModelTarget}
                  subagentsEnabled={subagentsEnabled}
                  agentModel={modelLabel}
                  subagentModel={subagentModelLabel}
                  onPickAgent={(m) => {
                    onModelChange(m);
                    closeMenu();
                  }}
                  onPickSubagent={(m) => {
                    onSubagentModelChange(m);
                    closeMenu();
                  }}
                  listProps={modelListProps}
                />
              }
            />
            <div ref={anchor("effort")} className="model-pill-wrap">
              <button
                type="button"
                className="model-pill effort-pill"
                data-pill-tag="E"
                disabled={effortControlDisabled}
                onClick={() => {
                  if (!effortControlDisabled) toggleMenu("effort");
                }}
                title={effortTitle}
              >
                <span>{displayEffort}</span>
                <I.chev size={10} />
              </button>
              {openMenu === "effort" && !effortControlDisabled ? (
                <MenuPop width={MENU_WIDTH}>
                  <MenuHeader label={effortTitle} />
                  <div className="popup-list effort-menu-list">
                    {efforts.map((e) => (
                      <MenuRow
                        key={e}
                        label={e}
                        desc={t(`effort.${e}Desc` as TKey)}
                        active={e === displayEffort}
                        onPick={() => {
                          onEffortChange(e);
                          closeMenu();
                        }}
                      />
                    ))}
                  </div>
                </MenuPop>
              ) : null}
            </div>
            <ModePill
              mode={editMode}
              open={openMenu === "mode"}
              onToggle={() => toggleMenu("mode")}
              onSelect={(m) => {
                onEditModeChange(m);
                closeMenu();
              }}
              wrapRef={anchor("mode")}
            />
            <span className="grow" />
            <button
              type="button"
              className="cf-btn"
              title={t("composer.insertFile")}
              onClick={() => void attachFile()}
            >
              <span className="ico">
                <I.paperclip size={14} />
              </span>
            </button>
            <div ref={anchor("quick")} className="quick-send-wrap">
              <button
                type="button"
                className="quick-proceed-btn"
                disabled={disabled}
                aria-haspopup="menu"
                aria-expanded={openMenu === "quick"}
                aria-label={quickSendTitle}
                onClick={() => toggleMenu("quick")}
                title={quickSendTitle}
              >
                <I.zap size={13} />
              </button>
              {openMenu === "quick" ? (
                <MenuPop width={MENU_WIDTH}>
                  <MenuHeader label={quickSendTitle} />
                  <div className="popup-list">
                    {quickSendOptions.map((q, index) => (
                      <MenuRow
                        key={q.id}
                        label={q.shorthand}
                        desc={q.message}
                        active={q.id === activeQuickSendId}
                        // Only the first nine rows have a Ctrl+<n> hotkey.
                        hint={index < 9 ? String(index + 1) : undefined}
                        onPick={() => {
                          runQuickSend(q);
                          onPickQuickSend?.(q.id);
                          closeMenu();
                        }}
                      />
                    ))}
                  </div>
                </MenuPop>
              ) : null}
            </div>
            <button
              type="button"
              className={`voice-btn ${voiceState === "recording" ? "recording" : ""} ${voiceState === "transcribing" ? "transcribing" : ""}`}
              disabled={disabled || !voiceAvailable}
              aria-busy={voiceState === "transcribing"}
              onClick={handleToggleVoice}
              title={
                !voiceAvailable
                  ? t("composer.voiceUnavailable")
                  : voiceError
                    ? t("composer.voiceError", { error: voiceError })
                    : voiceState === "recording"
                      ? (voiceButtonText ?? t("composer.voiceRecording"))
                      : voiceState === "transcribing"
                        ? (voiceButtonText ?? t("composer.voiceTranscribingCancel"))
                        : t("composer.voiceInput")
              }
            >
              {voiceState === "recording" ? (
                <I.stop size={13} />
              ) : voiceState === "transcribing" ? (
                <span
                  className="spin voice-throbber processing-indicator"
                  role="status"
                  aria-label={t("composer.voiceTranscribing")}
                  aria-live="polite"
                />
              ) : (
                <I.mic size={13} />
              )}
              {voiceError ? <div className="voice-error-tooltip">{voiceError}</div> : null}
            </button>
            {busy ? (
              <StopButton
                className="send-btn stop"
                iconSize={14}
                title={t("composer.interrupt")}
                busy={interrupting}
                onClick={() => {
                  startInterrupt();
                  onAbort();
                }}
              />
            ) : (
              <button
                type="button"
                className="send-btn"
                disabled={disabled || !draft.trim()}
                onClick={submitDraft}
              >
                <I.send size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Shared model list. One instance serves both targets: the menu's tabs only change
 *  the active model and the pick handler, so the catalog cannot drift between
 *  them. It holds KNOWN_MODELS, the signed-in Antigravity group, the Ollama
 *  catalog, and a custom-model input. */
export function ModelList({
  activeModel,
  onPick,
  ollamaModels,
  ollamaModelsError,
  ollamaHiddenCount,
  ollamaVisionModels,
  antigravityModels,
  antigravityModelsError,
  opencodeModels,
  opencodeModelsError,
  opencodeVisionModels,
  freeTierReady,
  enabledModels,
  providerCatalogs,
  providerHints,
  onRefreshAntigravityModels,
  panelProps,
}: {
  activeModel: string;
  onPick: (model: string) => void;
  /** Tab-panel attributes when the list backs the model menu's two tabs. */
  panelProps?: {
    id: string;
    role: "tabpanel";
    "aria-labelledby": string;
  };
  ollamaModels?: string[];
  ollamaModelsError?: string;
  ollamaHiddenCount?: number;
  ollamaVisionModels?: ReadonlySet<string>;
  antigravityModels?: string[];
  antigravityModelsError?: string;
  opencodeModels?: string[];
  opencodeModelsError?: string;
  opencodeVisionModels?: ReadonlySet<string>;
  /** False when free OpenCode ids cannot be served here, so the picker omits them. */
  freeTierReady?: boolean;
  providerCatalogs?: Partial<Record<ProviderCatalogKey, ProviderCatalogView>>;
  /** Live-catalog ids per provider, so every row's tag names the provider that
   *  actually serves it (a resold id keeps its own qualifier). */
  providerHints?: ModelOwnerHints;
  /** Model ids offered by the picker (opt-in allow-list). The active model
   *  always stays visible so a running tab can never strand itself. */
  enabledModels?: string[];
  onRefreshAntigravityModels?: () => void;
}) {
  // A peak-priced model's multiple follows the clock, so the menu re-prices at the
  // same boundary the status bar chip does instead of keeping what it read on mount.
  const rateNow = useRateClock();
  const catalog = deriveModelCatalog({
    providerCatalogs,
    discoveredAntigravityModels: antigravityModels,
    opencodeModels,
    includeAntigravity: Boolean(antigravityModels),
    ollamaVisionModels,
    opencodeVisionModels,
    freeTierReady,
  });
  const ollamaGroup = Boolean(ollamaModels && ollamaModels.length > 0);

  // Global allow-list from Settings → Models: only enabled models are offered.
  // The active model always stays visible so a running tab can never strand
  // itself, even when it isn't on the allow-list (or the list is empty).
  const enabledSet = new Set(enabledModels ?? []);
  const visibleUnlessActive = (id: string): boolean => id === activeModel || enabledSet.has(id);

  type GroupDef = {
    key: string;
    title: string;
    models: readonly string[];
    refresh?: () => void;
    refreshTitle?: string;
    error?: string;
    note?: string;
  };

  const groups: GroupDef[] = [
    ...catalog.groups.map(
      (group): GroupDef => ({
        ...group,
        title: t(MODEL_CATALOG_GROUP_LABELS[group.key]),
        ...(group.key === "opencode"
          ? {
              error: opencodeModelsError
                ? (providerString("opencode", "modelsError", { error: opencodeModelsError }) ??
                  t("composer.modelError", { error: opencodeModelsError }))
                : undefined,
            }
          : {}),
        ...(group.key === "antigravity"
          ? {
              refresh: onRefreshAntigravityModels,
              refreshTitle: t("settings.modelsRefresh"),
              error: antigravityModelsError
                ? (providerString("gemini", "modelsError", { error: antigravityModelsError }) ??
                  t("composer.modelError", { error: antigravityModelsError }))
                : undefined,
            }
          : {}),
      }),
    ),
    ...(!catalog.groups.some((group) => group.key === "antigravity") && antigravityModelsError
      ? [
          {
            key: "antigravity",
            title: t("composer.modelAntigravityGroup"),
            models: [],
            refresh: onRefreshAntigravityModels,
            refreshTitle: t("settings.modelsRefresh"),
            error:
              providerString("gemini", "modelsError", { error: antigravityModelsError }) ??
              t("composer.modelError", { error: antigravityModelsError }),
          },
        ]
      : []),
    ...(ollamaGroup || ollamaModelsError
      ? [
          {
            key: "ollama",
            title: t("composer.modelOllamaGroup"),
            models: (ollamaModels ?? []).map((id) => `ollama/${id}`),
            error:
              ollamaModelsError && !ollamaGroup && activeModel.startsWith("ollama/")
                ? (providerString("ollama", "modelsError", { error: ollamaModelsError }) ??
                  t("composer.modelError", { error: ollamaModelsError }))
                : undefined,
            note:
              ollamaHiddenCount && ollamaHiddenCount > 0
                ? t("composer.modelOllamaHidden", { count: ollamaHiddenCount })
                : undefined,
          },
        ]
      : []),
  ];

  const visibleGroups = groups
    .map((group) => ({
      ...group,
      models: group.models.filter(visibleUnlessActive),
    }))
    .filter((group) => {
      // Keep group headers that carry an error/refresh affordance even when
      // every model in them is hidden; drop purely empty catalog groups.
      if (group.error) return true;
      if (group.key === "ollama" && ollamaModelsError) return true;
      if (group.key === "antigravity" && antigravityModelsError) return true;
      return group.models.length > 0;
    });

  // The active row keeps its price even when the catalog no longer lists it.
  const activeCost = modelCost(activeModel, providerHints, rateNow);

  return (
    <div className="popup-list model-menu-list" {...panelProps}>
      {HAS_DECLARED_PROVIDERS ? (
        enabledModels && enabledModels.length > 0 ? null : (
          <div className="model-menu-error">{t("composer.modelNoneEnabled")}</div>
        )
      ) : (
        // Nothing is declared at all: say so instead of rendering an empty menu.
        <div className="model-menu-error">{t("settings.modelListEmpty")}</div>
      )}
      {visibleGroups.map((group) => {
        if (group.models.length === 0 && !group.error) return null;
        return (
          <Fragment key={group.key}>
            <div className="model-menu-group">
              <span className="grow">{group.title}</span>
              {group.note ? <span className="model-menu-note">{group.note}</span> : null}
              {group.refresh ? (
                <button
                  type="button"
                  className="mini-btn"
                  title={group.refreshTitle}
                  onClick={group.refresh}
                >
                  <I.refresh size={10} />
                </button>
              ) : null}
            </div>
            {group.error ? <div className="model-menu-error">{group.error}</div> : null}
            {group.models.map((model) => {
              const cost = modelCost(model, providerHints, rateNow);
              return (
                <div
                  key={model}
                  className="popup-item"
                  data-active={model === activeModel}
                  onClick={() => onPick(model)}
                  onKeyDown={activationHandler(() => onPick(model))}
                >
                  <div className="nm model-row">
                    <span className="cmd">{modelDisplayLabel(model, providerHints)}</span>
                    <CostBadge cost={cost} />
                  </div>
                  {catalog.acceptsImages(model) ? <span className="badge">vision</span> : null}
                </div>
              );
            })}
          </Fragment>
        );
      })}
      {!groups.some((group) => group.models.includes(activeModel)) && (
        <div
          className="popup-item"
          data-active="true"
          onClick={() => onPick(activeModel)}
          onKeyDown={activationHandler(() => onPick(activeModel))}
        >
          <div className="nm model-row">
            <span className="cmd">{modelDisplayLabel(activeModel, providerHints)}</span>
            <CostBadge cost={activeCost} />
          </div>
        </div>
      )}
    </div>
  );
}

/** Dropdown title row: names the menu above its options. */
function MenuHeader({ label }: { label: string }) {
  return <div className="ph">{label}</div>;
}

/** Shared dropdown row — label + optional description, activated by click or
 *  keyboard. Backs the quick-send and reasoning-effort menus. */
function MenuRow({
  label,
  desc,
  active,
  hint,
  onPick,
}: {
  label: string;
  desc?: string;
  active?: boolean;
  /** Trailing key hint — the modifier is omitted; the digit alone names the row's
   *  Ctrl+<n> hotkey. */
  hint?: string;
  onPick: () => void;
}) {
  return (
    <div
      className="popup-item"
      data-active={active}
      onClick={onPick}
      onKeyDown={activationHandler(onPick)}
    >
      <div className="nm">
        <span className="cmd">{label}</span>
        {desc !== undefined ? <div className="desc">{desc}</div> : null}
      </div>
      {hint !== undefined ? <span className="kb">{hint}</span> : null}
    </div>
  );
}

/** Fixed-position popup anchored to its wrapper (the pill's `position:
 *  relative` container). The picker sits inside the `.main` column, which has
 *  `overflow: hidden` — an absolutely positioned popup would get clipped at
 *  the sidebar boundary and render behind it. Pinning to the viewport escapes
 *  the clip and stacks above the sidebar, anchored to the pill's box and
 *  clamped to the window. */
function MenuPop({ width, children }: { width: number; children: React.ReactNode }) {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const position = () => {
      const pop = popRef.current;
      const wrap = pop?.parentElement; // the pill wrapper
      if (!pop || !wrap) return;
      const wr = wrap.getBoundingClientRect();
      const pr = pop.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 8;
      const w = Math.min(width, vw - 16);
      const left = menuPopLeft({ triggerRight: wr.right, width: w, viewportWidth: vw, pad });
      let top = wr.top - pr.height - 6;
      if (top < pad) top = wr.bottom + 6; // no room above the pill — open below
      top = Math.max(pad, Math.min(top, vh - pr.height - pad));
      setPos({ left, top });
      setVisible(true);
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [width]);

  return (
    <div
      ref={popRef}
      className="popup"
      style={{
        position: "fixed",
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        bottom: "auto",
        right: "auto",
        width: `min(${width}px, calc(100vw - 16px))`,
        visibility: visible ? undefined : "hidden",
      }}
    >
      {children}
    </div>
  );
}
