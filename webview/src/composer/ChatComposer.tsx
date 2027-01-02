import { Toast } from "../ui/Toast";
import { agentMentions, asideMentions, mentionTrigger } from "../../../shared/mentions";
import { resolveRecipient } from "../../../shared/recipients";
import {
  lazy,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  clipAsidePreview,
  originLabel,
  type AsideContextMode,
  type AsideJumpTarget,
  type CommandInfo,
  type Workspace,
} from "../domain/client";
import {
  useAgentCommands,
  useConnectionStatus,
  useServerClient,
  useServerSelector,
  useWorkspaceAsides,
} from "../state/serverContext";
import { exitPopup } from "../ui/useExitMotion";
import { formatShortDateTime } from "../ui/format";
import { Icon, type IconName } from "../ui/Icon";
import { subscribeBoxCapture } from "../ui/selectionOverlay";
import { AttachmentChip } from "../ui/AttachmentChip";
import { isImeKeyEvent } from "../ui/ime";
import { telemetryTarget } from "../ui/telemetryEvents";
import { PHONE } from "../ui/viewportFacts";
import { fitComposer } from "../viewport/fitComposer";
import { ExtensionNotices, ExtensionUi } from "../workspace/ExtensionUi";
import { agentQueues, canInterruptTurn } from "../workspace/agents";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { PenTools } from "./PenTools";
import { SendAvatar } from "./SendAvatar";
import { StopControl } from "./StopControl";
import { useAsideScope } from "./useAsideScope";
import type { ComposerDraftStore, ComposerDraftTarget } from "./draftStore";
import { useComposerDraftState } from "./useComposerDraft";

import type { Activation, PickDisplay } from "./CaptureTools";
import type { TranscriptReader } from "../viewport/transcriptReader";

let captureToolsPromise: Promise<typeof import("./CaptureTools")> | null = null;
function loadCaptureTools() {
  return (captureToolsPromise ??= import("./CaptureTools"));
}
const CaptureTools = lazy(loadCaptureTools);
const AsideModelList = lazy(async () => ({
  default: (await import("./AsideModelList")).AsideModelList,
}));
const LazyAsideComposerBar = lazy(async () => ({
  default: (await import("./AsideComposerBar")).AsideComposerBar,
}));
const LazySchedulePopover = lazy(async () => ({
  default: (await import("./SchedulePopover")).SchedulePopover,
}));

function blurActiveTextInput() {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    (active.matches("input,textarea") || active.isContentEditable)
  )
    active.blur();
}

const SCHEDULE_COMMAND: CommandInfo = {
  name: "schedule",
  description: "Schedule a message for later",
  argumentHint: "",
  source: "panel",
};

// Keep the picker copy independent of the server's full slash syntax.
function commandLabel(cmd: CommandInfo): [IconName, string] {
  if (cmd.source === "panel") {
    switch (cmd.name) {
      case "effort":
        return ["stats", "Set reasoning effort"];
      case "model":
        return ["diamond", "Switch model, keeping the conversation"];
      case "fast":
        return ["bolt", "/fast on for this agent · /fast 8h or /fast reset for all sessions"];
      case "goal":
        return ["pin", "Set, inspect or clear a persistent goal"];
      case "context":
        return ["outline", "View context window usage"];
      case "usage":
        return ["usage", "View token usage and cost"];
      case "schedule":
        return ["clock", cmd.description];
    }
  }
  if (cmd.name === "compact") return ["compact", cmd.description];
  if (cmd.name === "reload") return ["refresh", cmd.description];
  return [
    cmd.source === "skill" ? "sparkles" : cmd.source === "prompt" ? "files" : "input",
    cmd.description,
  ];
}

function chooseSuggestion<T extends { name: string }>(
  event: KeyboardEvent,
  options: readonly T[],
  index: number,
  setIndex: (update: (index: number) => number) => void,
  select: (option: T) => void,
  dismiss: () => void,
): boolean {
  if (!options.length) return false;
  const { key } = event;
  if (key === "Tab" && (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey))
    return false;
  if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)) return false;
  event.preventDefault();
  if (key === "Escape") dismiss();
  else if (key === "Tab" || key === "Enter") select(options[index] ?? options[0]);
  else {
    const direction = key === "ArrowDown" ? 1 : -1;
    setIndex((i) => (i + direction + options.length) % options.length);
  }
  return true;
}

export function ComposerInputRow({
  capturing,
  textareaRef,
  children,
}: {
  capturing: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    // The draft store can append a transcript before React reveals the row.
    if (!capturing && textareaRef.current) fitComposer(textareaRef.current);
  }, [capturing, textareaRef]);

  return <div className={capturing ? "input-row voice-hidden" : "input-row"}>{children}</div>;
}

export interface ChatComposerProps {
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  onNotice: (text: string) => void;
  workspace: Workspace;
  draftStore: ComposerDraftStore;
  projectSealed: boolean;
  showJumpToLatest: boolean;
  onJumpToLatest: () => void;
  onJumpToMessage: (msgId: string) => void;
  onJumpToMark?: TranscriptReader["jumpToMark"];
  onJumpToAside?: (target: AsideJumpTarget) => void;
  onOpenSchedule: (
    workspaceId: string,
    agentId: string,
    draft?: { initialText: string; sourceDraft: string },
  ) => void;
  dismissSuggestionsRef: RefObject<() => void>;
  toasts: ReactNode;
  activeAside?: Workspace;
  onExitAsideScope?: () => void;
  onSelectAsideAgent?: (agentId: string | null) => void;
  onFocusMainComposer?: () => void;
}

type MentionCandidate = {
  key: string;
  name: string;
  insertText?: string;
  avatar: string;
  color: string;
  model?: string;
  contextMode?: AsideContextMode;
};

export const ChatComposer = memo(function ChatComposer({
  workspace,
  messagesContainerRef,
  onNotice,
  draftStore,
  projectSealed,
  showJumpToLatest,
  onJumpToLatest,
  onJumpToMessage,
  onJumpToAside,
  onJumpToMark,
  onOpenSchedule,
  dismissSuggestionsRef,
  toasts,
  activeAside: activeAsideProp,
  onExitAsideScope,
  onSelectAsideAgent,
  onFocusMainComposer,
}: ChatComposerProps) {
  const client = useServerClient();
  const { connected } = useConnectionStatus();
  const extensionUi = useServerSelector((s) => s.extensionUi);
  const {
    quotedMsg,
    target: draftTarget,
    attachments,
    annotations,
    text,
    note,
    targetAgentId,
    sending,
    uploading,
    asideScope,
    asideRetryTargetIds,
  } = useComposerDraftState(draftStore);
  const {
    resolvedAside,
    isDraftAside,
    isLiveAside,
    inAsideScope,
    anchorMessageId,
    selectedAsideAgent,
    predictedAsideAgentId,
    handleExitAsideScope,
    selectAsideAgent,
  } = useAsideScope({
    draftStore,
    workspace,
    activeAsideProp,
    onExitAsideScope,
    onSelectAsideAgent,
    onFocusMainComposer,
  });
  const {
    textareaRef,
    recordTextEdit,
    replaceComposerText,
    removeQuote,
    removeQuoteSource,
    appendFiles,
    removeAttachment,
    handleSend,
  } = draftStore;

  const [activation, setActivation] = useState<Activation | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [picking, setPicking] = useState<PickDisplay>(null);
  const [pendingBox, setPendingBox] = useState(false);
  const draftKey = draftTarget?.key ?? workspace.id;
  const agents = isLiveAside && resolvedAside ? resolvedAside.agents : workspace.agents;
  const hasAgents = isDraftAside || agents.length > 0;
  const canBoxFromOverlay = !projectSealed && !capturing && hasAgents;

  useEffect(() => {
    if (!canBoxFromOverlay) return;
    return subscribeBoxCapture((kind) => {
      void loadCaptureTools();
      blurActiveTextInput();
      setActivation({ kind, ws: draftKey });
    });
  }, [canBoxFromOverlay, draftKey]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [dismissed, setDismissed] = useState<{
    draft: typeof draftTarget;
    quote: typeof quotedMsg;
    annotations: typeof annotations;
  }>();
  useEffect(() => {
    if (!text && !note && !quotedMsg && !annotations.length) setDismissed(undefined);
  }, [text, note, quotedMsg, annotations]);
  const [asideInviting, setAsideInviting] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [confirmFast, setConfirmFast] = useState<{
    agentId: string;
    until: number;
    commandDraft?: string;
  } | null>(null);
  const [cmdIdx, setCmdIdx] = useState(0);
  const commandListId = useId();
  const chipRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const filePickerTarget = useRef<ComposerDraftTarget | null>(null);
  const [chipIndent, setChipIndent] = useState(0);
  const [chipScrollTop, setChipScrollTop] = useState(0);
  const composingRef = useRef(false);
  const compositionEndTsRef = useRef(0);

  const dismissSuggestions = useCallback(() => {
    setMentionQuery(null);
    setShowCommands(false);
    setConfirmFast(null);
  }, []);
  useEffect(() => {
    dismissSuggestionsRef.current = dismissSuggestions;
  }, [dismissSuggestions, dismissSuggestionsRef]);
  useEffect(() => {
    if (!draftTarget) return;
    draftStore.setAsideInviting(draftTarget, asideInviting);
    return () => draftStore.setAsideInviting(draftTarget, false);
  }, [draftStore, draftTarget, asideInviting]);

  const primaryQuote = quotedMsg?.sources[0];
  const quoteWsId = primaryQuote?.workspaceId || workspace.id;
  const quoteAgentId = primaryQuote?.agentId;
  const quoteAgent = useServerSelector((s) =>
    quoteWsId && quoteAgentId
      ? ([...s.workspaces, ...s.asides]
          .find((ws) => ws.id === quoteWsId)
          ?.agents.find((a) => a.id === quoteAgentId) ?? undefined)
      : undefined,
  );

  const stopTargetWs = isLiveAside && resolvedAside ? resolvedAside : workspace;
  const voiceDisabled = !hasAgents || projectSealed || sending || uploading;
  const startVoice = () => {
    blurActiveTextInput();
    setActivation({ kind: "mic", ws: draftKey });
  };
  // A pending missed-advisor retry retargets the next send to exactly those
  // advisors, whatever the draft @mentions or the predicted default is.
  const retryTargetAgents =
    isLiveAside && asideRetryTargetIds?.length
      ? asideRetryTargetIds.flatMap((agentId) => {
          const agent = agents.find((a) => a.id === agentId);
          return agent ? [agent] : [];
        })
      : [];
  const retryTargetBusy = retryTargetAgents.some((a) => agentQueues(a));
  const retryTargetNames = retryTargetAgents.map((a) => a.name).join(", ");
  const routingText = [text, note].join("\n\n");
  // Composer quotes always use a sources tuple; only Aside bundles become wire sources.
  const roomQuote =
    !quotedMsg?.aside && quotedMsg?.sources.length === 1 && quoteWsId === workspace.id
      ? primaryQuote
      : undefined;
  const needsCapture = activation || annotations.length > 0 || note;
  const asides = useWorkspaceAsides(needsCapture ? workspace.id : null);
  const route = inAsideScope
    ? null
    : resolveRecipient(
        workspace,
        routingText,
        targetAgentId,
        quotedMsg?.aside &&
          (!quotedMsg.aside.parentWorkspaceId || quotedMsg.aside.parentWorkspaceId === workspace.id)
          ? { anchorMessageId: quotedMsg.aside.anchorMessageId }
          : roomQuote,
        dismissed?.draft === draftTarget &&
          dismissed.quote === quotedMsg &&
          dismissed.annotations === annotations,
        { annotations, asides },
      );
  const multiple = route && route.mentions.length > 1;
  const anchor =
    multiple && roomQuote
      ? workspace.messages.find((m) => m.id === roomQuote.messageId)
      : undefined;
  const alreadyAnchored = useServerSelector(
    (s) =>
      !!anchor &&
      s.asides.some(
        ({ aside }) =>
          aside?.parentWorkspaceId === workspace.id && aside.anchorMessageId === anchor.id,
      ),
  );
  const canContinue =
    anchor &&
    !alreadyAnchored &&
    (anchor.status === "done" || anchor.status === "error" || anchor.status === "outcome_unknown");
  const mentioned = isLiveAside
    ? asideMentions(
        routingText,
        agents.map((a) => ({ ...a, presetName: resolvedAside?.aside?.advisors[a.id]?.presetName })),
      )
    : [];
  const targetAgent = route
    ? (route.target ?? null)
    : isDraftAside
      ? null
      : (retryTargetAgents[0] ??
        mentioned[0]?.agent ??
        selectedAsideAgent ??
        agents.find((a) => a.id === predictedAsideAgentId) ??
        null);
  const targetBusy = retryTargetAgents.length
    ? retryTargetBusy
    : mentioned.length
      ? mentioned.some(({ agent }) => agentQueues(agent))
      : !!targetAgent && agentQueues(targetAgent);
  const stoppableAgents = connected && !isDraftAside ? agents.filter(canInterruptTurn) : [];

  const commands = useAgentCommands(workspace.id, targetAgent?.id);
  const mentionCandidates: MentionCandidate[] = (() => {
    if (mentionQuery === null) return [];
    if (!inAsideScope) {
      return agents.map((a) => ({
        key: a.id,
        name: a.name,
        avatar: a.avatar,
        color: a.color,
        model: a.model,
      }));
    }
    if (isDraftAside && asideScope?.kind === "draft") {
      return asideScope.picks.map((p) => ({
        key: `pick:${p.model}`,
        name: p.name,
        avatar: p.avatar,
        color: p.color,
        model: p.model,
        ...(p.contextMode ? { contextMode: p.contextMode } : {}),
      }));
    }
    if (isLiveAside && resolvedAside) {
      return resolvedAside.agents.map((a) => {
        const contextMode = resolvedAside.aside?.advisors[a.id]?.contextMode;
        return {
          key: a.id,
          name: a.name,
          avatar: a.avatar,
          color: a.color,
          model: a.model,
          ...(contextMode ? { contextMode } : {}),
        };
      });
    }
    return [];
  })();
  const mentionAgents = mentionCandidates.filter((a) => {
    if (mentionQuery === null) return false;
    if (mentionQuery === "") return true;
    const q = mentionQuery.toLowerCase();
    if (!inAsideScope) return a.name.toLowerCase().startsWith(q);
    return (
      a.name.toLowerCase().includes(q) ||
      (a.model
        ? shortModel(a.model).toLowerCase().includes(q) || a.model.toLowerCase().includes(q)
        : false)
    );
  });

  const scheduleAvailable =
    !inAsideScope && workspace.archivedAt == null && !!targetAgent && !projectSealed;
  const visibleSchedules = !inAsideScope
    ? workspace.schedules?.filter(
        ({ status }) => status === "scheduled" || status === "due_waiting" || status === "missed",
      )
    : undefined;
  const model = useServerSelector((s) => s.models.find((m) => m.id === targetAgent?.model));
  const backend = targetAgent?.backend ?? model?.backend;
  const globalUntil = useServerSelector((s) => s.globalFast?.until);
  const fastUntil = !inAsideScope && globalUntil && globalUntil > Date.now() ? globalUntil : null;
  const globalOnly = !!fastUntil && !targetAgent?.fast;
  const confirmingFast =
    globalOnly && confirmFast?.until === fastUntil && confirmFast.agentId === targetAgent?.id;
  const noticeUntil = useServerSelector((s) => s.fastNoticeUntil);
  const [fastNotice, setFastNotice] = useState(false);
  useEffect(() => {
    const remaining = Math.min(noticeUntil, globalUntil ?? Infinity) - Date.now();
    setFastNotice(remaining > 0);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setFastNotice(false), remaining);
    return () => clearTimeout(timer);
  }, [noticeUntil, globalUntil]);
  const leading = route?.leading;
  const commandText =
    leading && !text.slice(0, leading.start).trim() && leading.end <= text.length
      ? text.slice(leading.end).trimStart()
      : text.trimStart();
  const cmdQuery =
    showCommands && !inAsideScope ? (/^\/([\w:-]*)$/.exec(commandText)?.[1] ?? null) : null;
  const filteredCmds: CommandInfo[] = [];
  if (cmdQuery !== null && targetAgent) {
    const seen = new Set<string>();
    const add = (cmd: CommandInfo) => {
      if (!cmd.name.toLowerCase().startsWith(cmdQuery.toLowerCase()) || seen.has(cmd.name)) return;
      if (
        cmd.name === "effort" &&
        (targetAgent.effortLevels ?? model?.effortLevels ?? []).length <= 1
      )
        return;
      if (cmd.name === "fast" && !(targetAgent.supportsFast ?? model?.fastTier)) return;
      if (cmd.name === "goal" && backend !== "codex") return;
      if (cmd.name === "reload" && backend !== "pi") return;
      if (cmd.name === "schedule" && !scheduleAvailable) return;
      seen.add(cmd.name);
      filteredCmds.push(cmd);
    };
    for (const cmd of commands) if (cmd.source === "panel") add(cmd);
    add(SCHEDULE_COMMAND);
    if (backend)
      add({
        name: "compact",
        description: "Compact conversation context",
        argumentHint: backend === "pi" ? "[instructions]" : "",
      });
    if (backend === "pi")
      add({ name: "reload", description: "Reload Pi settings and extensions", argumentHint: "" });
    for (const cmd of commands) if (cmd.source !== "panel") add(cmd);
  }

  const activeCmd = filteredCmds[cmdIdx] ?? filteredCmds[0];
  const activeCmdId = activeCmd && `${commandListId}-${activeCmd.name}`;
  useLayoutEffect(() => {
    if (activeCmdId) document.getElementById(activeCmdId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeCmdId]);

  const sendFast = async (command: "/fast" | "/fast off", commandDraft?: string) => {
    if (!targetAgent || !fastUntil || Date.now() >= fastUntil) return;
    dismissSuggestions();
    const outcome = await client.sendMessage(workspace.id, command, targetAgent.id);
    if (commandDraft && outcome === "accepted") {
      draftStore.clearTextIfMatches(workspace.id, commandDraft);
    }
  };
  const requestFast = (commandDraft?: string) => {
    if (!targetAgent || !fastUntil) return;
    if (globalOnly) {
      dismissSuggestions();
      setConfirmFast({ agentId: targetAgent.id, until: fastUntil, commandDraft });
    } else void sendFast("/fast");
  };

  const openSchedule = (source: "command" | "button") => {
    if (!draftTarget || !scheduleAvailable || !targetAgent) return false;
    const raw = textareaRef.current?.value ?? "";
    const trimmed = commandText.trim();
    if (source === "command") {
      // Clear only the /schedule command text when triggered as a slash command.
      replaceComposerText(draftTarget, "");
      dismissSuggestions();
      onOpenSchedule(workspace.id, targetAgent.id);
      return true;
    }
    const isCommandText =
      /^\/schedule(?:\s|$)/i.test(trimmed) || (cmdQuery !== null && /^\/[\w-]*$/.test(trimmed));
    dismissSuggestions();
    const draft =
      raw.trim().length > 0 && !isCommandText ? { initialText: raw, sourceDraft: raw } : undefined;
    onOpenSchedule(workspace.id, targetAgent.id, draft);
    return true;
  };

  const applyCommand = (cmdName: string) => {
    if (cmdName === SCHEDULE_COMMAND.name && openSchedule("command")) return;
    if (draftTarget)
      replaceComposerText(
        draftTarget,
        `${text.slice(0, text.length - commandText.length)}/${cmdName} `,
      );
  };

  const ghost = !activeCmd && !mentionAgents.length ? route?.suggestion : undefined;
  const chip = ghost ?? (route?.locked ? targetAgent : null);
  const chipAction = ghost
    ? `Switch to ${ghost.name} (Tab)`
    : chip
      ? `Remove recipient ${chip.name}`
      : undefined;
  const dismissRecipient = () =>
    setDismissed({ draft: draftTarget, quote: quotedMsg, annotations });
  const toggleRecipient = () => {
    if (!draftTarget) return;
    if (!ghost) dismissRecipient();
    draftStore.setRecipient(draftTarget, ghost?.id ?? null);
    draftStore.focusDraft(draftTarget);
  };
  const sendDraft = () => {
    if (!draftTarget || multiple || pendingBox) return;
    void handleSend(draftTarget, targetAgent?.id ?? null);
  };
  const sendFromComposer = () => {
    if (multiple || pendingBox) return;
    if (fastUntil && Date.now() < fastUntil && globalOnly && commandText.trim() === "/fast") {
      requestFast(text);
      return;
    }
    if (
      !annotations.length &&
      !note &&
      !attachments.length &&
      commandText.trim() === `/${SCHEDULE_COMMAND.name}` &&
      openSchedule("command")
    )
      return;
    sendDraft();
  };

  const applyMention = useCallback(
    (candidate: MentionCandidate) => {
      const token = candidate.insertText ?? candidate.name;
      const val = textareaRef.current?.value ?? "";
      const cursor = textareaRef.current?.selectionStart ?? val.length;
      const trigger = mentionTrigger(val, cursor);
      setMentionQuery(null);
      if (!draftTarget || !trigger) return;
      const tail = val.slice(cursor);
      // A different inline mention would silently override a chip. Keep both
      // visible so the multiple-recipient guard can resolve the conflict.
      const leading = !inAsideScope && agents.length > 1 && !val.slice(0, trigger.start).trim();
      const lock =
        leading &&
        !agentMentions(`${tail}\n\n${note}`, agents).some(
          ({ agent }) => agent.id !== candidate.key,
        );
      if (lock) draftStore.setRecipient(draftTarget, candidate.key);
      const before = lock ? "" : val.slice(0, trigger.start) + `@${token} `;
      replaceComposerText(draftTarget, before + (leading ? tail.replace(/^[ \t]+/, "") : tail));
      draftStore.focusDraft(draftTarget);
      textareaRef.current?.setSelectionRange(before.length, before.length);
    },
    [agents, note, inAsideScope, draftStore, draftTarget, replaceComposerText, textareaRef],
  );

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const target = filePickerTarget.current;
    filePickerTarget.current = null;
    if (target) appendFiles(target, Array.from(e.target.files ?? []));
    e.target.value = "";
  };

  const hasDraftPicks =
    !isDraftAside || (asideScope?.kind === "draft" && asideScope.picks.length > 0);
  const canSend =
    !pendingBox &&
    (!!text.trim() || !!note || annotations.length > 0 || attachments.length > 0) &&
    hasDraftPicks;
  const recipient = !inAsideScope && agents.length > 1 ? targetAgent : null;
  const sendAvatarAgent = chip && !ghost && chip.id === recipient?.id ? null : recipient;
  const chipId = chip?.id;
  const chipName = chip?.name;

  useLayoutEffect(() => {
    const el = chipRef.current;
    if (!chipId || !el) {
      setChipIndent(0);
      setChipScrollTop(0);
      return;
    }
    const measure = () => {
      const width = Math.ceil(el.getBoundingClientRect().width || el.offsetWidth);
      setChipIndent(width > 0 ? width + 6 : 0);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [chipId, chipName, ghost]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (el) fitComposer(el);
  }, [chipIndent, textareaRef]);
  const showPrimary = !!recipient || !targetBusy || canSend || sending || uploading || pendingBox;
  // Chip and Queue mount after the input event, changing the available line width.
  useLayoutEffect(() => {
    if (textareaRef.current) fitComposer(textareaRef.current);
  }, [chipAction, showPrimary, textareaRef]);
  const primaryLabel = pendingBox
    ? "Preparing selection…"
    : uploading
      ? "Uploading..."
      : targetBusy
        ? "Queue"
        : "Send";

  const handleKeyDown = (e: KeyboardEvent) => {
    if (isImeKeyEvent(e, composingRef.current, compositionEndTsRef.current)) return;
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === "Semicolon") {
      e.preventDefault();
      if (!e.repeat && !voiceDisabled && draftTarget) startVoice();
      return;
    }
    if (e.key === "Escape" && confirmFast) {
      setConfirmFast(null);
      e.preventDefault();
      return;
    }
    if (
      !(e.key === "Enter" && !e.shiftKey && cmdQuery === "fast" && activeCmd?.name === "fast") &&
      chooseSuggestion(
        e,
        filteredCmds,
        cmdIdx,
        setCmdIdx,
        (cmd) => applyCommand(cmd.name),
        () => setShowCommands(false),
      )
    )
      return;
    if (
      chooseSuggestion(e, mentionAgents, mentionIdx, setMentionIdx, applyMention, () =>
        setMentionQuery(null),
      )
    )
      return;
    if (ghost && e.key === "Escape") {
      e.preventDefault();
      dismissRecipient();
      return;
    }
    if (
      (ghost && e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) ||
      (route?.locked && e.key === "Backspace" && textareaRef.current?.selectionEnd === 0)
    ) {
      e.preventDefault();
      toggleRecipient();
      return;
    }
    if (e.key === "Escape" && inAsideScope) {
      e.preventDefault();
      // Mid-batch the picker must stay open so staged failure/retry state
      // survives until the invite settles.
      if (asideInviting) return;
      if (asideScope?.pickerOpen) {
        if (draftTarget) draftStore.setAsidePickerOpen(draftTarget, false);
      } else {
        handleExitAsideScope();
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendFromComposer();
    }
  };

  const handleTextareaChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.target;
    const val = el.value;
    if (draftTarget) recordTextEdit(draftTarget, val);

    fitComposer(el);

    const atMatch = mentionTrigger(val, el.selectionStart);
    if (atMatch) {
      if (inAsideScope && asideScope?.pickerOpen && asideInviting) {
        // Typing @ mid-batch must not unmount the picker or open the mention popup.
        setMentionQuery(null);
      } else {
        if (inAsideScope && asideScope?.pickerOpen) {
          if (draftTarget) draftStore.setAsidePickerOpen(draftTarget, false);
        }
        setMentionQuery(atMatch.query);
        setMentionIdx(0);
      }
    } else {
      setMentionQuery(null);
    }

    setConfirmFast(null);
    setShowCommands(!inAsideScope);
    setCmdIdx(0);
  };

  const isBundledQuote = !!quotedMsg?.aside && (!inAsideScope || quotedMsg.sources.length > 1);
  const isFusedDock = inAsideScope || isBundledQuote || multiple;

  return (
    <div
      className="input-area"
      data-picking={picking ?? undefined}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        if (draftTarget && !projectSealed && hasAgents)
          appendFiles(draftTarget, Array.from(event.dataTransfer.files));
      }}
    >
      <div className="composer-overlays">
        {toasts}
        <ExtensionNotices
          workspace={stopTargetWs}
          ui={extensionUi}
          dismiss={client.dismissNotice}
        />
        {fastNotice && !globalUntil && (
          <Toast
            title="Global Fast is off."
            tone="success"
            onDismiss={() => setFastNotice(false)}
          />
        )}
        {fastUntil && targetAgent && (confirmingFast || fastNotice) && (
          <div className="toast composer-fast" ref={exitPopup} role="status">
            <Icon name="bolt" />
            {confirmingFast ? (
              <>
                <button
                  type="button"
                  className="btn-inline"
                  disabled={!connected || projectSealed || sending || uploading}
                  onClick={() => void sendFast("/fast off", confirmFast.commandDraft)}
                >
                  Turn off for all sessions
                </button>
                <button type="button" className="btn-inline" onClick={() => setConfirmFast(null)}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="composer-fast-pill"
                disabled={!connected || projectSealed || sending || uploading}
                title={
                  targetAgent.fast
                    ? "Global Fast active · Toggle local Fast"
                    : "Global Fast active · Turn off for all sessions…"
                }
                onClick={() => requestFast()}
              >
                <span>Fast · All sessions</span> <span>until {formatShortDateTime(fastUntil)}</span>
              </button>
            )}
          </div>
        )}
        {showJumpToLatest && (
          <button
            type="button"
            ref={exitPopup}
            className="jump-latest"
            aria-label="Jump to latest"
            title="Jump to latest"
            {...telemetryTarget("chat.jump_latest")}
            onClick={onJumpToLatest}
          >
            <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 3.5 8 7.5l4.5-4" opacity=".48" />
              <path d="M3.5 8.5 8 12.5l4.5-4" />
            </svg>
          </button>
        )}
      </div>
      {draftTarget &&
        quotedMsg &&
        primaryQuote &&
        !isBundledQuote &&
        (() => {
          // An aside quote jumps via its aside target (its parent root), never the
          // active workspace; without a handler it jumps locally only when home here.
          const asideHome =
            quotedMsg.aside?.parentWorkspaceId &&
            quotedMsg.aside?.parentWorkspaceId === workspace.id;
          const canJump = quotedMsg.aside?.id
            ? Boolean(onJumpToAside) || Boolean(asideHome || !quotedMsg.aside?.parentWorkspaceId)
            : quoteWsId === workspace.id;
          const jumpTargetId = quotedMsg.aside?.anchorMessageId ?? primaryQuote.messageId;
          const jumpAside = () => {
            if (!quotedMsg.aside?.id) return;
            if (onJumpToAside) {
              onJumpToAside({
                rootWorkspaceId: quotedMsg.aside?.parentWorkspaceId ?? "",
                messageId: jumpTargetId,
                asideId: quotedMsg.aside?.id,
                asideMessageId: primaryQuote.messageId,
              });
            } else {
              onJumpToMessage(jumpTargetId);
            }
          };
          const QuotePreview = canJump ? "button" : "div";
          const author =
            quoteAgent?.name ??
            (primaryQuote.from
              ? originLabel(primaryQuote.from)
              : (primaryQuote.agentName ?? "User"));
          const preview =
            primaryQuote.content.slice(0, 100) + (primaryQuote.content.length > 100 ? "..." : "");
          return (
            <div ref={exitPopup} className="quote-bar">
              <QuotePreview
                className="quote-bar-content"
                {...(canJump && {
                  type: "button" as const,
                  title: "Jump to quoted message",
                  ...telemetryTarget("chat.quote_jump"),
                  "aria-label": `Jump to quoted message from ${author}: ${preview}`,
                  onClick: () =>
                    quotedMsg.aside?.id ? jumpAside() : onJumpToMessage(jumpTargetId),
                })}
              >
                <span className="quote-bar-agent">
                  {quoteAgent ? (
                    <AgentAvatar agent={quoteAgent} size={16} />
                  ) : primaryQuote.from ? (
                    "◆"
                  ) : (
                    <Icon name="agents" />
                  )}{" "}
                  <span className="clip">{author}</span>
                </span>
                <span className="quote-bar-preview">{preview}</span>
              </QuotePreview>
              <button
                type="button"
                className="quote-bar-close"
                title="Remove quote"
                aria-label="Remove quote"
                onClick={() => removeQuote(draftTarget, quotedMsg)}
              >
                <Icon name="close" />
              </button>
            </div>
          );
        })()}
      {activeCmd && (
        <div
          ref={exitPopup}
          id={commandListId}
          className="command-popup"
          role="listbox"
          aria-label="Commands"
        >
          <div className="command-target clip">
            {targetAgent?.name}
            {backend && ` · ${backend === "pi" ? "Pi" : "Codex"}`}
          </div>
          <div className="command-list">
            {filteredCmds.map((cmd, i) => {
              const [icon, description] = commandLabel(cmd);
              const selected = cmd === activeCmd;
              const panel = cmd.source === "panel";
              return (
                <div
                  key={cmd.name}
                  id={`${commandListId}-${cmd.name}`}
                  role="option"
                  aria-selected={selected}
                  className={`command-item${selected ? " active" : ""}`}
                  onPointerMove={(e) => {
                    if (e.pointerType === "mouse" && !selected) setCmdIdx(i);
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyCommand(cmd.name)}
                >
                  <Icon name={icon} />
                  <div className="command-copy">
                    <div className="command-heading">
                      <span className="command-name">/{cmd.name}</span>
                      {!panel && cmd.argumentHint && (
                        <span className="command-hint clip" title={cmd.argumentHint}>
                          {cmd.argumentHint}
                        </span>
                      )}
                      {cmd.source && !panel && cmd.source !== "pi" && (
                        <span className="command-source">{cmd.source}</span>
                      )}
                    </div>
                    {description && (
                      <div
                        className={panel ? "command-summary" : "command-desc"}
                        title={panel ? undefined : description}
                      >
                        {description}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {inAsideScope && asideScope && asideScope.pickerOpen && !projectSealed && (
        <Suspense fallback={<span data-ui-busy="" />}>
          <AsideModelList
            scope={asideScope}
            parentWorkspace={workspace}
            activeAside={isLiveAside ? resolvedAside : undefined}
            anchorMessage={
              anchorMessageId ? workspace.messages.find((m) => m.id === anchorMessageId) : undefined
            }
            onToggleDraftPick={(pick) =>
              draftTarget && draftStore.toggleDraftPick(draftTarget, pick)
            }
            onUpdateDraftPick={(model, patch) =>
              draftTarget && draftStore.updateDraftPick(draftTarget, model, patch)
            }
            onSelectAsideAgent={selectAsideAgent}
            onInvitingChange={setAsideInviting}
            projectSealed={projectSealed}
            onClose={(reason) => {
              if (asideInviting) return;
              if (draftTarget) draftStore.setAsidePickerOpen(draftTarget, false);
              if (draftTarget && reason === "escape") draftStore.focusDraft(draftTarget);
            }}
          />
        </Suspense>
      )}
      {mentionQuery !== null && mentionAgents.length > 0 && (
        <div ref={exitPopup} className="mention-popup" role="listbox" aria-label="Mention agent">
          {mentionAgents.map((a, i) => (
            <div
              key={a.key}
              role="option"
              aria-selected={i === mentionIdx}
              className={`mention-item ${i === mentionIdx ? "active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyMention(a)}
            >
              <Avatar avatar={a.avatar} color={a.color} name={a.name} size={20} />
              <span className="clip mention-name">{a.name}</span>
              {a.contextMode === "fork" && <span className="mention-context">(fork)</span>}
              {a.model && (
                <span className="clip mention-model">
                  {shortModel(a.model) === a.name ? a.model : shortModel(a.model)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {draftTarget && attachments.length > 0 && (
        <div className="image-preview-strip">
          {attachments.map((attachment, index) => {
            const name =
              attachment.kind === "image"
                ? attachment.name
                : (attachment.uploaded?.name ?? attachment.file?.name ?? "");
            return attachment.kind === "image" ? (
              <div key={`${index}:${attachment.preview}`} className="image-preview-item">
                <img src={attachment.preview} alt={name} />
                <button
                  type="button"
                  className="image-preview-remove"
                  aria-label="Remove image"
                  title="Remove image"
                  onClick={() => removeAttachment(draftTarget, attachment)}
                >
                  <Icon name="close" />
                </button>
              </div>
            ) : (
              <AttachmentChip
                key={index}
                name={name}
                onRemove={() => removeAttachment(draftTarget, attachment)}
              />
            );
          })}
        </div>
      )}
      <ExtensionUi workspace={stopTargetWs} ui={extensionUi} placement="aboveEditor" />
      <div className="pick-slot" aria-hidden="true" />
      <div
        className={`composer-dock${isFusedDock ? " fused" : ""}`}
        onKeyDown={(e) => {
          if (
            !e.defaultPrevented &&
            e.key === "Escape" &&
            inAsideScope &&
            !asideScope?.pickerOpen &&
            mentionQuery === null &&
            cmdQuery === null
          ) {
            e.preventDefault();
            handleExitAsideScope();
          }
        }}
      >
        {inAsideScope && asideScope && (
          <Suspense fallback={null}>
            <LazyAsideComposerBar
              asideScope={asideScope}
              resolvedAside={resolvedAside}
              projectSealed={projectSealed}
              anchorMessageId={anchorMessageId}
              inviting={asideInviting}
              onJumpToMessage={onJumpToMessage}
              onSelectAsideAgent={selectAsideAgent}
              onTogglePicker={(open) => {
                if (asideInviting) return;
                if (open) dismissSuggestions();
                if (draftTarget) draftStore.setAsidePickerOpen(draftTarget, open);
              }}
              onExitAsideScope={() => {
                if (asideInviting) return;
                handleExitAsideScope();
              }}
            />
          </Suspense>
        )}
        {isBundledQuote && draftTarget && quotedMsg && (
          <div className="quote-bar-bundle" role="region" aria-label="Quoted aside conclusions">
            <div className="quote-bundle-head">
              <span className="quote-bundle-label">
                <Icon name="quote" />
                Quoted from aside
              </span>
              <div className="quote-bundle-chips">
                {quotedMsg.sources.map((source) => {
                  const author = source.agentName ?? "Advisor";
                  const canJumpSource =
                    Boolean(onJumpToAside) ||
                    !quotedMsg.aside?.parentWorkspaceId ||
                    quotedMsg.aside?.parentWorkspaceId === workspace.id;
                  const jumpSource = () => {
                    if (onJumpToAside && quotedMsg.aside?.id) {
                      onJumpToAside({
                        rootWorkspaceId: quotedMsg.aside?.parentWorkspaceId ?? "",
                        messageId: quotedMsg.aside?.anchorMessageId ?? source.messageId,
                        asideId: quotedMsg.aside?.id,
                        asideMessageId: source.messageId,
                      });
                    } else {
                      onJumpToMessage(quotedMsg.aside?.anchorMessageId ?? source.messageId);
                    }
                  };
                  return (
                    <span key={source.messageId} className="quote-bundle-chip">
                      {canJumpSource ? (
                        <button
                          type="button"
                          className="quote-bundle-chip-jump"
                          title="Jump to quoted reply"
                          aria-label={`Jump to ${author} reply in aside`}
                          {...telemetryTarget("chat.quote_jump")}
                          onClick={jumpSource}
                        >
                          <Avatar
                            avatar={source.agentAvatar ?? author.slice(0, 1)}
                            color={source.agentColor ?? "var(--accent)"}
                            name={author}
                            size={16}
                            inline
                          />
                          <span className="quote-bundle-chip-name">{author}</span>
                          {source.contextMode === "fork" && (
                            <span className="quote-bundle-chip-context">(fork)</span>
                          )}
                        </button>
                      ) : (
                        <>
                          <Avatar
                            avatar={source.agentAvatar ?? author.slice(0, 1)}
                            color={source.agentColor ?? "var(--accent)"}
                            name={author}
                            size={16}
                            inline
                          />
                          <span className="quote-bundle-chip-name">{author}</span>
                          {source.contextMode === "fork" && (
                            <span className="quote-bundle-chip-context">(fork)</span>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        className="quote-bundle-chip-remove"
                        aria-label={`Remove ${author} from quote`}
                        title={`Remove ${author}`}
                        onClick={() => removeQuoteSource(draftTarget, quotedMsg, source.messageId)}
                      >
                        <Icon name="close" />
                      </button>
                    </span>
                  );
                })}
              </div>
              <button
                type="button"
                className="quote-bar-close"
                title="Remove quote"
                aria-label="Remove quote"
                onClick={() => removeQuote(draftTarget, quotedMsg)}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="quote-bundle-previews">
              {quotedMsg.sources.map((source) => (
                <div key={source.messageId} className="quote-bundle-preview">
                  <span className="quote-bundle-preview-author">{source.agentName}:</span>{" "}
                  <span className="quote-bundle-preview-text">
                    {clipAsidePreview(source.content, 120)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        {draftTarget && needsCapture && (
          <Suspense fallback={<span data-ui-busy="" />}>
            <CaptureTools
              {...{
                workspace,
                draftStore,
                messagesContainerRef,
                activation,
                onNotice,
                setCapturing,
                setPendingBox,
                setPicking,
                annotations,
                note,
                draftTarget,
                onJumpToMark,
                recipient,
                asides,
                suggestion: ghost,
                hasDraftPicks,
                canSend: canSend && !multiple,
                targetBusy,
              }}
              disabled={!hasAgents || projectSealed || uploading || sending}
              onSend={
                annotations.length || note || attachments.length ? sendDraft : sendFromComposer
              }
            />
          </Suspense>
        )}
        {multiple && draftTarget && (
          <div className="recipient-guard" role="alert">
            Mention one agent at a time.
            {canContinue && (
              <button
                type="button"
                className="btn-inline"
                disabled={sending || projectSealed}
                onClick={() =>
                  draftStore.moveDraft(
                    draftTarget,
                    { kind: "draft", anchorMessageId: anchor.id },
                    route.mentions.map(({ name, model, avatar, color }) => ({
                      name,
                      model,
                      avatar,
                      color,
                      carryForward: false,
                    })),
                  )
                }
              >
                Continue in Aside
              </button>
            )}
          </div>
        )}
        <ComposerInputRow capturing={capturing} textareaRef={textareaRef}>
          <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileSelect} />
          <PenTools
            key={`pen:${draftKey}`}
            active={!!picking}
            count={picking ? 0 : annotations.length}
            disabled={projectSealed || capturing}
            onPick={() => setActivation({ kind: "toggle", ws: draftKey })}
            onAttach={
              hasAgents
                ? () => {
                    const input = fileInputRef.current;
                    filePickerTarget.current = draftTarget;
                    input?.click();
                    dismissSuggestions();
                    return input;
                  }
                : undefined
            }
            onSchedule={scheduleAvailable ? () => openSchedule("button") : undefined}
          />
          <div
            className={`composer-input-field${chip ? " has-chip" : ""}`}
            style={
              chip && chipIndent > 0
                ? ({ "--chip-indent": `${chipIndent}px` } as CSSProperties)
                : undefined
            }
          >
            {chip && (
              <button
                ref={chipRef}
                type="button"
                className={`recipient-chip${ghost ? " ghost" : ""}`}
                title={chipAction}
                aria-label={chipAction}
                style={chipScrollTop ? { transform: `translateY(${-chipScrollTop}px)` } : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={toggleRecipient}
              >
                {ghost && <Icon name="arrowLeft" />}
                <AgentAvatar agent={chip} size={18} inline />
                <span className="clip">{chip.name}</span>
                {ghost ? <kbd>Tab</kbd> : <Icon name="close" />}
              </button>
            )}
            <textarea
              ref={textareaRef}
              className="chat-input"
              name="chat-message"
              aria-label={projectSealed ? "Project sealed (read-only)" : undefined}
              aria-controls={activeCmd ? commandListId : undefined}
              aria-activedescendant={activeCmdId}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={handleTextareaChange}
              onScroll={(e) => {
                if (chip) setChipScrollTop(e.currentTarget.scrollTop);
              }}
              onKeyDown={handleKeyDown}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                compositionEndTsRef.current = e.timeStamp;
              }}
              onPaste={(e) => {
                if (!draftTarget || projectSealed || !hasAgents) return;
                const files = Array.from(e.clipboardData.files);
                if (!files.length) return;
                e.preventDefault();
                appendFiles(draftTarget, files);
              }}
              disabled={!hasAgents || projectSealed}
              placeholder={
                projectSealed
                  ? undefined
                  : picking && !inAsideScope && agents.length === 1
                    ? "Add a note…"
                    : isDraftAside
                      ? asideScope?.kind === "draft" && asideScope.picks.length === 0
                        ? "Pick a model, then ask..."
                        : "Ask aside about this message..."
                      : isLiveAside
                        ? selectedAsideAgent
                          ? `Reply to ${selectedAsideAgent.name}...`
                          : "Ask aside, or @mention an advisor..."
                        : agents.length > 1 && targetAgent
                          ? `Message ${targetAgent.name}, @ to switch...`
                          : window.matchMedia?.(PHONE).matches
                            ? "Message, or / for commands"
                            : "Type / for commands, or send a message..."
              }
              rows={1}
            />
          </div>
          <button
            type="button"
            className="composer-tool btn-voice"
            disabled={voiceDisabled}
            aria-keyshortcuts="Control+Shift+;"
            title="Voice input (Ctrl+Shift+;)"
            aria-label="Voice input"
            onMouseDown={(e) => e.preventDefault()}
            onPointerDown={() => {
              void loadCaptureTools();
            }}
            onClick={startVoice}
          >
            <Icon name="mic" />
          </button>
          {!!visibleSchedules?.length && (
            <Suspense fallback={null}>
              <LazySchedulePopover
                key={`schedules:${workspace.id}`}
                schedules={visibleSchedules}
                agents={agents}
                disabled={!connected || projectSealed}
                onAction={(type, id) => {
                  if (!client.actOnSchedule(type, workspace.id, id)) {
                    client.showError("Not connected. Reconnect and try again.");
                  }
                }}
              />
            </Suspense>
          )}
          {!projectSealed && (
            <StopControl
              key={stopTargetWs.id}
              busyAgents={stoppableAgents}
              onStop={(agentIds) => client.interrupt(stopTargetWs.id, agentIds)}
            />
          )}
          {showPrimary && (
            <button
              className="btn-primary-slot"
              onClick={sendFromComposer}
              disabled={
                !canSend || !!multiple || !hasAgents || sending || uploading || projectSealed
              }
              aria-busy={sending || uploading || pendingBox || undefined}
              aria-label={primaryLabel}
              title={
                isDraftAside
                  ? hasDraftPicks
                    ? "Send"
                    : "Pick a model first"
                  : retryTargetAgents.length
                    ? retryTargetBusy
                      ? `Queue message for ${retryTargetNames}`
                      : `Send to ${retryTargetNames}`
                    : targetBusy && targetAgent
                      ? `Queue message for ${targetAgent.name}`
                      : targetAgent && agents.length > 1
                        ? `Send to ${targetAgent.name}`
                        : "Send"
              }
            >
              <Icon name={uploading || pendingBox ? "pending" : targetBusy ? "queue" : "up"} />
              <SendAvatar agent={sendAvatarAgent} />
            </button>
          )}
        </ComposerInputRow>
      </div>
      <ExtensionUi workspace={stopTargetWs} ui={extensionUi} placement="belowEditor" />
    </div>
  );
});
