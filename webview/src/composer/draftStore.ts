import type { Notice } from "../ui/Toast";
import type { PickItem } from "./multiSelect";
import type { RefObject } from "react";
import { sameLogicalModel } from "../../../shared/models";
import { canRestoreQueuedDraft, SELECTION_CONTEXT } from "../../../shared/queued-draft";
import {
  clipAsidePreview,
  type AsideAdvisorSpec,
  type AsideContextMode,
  type AsideQuoteSource,
  type AsideResult,
  type CancelQueuedOutcome,
  type Message,
  type MessageAttachment,
  type MessageOrigin,
  type MessageQuote,
  type SendOutcome,
} from "../domain/client";
import { fitComposer } from "../viewport/fitComposer";
import { restoreImages, type PendingImage } from "./uploadTypes";

export type PendingAttachment =
  PendingImage | { kind: "file"; file: File | null; uploaded: MessageAttachment | null };

type QuoteSource = Omit<AsideQuoteSource, "agentId" | "agentName"> & {
  agentId: string | null;
  agentName?: string;
  from?: MessageOrigin;
};

export type QuotedComposerMessage = {
  sources: readonly [QuoteSource, ...QuoteSource[]];
  aside?: {
    id: string;
    parentWorkspaceId?: string;
    anchorMessageId?: string;
    anchorPreview?: string;
  };
};

export type ComposerDraftTarget = { workspaceId: string; key: string };

export function mainDraftTarget(workspaceId: string): ComposerDraftTarget {
  return { workspaceId, key: workspaceId };
}

export type DraftAsidePick = {
  model: string;
  name: string;
  avatar: string;
  color: string;
  effort?: string;
  carryForward: boolean;
  contextMode?: AsideContextMode;
};

export type AsideScope =
  | {
      kind: "draft";
      parentWorkspaceId: string;
      anchorMessageId: string;
      picks: DraftAsidePick[];
      pickerOpen: boolean;
    }
  | {
      kind: "live";
      parentWorkspaceId: string;
      asideId: string;
      targetAgentId: string | null;
      pickerOpen: boolean;
    };

export type ComposerDraftSnapshot = {
  quotedMsg: QuotedComposerMessage | null;
  target: ComposerDraftTarget | null;
  annotations: PickItem[];
  attachments: PendingAttachment[];
  targetAgentId: string | null;
  text: string;
  note: string;
  sending: boolean;
  uploading: boolean;
  asideScope: AsideScope | null;
  asideRetryTargetIds: readonly string[] | null;
};

export type ComposerDraftContext = {
  workspaceId: string | null;
  selectedWsId: RefObject<string | null>;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  hasComposer: boolean;
  sealed: boolean;
  usesPi?: (
    workspaceId: string,
    scope: AsideScope | null,
    text: string,
    target: string | null,
    retry: string[] | null,
  ) => boolean;
  sendMessage: (
    wsId: string,
    content: string,
    target?: string,
    images?: MessageAttachment[],
    quote?: MessageQuote,
    source?: "composer",
    files?: MessageAttachment[],
    onConversation?: () => void,
    authoredStart?: number,
  ) => Promise<SendOutcome>;
  sendAside?: (params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    images?: MessageAttachment[];
    files?: MessageAttachment[];
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
    retryTargetsOnly?: boolean;
    quote?: MessageQuote;
  }) => Promise<AsideResult>;
  getAsideAnchorMessageId?: (asideId: string) => string | undefined;
  findAsideIdByAnchor?: (parentWorkspaceId: string, anchorMessageId: string) => string | undefined;
  hasAside?: (asideId: string) => boolean;
  cancelQueued: (wsId: string, messageId: string) => Promise<CancelQueuedOutcome>;
  showError: (message: string) => void;
  setNotice: (notice: Notice) => void;
  dismissSuggestions: () => void;
};

type ComposerDraft = {
  text: string;
  quote: QuotedComposerMessage | null;
  annotations: PickItem[];
  attachments: PendingAttachment[];
  targetAgentId: string | null;
  note: string;
};
type VersionedDraft = ComposerDraft & { revision: number };
const EMPTY_DRAFT: ComposerDraft = {
  text: "",
  quote: null,
  annotations: [],
  attachments: [],
  targetAgentId: null,
  note: "",
};

type SendPayload = { content: string; images?: MessageAttachment[]; files?: MessageAttachment[] };

function draftContent(draft: ComposerDraft) {
  return [draft.text.trim(), draft.note.trim()].filter(Boolean).join("\n\n");
}

function hasPayload(draft: ComposerDraft) {
  return !!(draftContent(draft) || draft.annotations.length || draft.attachments.length);
}

function combineDrafts(a: ComposerDraft, b: ComposerDraft): ComposerDraft {
  return {
    text: [a.text, b.text].filter(Boolean).join("\n\n"),
    note: [a.note, b.note].filter(Boolean).join("\n\n"),
    quote: a.quote ?? b.quote,
    annotations: [...a.annotations, ...b.annotations],
    attachments: [...a.attachments, ...b.attachments],
    targetAgentId: a.targetAgentId,
  };
}

export type DraftDestination =
  { kind: "main" } | { kind: "live"; asideId: string } | { kind: "draft"; anchorMessageId: string };

function asideDraftKey(asideId: string): string {
  return `aside:${asideId}`;
}

function draftAsideKey(parentWorkspaceId: string, anchorMessageId: string): string {
  return `aside-draft:${parentWorkspaceId}:${anchorMessageId}`;
}

function scopeDraftKey(scope: AsideScope): string {
  return scope.kind === "draft"
    ? draftAsideKey(scope.parentWorkspaceId, scope.anchorMessageId)
    : asideDraftKey(scope.asideId);
}

function isCoarseTouch(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: none), (pointer: coarse)").matches
  );
}

// The composer keeps a single source model. Ordinary quotes and replies to an
// Aside use the scalar wire projection expected by existing server hydration.
function toWireQuote(
  quote: QuotedComposerMessage | null,
  inAside = false,
): MessageQuote | undefined {
  if (!quote) return undefined;
  const [first] = quote.sources;
  const { aside } = quote;
  const bundle = !!aside && (!inAside || quote.sources.length > 1);
  const sources = bundle
    ? quote.sources.map(({ from: _from, ...source }) => ({
        ...source,
        agentId: source.agentId ?? "",
        agentName: source.agentName ?? "Advisor",
      }))
    : undefined;
  return {
    messageId: first.messageId,
    agentId: first.agentId,
    content: sources
      ? sources.map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 100)}`).join(" · ")
      : first.content,
    workspaceId: first.workspaceId || undefined,
    from: first.from,
    ...(aside && {
      asideId: aside.id,
      anchorMessageId: aside.anchorMessageId,
      anchorPreview: aside.anchorPreview,
    }),
    ...(sources && { sources }),
  };
}

function fromWireQuote(quote: MessageQuote): QuotedComposerMessage {
  const [first, ...rest] = quote.sources ?? [];
  return {
    sources: [
      first ?? {
        messageId: quote.messageId,
        agentId: quote.agentId,
        content: quote.content,
        workspaceId: quote.workspaceId ?? "",
        from: quote.from,
      },
      ...rest,
    ],
    ...(quote.asideId && {
      aside: {
        id: quote.asideId,
        anchorMessageId: quote.anchorMessageId,
        anchorPreview: quote.anchorPreview,
      },
    }),
  };
}

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return (
    a.text === b.text &&
    a.targetAgentId === b.targetAgentId &&
    a.note === b.note &&
    a.quote === b.quote &&
    a.annotations === b.annotations &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((attachment, index) => attachment === b.attachments[index])
  );
}

export class ComposerDraftStore {
  readonly textareaRef: { current: HTMLTextAreaElement | null };

  private readonly graduated = new Map<string, string>();
  private readonly drafts = new Map<string, VersionedDraft>();
  private readonly advisorsByAnchor = new Map<string, DraftAsidePick[]>();
  private retryByAside = new Map<string, { targets: string[]; draftRevision: number }>();
  private readonly asideRouteEpoch = new Map<string, number>();
  private readonly recoveredDrafts = new Map<string, ComposerDraft>();
  private readonly listeners = new Set<() => void>();
  private activeQuote: QuotedComposerMessage | null = null;
  private asideScope: AsideScope | null = null;
  private invitingKey: string | null = null;
  private revision = 0;
  private focusOnOpen: string | null = null;
  private visibleDraft = EMPTY_DRAFT;
  private snapshotTarget: ComposerDraftTarget | null = null;
  private pendingCancellations = 0;
  private sending = false;
  private uploading = false;
  private snapshot: ComposerDraftSnapshot;

  constructor(private context: ComposerDraftContext) {
    this.textareaRef = context.textareaRef ?? { current: null };
    this.snapshot = this.readSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ComposerDraftSnapshot => this.snapshot;

  private presentActiveLiveDraft(liveKey: string): void {
    if (this.activeDraftKey() !== liveKey) return;
    const keepFocus =
      typeof document !== "undefined" && document.activeElement === this.textareaRef.current;
    this.presentDraft(this.drafts.get(liveKey) ?? EMPTY_DRAFT, keepFocus);
  }

  // Explicit retargeting invalidates both armed retries and in-flight receipts.
  private bumpAsideRoute(asideId: string): void {
    this.retryByAside.delete(asideId);
    this.asideRouteEpoch.set(asideId, (this.asideRouteEpoch.get(asideId) ?? 0) + 1);
  }

  // Retry is revision-pinned: any draft edit bumps revision and disarms it.
  private activeRetryFor(asideId: string): string[] | null {
    const retry = this.retryByAside.get(asideId);
    if (!retry) return null;
    return this.drafts.get(asideDraftKey(asideId))?.revision === retry.draftRevision
      ? retry.targets
      : null;
  }

  syncContext(ctx: ComposerDraftContext): void {
    this.context = ctx;
    if (this.asideScope && ctx.workspaceId !== this.asideScope.parentWorkspaceId)
      this.asideScope = null;
    const key = this.activeDraftKey();
    if (this.snapshotTarget?.key !== key) {
      this.visibleDraft = key ? (this.drafts.get(key) ?? EMPTY_DRAFT) : EMPTY_DRAFT;
      this.snapshot = this.readSnapshot();
    }
  }

  private activeDraftKey(): string | null {
    const { workspaceId } = this.context;
    if (!workspaceId) return null;
    if (this.asideScope && this.asideScope.parentWorkspaceId === workspaceId) {
      return scopeDraftKey(this.asideScope);
    }
    return workspaceId;
  }

  private readSnapshot(): ComposerDraftSnapshot {
    const inAside =
      !!this.asideScope && this.asideScope.parentWorkspaceId === this.context.workspaceId;
    const key = this.activeDraftKey();
    const { workspaceId } = this.context;
    if (key !== this.snapshotTarget?.key)
      this.snapshotTarget = key && workspaceId ? { workspaceId, key } : null;
    return {
      target: this.snapshotTarget,
      quotedMsg: inAside ? this.visibleDraft.quote : (this.activeQuote ?? this.visibleDraft.quote),
      annotations: this.visibleDraft.annotations,
      attachments: this.visibleDraft.attachments,
      targetAgentId: this.visibleDraft.targetAgentId,
      text: this.visibleDraft.text,
      note: this.visibleDraft.note,
      sending: this.sending,
      uploading: this.uploading,
      asideScope: inAside ? this.asideScope : null,
      asideRetryTargetIds:
        inAside && this.asideScope?.kind === "live"
          ? this.activeRetryFor(this.asideScope.asideId)
          : null,
    };
  }

  private publishSnapshot(): void {
    const next = this.readSnapshot();
    const previous = this.snapshot;
    if (
      next.target === previous.target &&
      next.quotedMsg === previous.quotedMsg &&
      next.annotations === previous.annotations &&
      next.attachments === previous.attachments &&
      next.targetAgentId === previous.targetAgentId &&
      next.text === previous.text &&
      next.note === previous.note &&
      next.sending === previous.sending &&
      next.uploading === previous.uploading &&
      next.asideScope === previous.asideScope &&
      next.asideRetryTargetIds === previous.asideRetryTargetIds
    )
      return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  // Commit in the input action, not a React effect: an ack may arrive in the
  // same batch as a field edit or a workspace switch.
  private storeDraft(
    wsId: string,
    draft: ComposerDraft,
    activeQuoteEdited = false,
  ): VersionedDraft {
    const previous = this.drafts.get(wsId);
    if (!activeQuoteEdited && previous && sameDraft(previous, draft)) return previous;
    const stored = { ...draft, revision: ++this.revision };
    this.drafts.set(wsId, stored);
    const { workspaceId, selectedWsId } = this.context;
    if (this.activeDraftKey() === wsId && selectedWsId.current === workspaceId) {
      this.visibleDraft = stored;
    }
    return stored;
  }

  private captureDraft(wsId: string): VersionedDraft {
    return this.drafts.get(wsId) ?? this.storeDraft(wsId, EMPTY_DRAFT);
  }

  private presentDraft(draft: ComposerDraft, focus: boolean): void {
    this.visibleDraft = draft;
    this.context.dismissSuggestions();
    const input = this.textareaRef.current;
    if (!input) return;
    input.value = draft.text;
    fitComposer(input);
    if (focus) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(draft.text.length, draft.text.length);
    }
  }

  private applyDraft(wsId: string, draft: ComposerDraft, focus = false): void {
    const stored = this.storeDraft(wsId, draft);
    const { workspaceId, selectedWsId } = this.context;
    if (this.activeDraftKey() === wsId && selectedWsId.current === workspaceId) {
      this.presentDraft(stored, focus);
    } else if (focus && selectedWsId.current === wsId && workspaceId !== wsId) {
      this.focusOnOpen = wsId;
    }
  }

  presentActiveDraft(): void {
    const { hasComposer } = this.context;
    const key = this.activeDraftKey();
    if (!key || !hasComposer) return;
    const focus = this.focusOnOpen === key;
    this.focusOnOpen = null;
    this.presentDraft(this.drafts.get(key) ?? EMPTY_DRAFT, focus);
    this.publishSnapshot();
  }

  private stashCurrentDraft(parentWorkspaceId: string): void {
    if (this.context.workspaceId === parentWorkspaceId && this.textareaRef.current) {
      const currentKey = this.activeDraftKey();
      if (currentKey && !this.drafts.has(currentKey) && this.textareaRef.current.value.length > 0) {
        this.storeDraft(currentKey, { ...EMPTY_DRAFT, text: this.textareaRef.current.value });
      }
    }
  }

  enterDraftAsideScope = (parentWorkspaceId: string, anchorMessageId: string): void => {
    if (this.context.selectedWsId.current !== parentWorkspaceId || this.isAsideInviting) return;
    this.stashCurrentDraft(parentWorkspaceId);
    const key = draftAsideKey(parentWorkspaceId, anchorMessageId);
    this.graduated.delete(key);
    const current = this.asideScope;
    const picks =
      current?.kind === "draft" &&
      current.parentWorkspaceId === parentWorkspaceId &&
      current.anchorMessageId === anchorMessageId
        ? current.picks
        : (this.advisorsByAnchor.get(key) ?? []);
    this.asideScope = {
      kind: "draft",
      parentWorkspaceId,
      anchorMessageId,
      picks,
      pickerOpen: true,
    };
    const draft = this.captureDraft(key);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      const touch = isCoarseTouch();
      if (
        touch &&
        typeof document !== "undefined" &&
        document.activeElement === this.textareaRef.current
      ) {
        this.textareaRef.current?.blur();
      }
      this.presentDraft(draft, !touch);
    }
    this.publishSnapshot();
  };

  toggleDraftPick = (target: ComposerDraftTarget, pick: DraftAsidePick): void => {
    if (this.asideScope?.kind !== "draft" || !this.isActiveTarget(target)) return;
    const exists = this.asideScope.picks.some((p) => sameLogicalModel(p.model, pick.model));
    const picks = exists
      ? this.asideScope.picks.filter((p) => !sameLogicalModel(p.model, pick.model))
      : [...this.asideScope.picks, pick];
    this.asideScope = { ...this.asideScope, picks };
    this.advisorsByAnchor.set(
      draftAsideKey(this.asideScope.parentWorkspaceId, this.asideScope.anchorMessageId),
      picks,
    );
    this.publishSnapshot();
  };

  updateDraftPick = (
    target: ComposerDraftTarget,
    model: string,
    patch: Partial<DraftAsidePick>,
  ): void => {
    if (this.asideScope?.kind !== "draft" || !this.isActiveTarget(target)) return;
    let changed = false;
    const picks = this.asideScope.picks.map((p) => {
      if (!sameLogicalModel(p.model, model)) return p;
      changed = true;
      return { ...p, ...patch };
    });
    if (!changed) return;
    this.asideScope = { ...this.asideScope, picks };
    this.advisorsByAnchor.set(
      draftAsideKey(this.asideScope.parentWorkspaceId, this.asideScope.anchorMessageId),
      picks,
    );
    this.publishSnapshot();
  };

  setAsidePickerOpen = (target: ComposerDraftTarget, open: boolean): void => {
    if (!this.isActiveTarget(target)) return;
    if (this.isAsideInviting && !open) return;
    if (!this.asideScope || this.asideScope.pickerOpen === open) return;
    this.asideScope = { ...this.asideScope, pickerOpen: open };
    if (
      open &&
      isCoarseTouch() &&
      typeof document !== "undefined" &&
      document.activeElement === this.textareaRef.current
    ) {
      this.textareaRef.current?.blur();
    }
    this.publishSnapshot();
  };

  enterAsideScope = (
    parentWorkspaceId: string,
    asideId: string,
    targetAgentId: string | null = null,
  ): void => {
    if (this.context.selectedWsId.current !== parentWorkspaceId || this.isAsideInviting) return;
    this.stashCurrentDraft(parentWorkspaceId);
    const anchor = this.context.getAsideAnchorMessageId?.(asideId);
    if (anchor) this.migrateDraftAsideToLive(draftAsideKey(parentWorkspaceId, anchor), asideId);
    if (targetAgentId != null) this.bumpAsideRoute(asideId);
    this.asideScope = {
      kind: "live",
      parentWorkspaceId,
      asideId,
      targetAgentId,
      pickerOpen: false,
    };
    const key = asideDraftKey(asideId);
    const asideDraft = this.drafts.get(key) ?? EMPTY_DRAFT;
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(asideDraft, true);
    }
    this.publishSnapshot();
  };

  setAsideTargetAgent = (target: ComposerDraftTarget, agentId: string | null): void => {
    if (this.asideScope?.kind !== "live" || !this.isActiveTarget(target)) return;
    if (this.asideScope.targetAgentId === agentId) return;
    // Changing the chip reroutes the next send; drop any pending or in-flight retry.
    this.bumpAsideRoute(this.asideScope.asideId);
    this.asideScope = { ...this.asideScope, targetAgentId: agentId };
    this.publishSnapshot();
  };

  // Move any unsent content from a draft aside key into the live aside's draft
  // slot, deleting the old draft key and updating the textarea only if that
  // live aside is currently active in the composer.
  private migrateDraftAsideToLive(draftKey: string, asideId: string): VersionedDraft {
    const draft = this.drafts.get(draftKey);
    this.drafts.delete(draftKey);
    this.advisorsByAnchor.delete(draftKey);
    const liveKey = asideDraftKey(asideId);
    const existingLive = this.drafts.get(liveKey);
    this.graduated.set(draftKey, liveKey);
    let merged = existingLive;
    if (draft && (hasPayload(draft) || draft.quote)) {
      if (!existingLive || (!hasPayload(existingLive) && !existingLive.quote)) {
        this.drafts.set(liveKey, draft);
        merged = draft;
      } else {
        merged = this.storeDraft(liveKey, combineDrafts(existingLive, draft));
      }
    }
    merged ??= this.captureDraft(liveKey);
    if (
      merged !== existingLive &&
      this.activeDraftKey() === liveKey &&
      this.context.selectedWsId.current === this.context.workspaceId &&
      this.context.hasComposer
    ) {
      this.presentActiveLiveDraft(liveKey);
    }
    return merged;
  }

  // A vanished live aside exits; a draft anchor with a live aside transitions to it.
  reconcileAsideScope = (): void => {
    const scope = this.asideScope;
    if (!scope || scope.parentWorkspaceId !== this.context.workspaceId) return;
    if (scope.kind === "live") {
      if (this.context.hasAside && !this.context.hasAside(scope.asideId)) {
        this.retryByAside.delete(scope.asideId);
        this.asideRouteEpoch.delete(scope.asideId);
        this.exitAsideScope(
          { workspaceId: scope.parentWorkspaceId, key: scopeDraftKey(scope) },
          true,
        );
      }
      return;
    }
    const asideId = this.context.findAsideIdByAnchor?.(
      scope.parentWorkspaceId,
      scope.anchorMessageId,
    );
    if (!asideId) return;
    const draftKey = draftAsideKey(scope.parentWorkspaceId, scope.anchorMessageId);
    this.migrateDraftAsideToLive(draftKey, asideId);
    this.asideScope = {
      kind: "live",
      parentWorkspaceId: scope.parentWorkspaceId,
      asideId,
      targetAgentId: null,
      pickerOpen: false,
    };
    const liveKey = asideDraftKey(asideId);
    if (this.context.hasComposer) {
      this.presentActiveLiveDraft(liveKey);
    }
    this.publishSnapshot();
  };

  setAsideInviting = (target: ComposerDraftTarget, inviting: boolean): void => {
    if (inviting && this.isActiveTarget(target)) this.invitingKey = target.key;
    else if (!inviting && this.invitingKey === target.key) this.invitingKey = null;
  };

  get isAsideInviting(): boolean {
    return this.invitingKey !== null && this.invitingKey === this.activeDraftKey();
  }

  private isActiveTarget({ workspaceId, key }: ComposerDraftTarget): boolean {
    return this.activeDraftKey() === key && this.context.selectedWsId.current === workspaceId;
  }

  focusDraft = (target: ComposerDraftTarget): void => {
    if (this.isActiveTarget(target)) this.textareaRef.current?.focus({ preventScroll: true });
  };

  exitAsideScope = (target: ComposerDraftTarget, force = false): boolean => {
    if (!this.asideScope || !this.isActiveTarget(target)) return false;
    if (this.isAsideInviting && !force) return false;
    if (force && this.invitingKey === target.key) this.invitingKey = null;
    const { parentWorkspaceId } = this.asideScope;
    this.asideScope = null;
    const mainDraft = this.captureDraft(parentWorkspaceId);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.publishSnapshot();
    return true;
  };

  recordTextEdit = ({ key }: ComposerDraftTarget, text: string): void => {
    // The revision bump disarms any retry pinned to the previous revision.
    this.storeDraft(key, { ...this.captureDraft(key), text });
    this.publishSnapshot();
  };

  replaceComposerText = ({ key }: ComposerDraftTarget, text: string): void => {
    this.applyDraft(key, { ...this.captureDraft(key), text }, true);
    this.publishSnapshot();
  };

  setRecipient = (target: ComposerDraftTarget, targetAgentId: string | null): void => {
    if (!this.isActiveTarget(target) || this.asideScope) return;
    this.storeDraft(target.key, { ...this.captureDraft(target.key), targetAgentId });
    this.publishSnapshot();
  };

  clearTextIfMatches = (wsId: string, expectedText: string): boolean => {
    const current = this.drafts.get(wsId);
    if (!current || current.text !== expectedText) return false;
    this.applyDraft(wsId, { ...current, text: "", targetAgentId: null }, false);
    this.publishSnapshot();
    return true;
  };

  setQuote = (target: ComposerDraftTarget, quote: QuotedComposerMessage): void => {
    if (this.isAsideInviting && target.key !== target.workspaceId) return;
    this.updateQuote(target, quote);
  };

  private quoteAt({ workspaceId, key }: ComposerDraftTarget): QuotedComposerMessage | null {
    const stored = this.drafts.get(key)?.quote ?? null;
    return key === workspaceId ? (this.activeQuote ?? stored) : stored;
  }

  private updateQuote(target: ComposerDraftTarget, quote: QuotedComposerMessage | null): void {
    const { workspaceId, key } = target;
    const draft = this.captureDraft(key);
    if (
      key === workspaceId &&
      this.context.selectedWsId.current === workspaceId &&
      (quote || this.activeQuote)
    ) {
      this.activeQuote = quote;
      // The quote travels, but this workspace's pending receipt must see the edit.
      this.storeDraft(key, draft, true);
    } else {
      this.storeDraft(key, { ...draft, quote });
    }
    this.publishSnapshot();
  }

  removeQuoteSource = (
    target: ComposerDraftTarget,
    quote: QuotedComposerMessage,
    messageId: string,
  ): void => {
    if (this.quoteAt(target) !== quote) return;
    const [first, ...rest] = quote.sources.filter((source) => source.messageId !== messageId);
    if (rest.length + 1 === quote.sources.length) return;
    this.updateQuote(target, first ? { ...quote, sources: [first, ...rest] } : null);
  };

  removeQuote = (target: ComposerDraftTarget, quote: QuotedComposerMessage): void => {
    if (this.quoteAt(target) === quote) this.updateQuote(target, null);
  };

  appendFiles = ({ key }: ComposerDraftTarget, files: readonly File[]): void => {
    if (!files.length) return;
    key = this.resolveDraftKey(key);
    const draft = this.captureDraft(key);
    const attachments = files.map((file): PendingAttachment =>
      file.type.startsWith("image/")
        ? { kind: "image", file, preview: URL.createObjectURL(file), name: file.name }
        : { kind: "file", file, uploaded: null },
    );
    this.storeDraft(key, { ...draft, attachments: [...draft.attachments, ...attachments] });
    this.publishSnapshot();
  };

  removeAttachment = ({ key }: ComposerDraftTarget, attachment: PendingAttachment): void => {
    const draft = this.captureDraft(key);
    if (!draft.attachments.includes(attachment)) return;
    this.storeDraft(key, {
      ...draft,
      attachments: draft.attachments.filter((entry) => entry !== attachment),
    });
    if (attachment.kind === "image" && attachment.file) URL.revokeObjectURL(attachment.preview);
    this.publishSnapshot();
  };

  pendingWork(): "busy" | "draft" | null {
    if (this.sending || this.uploading || this.invitingKey || this.pendingCancellations)
      return "busy";
    if (this.activeQuote || this.recoveredDrafts.size || this.textareaRef.current?.value)
      return "draft";
    for (const draft of this.drafts.values()) {
      if (hasPayload(draft) || draft.quote) return "draft";
    }
    for (const picks of this.advisorsByAnchor.values()) if (picks.length) return "draft";
    return null;
  }

  composerHasDraft = ({ workspaceId, key }: ComposerDraftTarget): boolean => {
    const draft = this.drafts.get(workspaceId);
    const scopedDraft = key !== workspaceId ? this.drafts.get(key) : undefined;
    return !!(
      this.activeQuote ||
      draft?.note ||
      draft?.text.trim() ||
      draft?.quote ||
      draft?.annotations.length ||
      draft?.attachments.length ||
      (scopedDraft && hasPayload(scopedDraft)) ||
      scopedDraft?.quote
    );
  };

  onCancelQueued = (wsId: string, message: Message): void => {
    const { cancelQueued, showError, setNotice } = this.context;
    const authorized = this.captureDraft(wsId);
    const authorizedQuote = this.activeQuote;
    this.pendingCancellations++;
    void cancelQueued(wsId, message.id).then((outcome) => {
      this.pendingCancellations--;
      let cancelled: Message | undefined;
      if (outcome.kind === "cancelled") cancelled = outcome.message;
      else if (outcome.kind === "unknown") {
        if (outcome.removed) cancelled = message;
        else {
          showError(
            "Queue cancellation unconfirmed\nYour draft is unchanged. Check the queue before retrying.",
          );
          return;
        }
      } else return;
      if (!cancelled || !canRestoreQueuedDraft(cancelled)) return;

      const { content: text, files = [] } = cancelled;
      const recovered: ComposerDraft = {
        text,
        quote: cancelled.quote ? fromWireQuote(cancelled.quote) : null,
        annotations: [],
        attachments: [
          ...restoreImages(cancelled.images ?? []),
          ...files.map((uploaded): PendingAttachment => ({ kind: "file", file: null, uploaded })),
        ],
        note: "",
        targetAgentId: cancelled.to ?? cancelled.queuedFor ?? null,
      };
      // A newer draft was never approved for replacement. Keep the
      // recovered draft for the next successful send of that newer one.
      if (this.drafts.get(wsId)?.revision !== authorized.revision) {
        this.recoveredDrafts.set(wsId, recovered);
        setNotice({
          title: "Newer draft kept",
          detail: "The cancelled draft will return after you send this one.",
        });
        return;
      }
      this.recoveredDrafts.delete(wsId);
      // A background recovery must not dismiss the quote in another composer.
      if (this.context.selectedWsId.current === wsId && this.activeQuote === authorizedQuote)
        this.activeQuote = null;
      this.applyDraft(wsId, recovered, true);
      for (const attachment of authorized.attachments) {
        if (attachment.kind === "image" && attachment.file) URL.revokeObjectURL(attachment.preview);
      }
      this.publishSnapshot();
    });
  };

  textFor = (key: string) => this.captureDraft(key).text;

  appendTranscript = (wsId: string, text: string) => {
    this.applyDraft(wsId, { ...this.captureDraft(wsId), text });
    this.publishSnapshot();
  };

  attachAnnotations = (key: string, annotations: PickItem[]) => {
    this.storeDraft(key, { ...this.captureDraft(key), annotations });
    this.publishSnapshot();
  };

  noteFor(key: string) {
    return this.captureDraft(key).note;
  }
  setNote(key: string, note: string) {
    this.storeDraft(key, { ...this.captureDraft(key), note });
    this.publishSnapshot();
  }

  resolveDraftKey = (key: string) => this.graduated.get(key) ?? key;

  moveDraft(target: ComposerDraftTarget, destination: DraftDestination, picks?: DraftAsidePick[]) {
    if (!this.isActiveTarget(target) || this.sending || this.isAsideInviting) return;
    const { workspaceId, key } = target;
    const to =
      destination.kind === "main"
        ? workspaceId
        : destination.kind === "live"
          ? asideDraftKey(destination.asideId)
          : draftAsideKey(workspaceId, destination.anchorMessageId);
    if (to === key) return;
    const from = this.captureDraft(key);
    const quote = this.quoteAt(target);
    const existing = this.captureDraft(to);
    if (
      (quote && (existing.quote || (to === workspaceId && this.activeQuote))) ||
      (key === workspaceId && this.activeQuote && from.quote) ||
      existing.annotations.some((p) => from.annotations.some((other) => p.key === other.key))
    ) {
      this.context.showError("Resolve overlapping selections or quotes before moving the draft.");
      return;
    }
    if (key === workspaceId) this.activeQuote = null;
    this.storeDraft(to, combineDrafts(existing, { ...from, quote }));
    this.storeDraft(key, EMPTY_DRAFT);
    if (destination.kind === "main") this.exitAsideScope(target);
    else if (destination.kind === "live") this.enterAsideScope(workspaceId, destination.asideId);
    else {
      if (picks) {
        // A parked Aside keeps its choices; aliases of a model share one advisor seat.
        const merged = [...(this.advisorsByAnchor.get(to) ?? [])];
        for (const pick of picks) {
          if (!merged.some((p) => sameLogicalModel(p.model, pick.model))) merged.push(pick);
        }
        this.advisorsByAnchor.set(to, merged);
      }
      this.enterDraftAsideScope(workspaceId, destination.anchorMessageId);
      if (picks && this.snapshotTarget) this.setAsidePickerOpen(this.snapshotTarget, false);
    }
  }

  private async preparePayload(
    submitted: ComposerDraft,
    usesPi: () => boolean,
  ): Promise<SendPayload> {
    let text = draftContent(submitted);
    const images: MessageAttachment[] = [];
    const files: MessageAttachment[] = [];

    this.uploading = true;
    this.publishSnapshot();
    try {
      const pending = submitted.attachments.filter((a) => a.kind === "image");
      const pendingFiles = submitted.attachments.filter((a) => a.kind === "file");
      const needsUpload =
        pendingFiles.length > 0 || (pending.length > 0 && submitted.annotations.length === 0);
      const uploader = needsUpload ? await import("./uploadImage") : null;
      const uploads = await Promise.allSettled(
        pendingFiles.map(
          async (attachment) =>
            (attachment.uploaded ??= await uploader!.uploadFile(attachment.file!)),
        ),
      );
      for (const entry of uploads) {
        if (entry.status === "rejected") throw entry.reason;
        files.push(entry.value);
      }
      if (submitted.annotations.length) {
        const { prepareAnnotations } = await import("./annotationSend");
        const prepared = await prepareAnnotations(submitted.annotations, text, pending, usesPi);
        images.push(...prepared.images);
        text = prepared.text;
      } else if (pending.length) {
        images.push(...(await uploader!.uploadImages(pending, [], usesPi)).flat());
      }
    } catch (e) {
      throw new Error(`Attachment upload failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.uploading = false;
      this.publishSnapshot();
    }
    return { content: text, ...(images.length && { images }), ...(files.length && { files }) };
  }

  private async sendToAside(
    scope: AsideScope,
    submitted: VersionedDraft,
    payload: SendPayload,
    epoch: number,
    retry: string[] | null,
  ) {
    const { sendAside, getAsideAnchorMessageId, showError } = this.context;
    const anchorMessageId =
      scope.kind === "draft" ? scope.anchorMessageId : getAsideAnchorMessageId?.(scope.asideId);
    if (!anchorMessageId || !sendAside) {
      showError("Aside session unavailable.");
      return;
    }
    const route =
      scope.kind === "draft"
        ? {
            advisors: scope.picks.map((p) => ({
              ...p,
              carryForward: p.contextMode === "fork" ? false : p.carryForward,
            })),
          }
        : retry?.length
          ? { targetAgentIds: retry, retryTargetsOnly: true }
          : scope.targetAgentId
            ? { targetAgentIds: [scope.targetAgentId] }
            : {};
    const result = await sendAside({
      parentWorkspaceId: scope.parentWorkspaceId,
      anchorMessageId,
      ...payload,
      ...route,
      quote: toWireQuote(submitted.quote, true),
    });
    if (!result.ok) showError(result.error ?? "Failed to send aside message.");
    const id =
      scope.kind === "live"
        ? scope.asideId
        : (result.asideId ??
          this.context.findAsideIdByAnchor?.(scope.parentWorkspaceId, anchorMessageId));
    const key = scopeDraftKey(scope);
    const liveKey = id ? asideDraftKey(id) : key;
    if (scope.kind === "draft" && id) {
      this.migrateDraftAsideToLive(key, id);
      if (this.activeDraftKey() === key) {
        this.asideScope = {
          kind: "live",
          parentWorkspaceId: scope.parentWorkspaceId,
          asideId: id,
          targetAgentId: null,
          pickerOpen: false,
        };
        this.presentActiveLiveDraft(liveKey);
      }
    }
    if (this.drafts.get(liveKey)?.revision !== submitted.revision) return;
    if (!result.ok) {
      if (id && result.failedAgentIds?.length && (this.asideRouteEpoch.get(id) ?? 0) === epoch)
        this.retryByAside.set(id, {
          targets: [...new Set(result.failedAgentIds)],
          draftRevision: submitted.revision,
        });
      return;
    }
    if (id) this.retryByAside.delete(id);
    this.applyDraft(liveKey, EMPTY_DRAFT);
    for (const a of submitted.attachments)
      if (a.kind === "image" && a.file) URL.revokeObjectURL(a.preview);
  }

  handleSend = async (
    { workspaceId: wsId, key: targetKey }: ComposerDraftTarget,
    recipient: string | null,
  ): Promise<void> => {
    const { sealed, showError, selectedWsId } = this.context;
    if (
      this.activeDraftKey() !== targetKey ||
      selectedWsId.current !== wsId ||
      sealed ||
      this.sending
    )
      return;
    const submitted = this.captureDraft(targetKey);
    if (!hasPayload(submitted)) return;
    const scope = this.asideScope;
    if (scope?.kind === "draft" && !scope.picks.length) return;
    // A cancelled queued draft may already contain formatted selections.
    const authored = draftContent(submitted);
    const pickedQuote = scope ? null : this.activeQuote;
    this.sending = true;
    this.publishSnapshot();
    try {
      const epoch = scope?.kind === "live" ? (this.asideRouteEpoch.get(scope.asideId) ?? 0) : 0;
      const retry = scope?.kind === "live" ? this.activeRetryFor(scope.asideId) : null;
      const payload: SendPayload =
        submitted.attachments.length || submitted.annotations.length
          ? await this.preparePayload(
              submitted,
              () => this.context.usesPi?.(wsId, scope, authored, recipient, retry) ?? false,
            )
          : { content: authored };
      if (scope) {
        await this.sendToAside(scope, submitted, payload, epoch, retry);
        return;
      }
      const outcome = await this.context.sendMessage(
        wsId,
        payload.content,
        recipient ?? undefined,
        payload.images,
        toWireQuote(pickedQuote ?? submitted.quote),
        "composer",
        payload.files,
        undefined,
        authored && !authored.includes(SELECTION_CONTEXT) && payload.content.endsWith(authored)
          ? payload.content.length - authored.length
          : undefined,
      );
      if (outcome !== "accepted") return;
      const current = this.drafts.get(wsId);
      // A slow send must not clear a newer or concurrently recovered draft.
      if (current?.revision !== submitted.revision) return;
      if (pickedQuote && this.activeQuote === pickedQuote) this.activeQuote = null;
      const recovered = this.recoveredDrafts.get(wsId);
      this.recoveredDrafts.delete(wsId);
      // A picked quote shadows the recovered quote; it does not send it.
      this.applyDraft(
        wsId,
        recovered ?? { ...EMPTY_DRAFT, quote: pickedQuote ? submitted.quote : null },
      );
      for (const attachment of submitted.attachments) {
        if (
          attachment.kind === "image" &&
          attachment.file &&
          !recovered?.attachments.includes(attachment)
        )
          URL.revokeObjectURL(attachment.preview);
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : "Send failed.");
    } finally {
      this.sending = false;
      this.publishSnapshot();
    }
  };
}
