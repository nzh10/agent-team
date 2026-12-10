import type { RefObject } from "react";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import {
  clipAsidePreview,
  type AsideAdvisorSpec,
  type AsideContextMode,
  type AsideQuoteSource,
  type AsideResult,
  type CancelQueuedOutcome,
  type Message,
  type MessageImage,
  type MessageOrigin,
  type MessageQuote,
  type SendOutcome,
} from "../domain/client";
import { fitComposer } from "../viewport/fitComposer";
import { uploadImage } from "./uploadImage";

export type PendingImage = {
  file: File | null;
  preview: string;
  uploaded: MessageImage | null;
};

export type QuotedComposerMessage = {
  id: string;
  wsId?: string;
  agentId: string | null;
  authorName?: string;
  content: string;
  from?: MessageOrigin;
  sources?: AsideQuoteSource[];
  asideId?: string;
  // Root session the aside belongs to, captured where the quote was picked
  // so a quote that travels to another composer still jumps home.
  parentWorkspaceId?: string;
  anchorMessageId?: string;
  anchorPreview?: string;
};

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
  pendingImages: PendingImage[];
  targetOverride: string | null;
  mentionTarget: string | null;
  hasInput: boolean;
  sending: boolean;
  uploading: boolean;
  asideScope: AsideScope | null;
  asideRetryTargetIds: readonly string[] | null;
};

export type ComposerDraftContext = {
  workspaceId: string | null;
  selectedWsId: RefObject<string | null>;
  hasComposer: boolean;
  sealed: boolean;
  sendMessage: (
    wsId: string,
    content: string,
    target?: string,
    images?: MessageImage[],
    quote?: MessageQuote,
    source?: "composer",
  ) => Promise<SendOutcome>;
  sendAside?: (params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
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
  setNotice: (notice: string) => void;
  dismissSuggestions: () => void;
};

type ComposerDraft = {
  text: string;
  quote: QuotedComposerMessage | null;
  images: PendingImage[];
  target: string | null;
};
type VersionedDraft = ComposerDraft & { revision: number };
const EMPTY_DRAFT: ComposerDraft = { text: "", quote: null, images: [], target: null };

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

function toWireQuote(quote: QuotedComposerMessage | null): MessageQuote | undefined {
  if (!quote) return undefined;
  return {
    messageId: quote.sources?.length ? quote.sources[0].messageId : quote.id,
    agentId: quote.sources?.length ? quote.sources[0].agentId : quote.agentId,
    content: quote.content,
    workspaceId: quote.sources?.length ? (quote.asideId ?? quote.wsId) : quote.wsId,
    from: quote.from,
    ...(quote.asideId && { asideId: quote.asideId }),
    ...(quote.anchorMessageId && { anchorMessageId: quote.anchorMessageId }),
    ...(quote.anchorPreview && { anchorPreview: quote.anchorPreview }),
    ...(quote.sources?.length && { sources: quote.sources }),
  };
}

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return (
    a.text === b.text &&
    a.target === b.target &&
    a.quote === b.quote &&
    a.images.length === b.images.length &&
    a.images.every((image, index) => image === b.images[index])
  );
}

export class ComposerDraftStore {
  readonly textareaRef = { current: null as HTMLTextAreaElement | null };

  private readonly drafts = new Map<string, VersionedDraft>();
  private readonly draftPicksByAnchor = new Map<string, DraftAsidePick[]>();
  private retryByAside = new Map<string, { targets: string[]; draftRevision: number }>();
  private readonly asideRouteEpoch = new Map<string, number>();
  private readonly recoveredDrafts = new Map<string, ComposerDraft>();
  private readonly listeners = new Set<() => void>();
  private activeQuote: QuotedComposerMessage | null = null;
  private asideScope: AsideScope | null = null;
  private asideInviting = false;
  private revision = 0;
  private focusOnOpen: string | null = null;
  private visibleDraft = EMPTY_DRAFT;
  private sending = false;
  private uploading = false;
  private snapshot: ComposerDraftSnapshot;

  constructor(private context: ComposerDraftContext) {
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
    if (this.asideScope && ctx.workspaceId !== this.asideScope.parentWorkspaceId) {
      this.asideScope = null;
      const key = this.activeDraftKey();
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
    return {
      quotedMsg: inAside ? this.visibleDraft.quote : (this.activeQuote ?? this.visibleDraft.quote),
      pendingImages: inAside ? [] : this.visibleDraft.images,
      targetOverride: this.visibleDraft.target,
      mentionTarget: this.visibleDraft.text.match(/(?:^|\s)@(\S+)/)?.[1] ?? null,
      hasInput: this.visibleDraft.text.trim().length > 0,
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
      next.quotedMsg === previous.quotedMsg &&
      next.pendingImages === previous.pendingImages &&
      next.targetOverride === previous.targetOverride &&
      next.mentionTarget === previous.mentionTarget &&
      next.hasInput === previous.hasInput &&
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
      input.focus();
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
    if (this.asideInviting) return;
    this.stashCurrentDraft(parentWorkspaceId);
    const key = draftAsideKey(parentWorkspaceId, anchorMessageId);
    const current = this.asideScope;
    const picks =
      current?.kind === "draft" &&
      current.parentWorkspaceId === parentWorkspaceId &&
      current.anchorMessageId === anchorMessageId
        ? current.picks
        : (this.draftPicksByAnchor.get(key) ?? []);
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

  toggleDraftPick = (pick: DraftAsidePick): void => {
    if (this.asideScope?.kind !== "draft") return;
    const exists = this.asideScope.picks.some((p) => p.model === pick.model);
    const picks = exists
      ? this.asideScope.picks.filter((p) => p.model !== pick.model)
      : [...this.asideScope.picks, pick];
    this.asideScope = { ...this.asideScope, picks };
    this.draftPicksByAnchor.set(
      draftAsideKey(this.asideScope.parentWorkspaceId, this.asideScope.anchorMessageId),
      picks,
    );
    this.publishSnapshot();
  };

  updateDraftPick = (model: string, patch: Partial<DraftAsidePick>): void => {
    if (this.asideScope?.kind !== "draft") return;
    let changed = false;
    const picks = this.asideScope.picks.map((p) => {
      if (p.model !== model) return p;
      changed = true;
      return { ...p, ...patch };
    });
    if (!changed) return;
    this.asideScope = { ...this.asideScope, picks };
    this.draftPicksByAnchor.set(
      draftAsideKey(this.asideScope.parentWorkspaceId, this.asideScope.anchorMessageId),
      picks,
    );
    this.publishSnapshot();
  };

  setAsidePickerOpen = (open: boolean): void => {
    if (this.asideInviting && !open) return;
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
    if (this.asideInviting) return;
    this.stashCurrentDraft(parentWorkspaceId);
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

  setAsideTargetAgent = (agentId: string | null): void => {
    if (this.asideScope?.kind !== "live") return;
    if (this.asideScope.targetAgentId === agentId) return;
    // Changing the chip reroutes the next send; drop any pending or in-flight retry.
    this.bumpAsideRoute(this.asideScope.asideId);
    this.asideScope = { ...this.asideScope, targetAgentId: agentId };
    this.publishSnapshot();
  };

  // Move any unsent text from a draft aside key into the live aside's draft
  // slot, deleting the old draft key and updating the textarea only if that
  // live aside is currently active in the composer.
  private migrateDraftAsideToLive(draftKey: string, asideId: string): VersionedDraft {
    const draft = this.drafts.get(draftKey);
    this.drafts.delete(draftKey);
    this.draftPicksByAnchor.delete(draftKey);
    const liveKey = asideDraftKey(asideId);
    const existingLive = this.drafts.get(liveKey);
    const hasDraftPayload = Boolean(draft?.text || draft?.quote);
    let merged: VersionedDraft;
    if (!existingLive && hasDraftPayload && draft) {
      // Preserve the draft revision when moving into an empty live slot.
      this.drafts.set(liveKey, draft);
      merged = draft;
    } else {
      const live = this.captureDraft(liveKey);
      const nextText = live.text || draft?.text || "";
      const nextQuote = live.quote ?? draft?.quote ?? null;
      merged =
        nextText !== live.text || nextQuote !== live.quote
          ? this.storeDraft(liveKey, { ...live, text: nextText, quote: nextQuote })
          : live;
    }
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
        this.exitAsideScope(true);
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

  setAsideInviting = (inviting: boolean): void => {
    this.asideInviting = inviting;
  };

  get isAsideInviting(): boolean {
    return this.asideInviting;
  }

  exitAsideScope = (force = false): boolean => {
    const forced = force === true;
    if (this.asideInviting && !forced) return false;
    if (forced) this.asideInviting = false;
    if (!this.asideScope) return true;
    const { parentWorkspaceId } = this.asideScope;
    this.asideScope = null;
    const mainDraft = this.captureDraft(parentWorkspaceId);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.publishSnapshot();
    return true;
  };

  recordTextEdit = (text: string): void => {
    const key = this.activeDraftKey();
    if (!key) return;
    // The revision bump disarms any retry pinned to the previous revision.
    this.storeDraft(key, { ...this.captureDraft(key), text, target: null });
    this.publishSnapshot();
  };

  replaceComposerText = (text: string): void => {
    const key = this.activeDraftKey();
    if (!key) return;
    this.applyDraft(key, { ...this.captureDraft(key), text, target: null }, true);
    this.publishSnapshot();
  };

  clearTextIfMatches = (wsId: string, expectedText: string): boolean => {
    const current = this.drafts.get(wsId);
    if (!current || current.text !== expectedText) return false;
    this.applyDraft(wsId, { ...current, text: "", target: null }, false);
    this.publishSnapshot();
    return true;
  };

  appendTextForWorkspace = (wsId: string, append: (text: string) => string): void => {
    const draft = this.captureDraft(wsId);
    const text = append(draft.text);
    if (wsId === this.activeDraftKey()) this.replaceComposerText(text);
    else {
      this.storeDraft(wsId, { ...draft, text });
      this.focusOnOpen = wsId;
    }
  };

  handleQuote = (msg: Message): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const { id, agentId, content, from } = msg;
    const quoted: QuotedComposerMessage = { id, wsId, agentId, content, from };
    if (this.asideScope && this.asideScope.parentWorkspaceId === wsId) {
      if (this.asideInviting) return;
      const key = scopeDraftKey(this.asideScope);
      const draft = this.captureDraft(key);
      this.storeDraft(key, { ...draft, quote: quoted });
      this.textareaRef.current?.focus();
      this.publishSnapshot();
      return;
    }
    this.activeQuote = quoted;
    // The quote travels, but editing it is a newer edit in this workspace.
    this.storeDraft(wsId, this.captureDraft(wsId), true);
    this.publishSnapshot();
  };

  handleAsideSingleQuote = (opts: {
    parentWorkspaceId: string;
    asideId: string;
    anchorMessageId: string;
    anchorPreview?: string;
    agentName?: string;
    agentAvatar?: string;
    agentColor?: string;
    contextMode?: AsideContextMode;
    msg: Message;
  }): void => {
    if (this.asideInviting) return;
    if (this.asideScope && this.asideScope.parentWorkspaceId === opts.parentWorkspaceId) {
      const key = scopeDraftKey(this.asideScope);
      const draft = this.captureDraft(key);
      const quoted: QuotedComposerMessage = {
        id: opts.msg.id,
        wsId: opts.asideId,
        agentId: opts.msg.agentId,
        ...(opts.agentName ? { authorName: opts.agentName } : {}),
        content: opts.msg.content,
        asideId: opts.asideId,
        parentWorkspaceId: opts.parentWorkspaceId,
        anchorMessageId: opts.anchorMessageId,
        anchorPreview: opts.anchorPreview ?? "",
      };
      this.storeDraft(key, { ...draft, quote: quoted });
      this.textareaRef.current?.focus();
      this.publishSnapshot();
      return;
    }
    const source: AsideQuoteSource = {
      workspaceId: opts.asideId,
      messageId: opts.msg.id,
      agentId: opts.msg.agentId ?? "",
      agentName: opts.agentName ?? "Advisor",
      ...(opts.agentAvatar !== undefined ? { agentAvatar: opts.agentAvatar } : {}),
      ...(opts.agentColor !== undefined ? { agentColor: opts.agentColor } : {}),
      content: opts.msg.content,
      ...(opts.contextMode !== undefined ? { contextMode: opts.contextMode } : {}),
    };
    this.handleAsideBundleQuote({
      parentWorkspaceId: opts.parentWorkspaceId,
      asideId: opts.asideId,
      anchorMessageId: opts.anchorMessageId,
      anchorPreview: opts.anchorPreview ?? "",
      sources: [source],
    });
  };

  handleAsideBundleQuote = (opts: {
    parentWorkspaceId: string;
    asideId: string;
    anchorMessageId: string;
    anchorPreview: string;
    sources: AsideQuoteSource[];
  }): void => {
    if (this.asideInviting) return;
    if (!opts.sources.length) return;
    const first = opts.sources[0];
    const content = opts.sources
      .map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 100)}`)
      .join(" · ");
    this.activeQuote = {
      id: first.messageId,
      wsId: opts.asideId,
      agentId: first.agentId,
      content,
      sources: opts.sources,
      asideId: opts.asideId,
      parentWorkspaceId: opts.parentWorkspaceId,
      anchorMessageId: opts.anchorMessageId,
      anchorPreview: opts.anchorPreview,
    };
    if (this.asideScope) {
      this.asideScope = null;
    }
    const mainDraft = this.captureDraft(opts.parentWorkspaceId);
    if (this.context.workspaceId === opts.parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.storeDraft(opts.parentWorkspaceId, mainDraft, true);
    this.publishSnapshot();
  };

  removeQuoteSource = (messageId: string): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const inAside = !!this.asideScope && this.asideScope.parentWorkspaceId === wsId;
    const key = inAside ? scopeDraftKey(this.asideScope!) : wsId;
    const draft = this.captureDraft(key);
    const target = inAside ? draft.quote : (this.activeQuote ?? draft.quote);
    if (!target?.sources?.length) return;
    const remaining = target.sources.filter((s) => s.messageId !== messageId);
    if (remaining.length === target.sources.length) return;
    if (remaining.length === 0) {
      this.removeQuote();
      return;
    }
    const first = remaining[0];
    const updated: QuotedComposerMessage = {
      ...target,
      id: first.messageId,
      agentId: first.agentId,
      sources: remaining,
      content: remaining
        .map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 100)}`)
        .join(" · "),
    };
    if (!inAside && this.activeQuote) {
      this.activeQuote = updated;
      this.storeDraft(wsId, draft, true);
    } else {
      this.storeDraft(key, { ...draft, quote: updated });
    }
    this.publishSnapshot();
  };

  removeQuote = (): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const inAside = !!this.asideScope && this.asideScope.parentWorkspaceId === wsId;
    const key = inAside ? scopeDraftKey(this.asideScope!) : wsId;
    const draft = this.captureDraft(key);
    if (!inAside && this.activeQuote) {
      this.activeQuote = null;
      this.storeDraft(wsId, draft, true);
    } else this.storeDraft(key, { ...draft, quote: null });
    this.publishSnapshot();
  };

  appendImages = (files: File[]): void => {
    const wsId = this.context.workspaceId;
    if (!wsId || !files.length) return;
    const draft = this.captureDraft(wsId);
    const previews = files.map((file) => ({
      file,
      preview: URL.createObjectURL(file),
      uploaded: null,
    }));
    this.storeDraft(wsId, { ...draft, images: [...draft.images, ...previews] });
    this.publishSnapshot();
  };

  removePendingImage = (index: number): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const draft = this.captureDraft(wsId);
    const image = draft.images[index];
    if (!image) return;
    this.storeDraft(wsId, { ...draft, images: draft.images.filter((_, i) => i !== index) });
    if (image.file) URL.revokeObjectURL(image.preview);
    this.publishSnapshot();
  };

  composerHasDraft = (): boolean => {
    const wsId = this.context.workspaceId;
    if (!wsId) return false;
    const draft = this.drafts.get(wsId);
    const asideDraft =
      this.asideScope && this.asideScope.parentWorkspaceId === wsId
        ? this.drafts.get(scopeDraftKey(this.asideScope))
        : undefined;
    return !!(
      this.activeQuote ||
      draft?.text.trim() ||
      draft?.quote ||
      draft?.images.length ||
      asideDraft?.text.trim() ||
      asideDraft?.quote
    );
  };

  onCancelQueued = (message: Message): void => {
    const { workspaceId: wsId, cancelQueued, showError, setNotice } = this.context;
    if (!wsId) return;
    const authorized = this.captureDraft(wsId);
    const authorizedQuote = this.activeQuote;
    void cancelQueued(wsId, message.id).then((outcome) => {
      let cancelled: Message | undefined;
      if (outcome.kind === "cancelled") cancelled = outcome.message;
      else if (outcome.kind === "unknown") {
        if (outcome.removed) cancelled = message;
        else {
          showError(
            "Queue cancellation is unconfirmed. Check the queue before retrying; your draft is unchanged.",
          );
          return;
        }
      } else return;
      if (!cancelled || !canRestoreQueuedDraft(cancelled)) return;

      const recovered: ComposerDraft = {
        text: cancelled.content,
        quote: cancelled.quote
          ? {
              id: cancelled.quote.messageId,
              wsId: cancelled.quote.workspaceId,
              agentId: cancelled.quote.agentId,
              content: cancelled.quote.content,
              from: cancelled.quote.from,
              ...(cancelled.quote.sources && { sources: cancelled.quote.sources }),
              ...(cancelled.quote.asideId && { asideId: cancelled.quote.asideId }),
              ...(cancelled.quote.anchorMessageId && {
                anchorMessageId: cancelled.quote.anchorMessageId,
              }),
              ...(cancelled.quote.anchorPreview && {
                anchorPreview: cancelled.quote.anchorPreview,
              }),
            }
          : null,
        images: (cancelled.images ?? []).map((uploaded) => ({
          file: null,
          preview: uploaded.url,
          uploaded,
        })),
        target: cancelled.queuedFor ?? null,
      };
      // A newer draft was never approved for replacement. Keep the
      // recovered draft for the next successful send of that newer one.
      if (this.drafts.get(wsId)?.revision !== authorized.revision) {
        this.recoveredDrafts.set(wsId, recovered);
        setNotice("Newer draft kept; the cancelled draft will return after this draft is sent.");
        return;
      }
      this.recoveredDrafts.delete(wsId);
      // A background recovery must not dismiss the quote in another composer.
      if (this.context.selectedWsId.current === wsId && this.activeQuote === authorizedQuote)
        this.activeQuote = null;
      this.applyDraft(wsId, recovered, true);
      for (const image of authorized.images) {
        if (image.file && !recovered.images.includes(image)) URL.revokeObjectURL(image.preview);
      }
      this.publishSnapshot();
    });
  };

  handleSend = async (): Promise<void> => {
    const { workspaceId: wsId, sealed, sendMessage, showError } = this.context;
    if (!wsId || sealed || this.sending) return;
    if (this.asideScope && this.asideScope.parentWorkspaceId === wsId) {
      if (this.asideScope.kind === "draft") {
        const scope = this.asideScope;
        const key = draftAsideKey(scope.parentWorkspaceId, scope.anchorMessageId);
        const submitted = this.captureDraft(key);
        const text = submitted.text.trim();
        if (!text || scope.picks.length === 0) return;
        if (!this.context.sendAside) {
          showError("Aside session unavailable.");
          return;
        }
        this.sending = true;
        this.publishSnapshot();
        let settled = false;
        const wireQuote = toWireQuote(submitted.quote);
        try {
          const result = await this.context.sendAside({
            parentWorkspaceId: scope.parentWorkspaceId,
            anchorMessageId: scope.anchorMessageId,
            content: text,
            advisors: scope.picks.map((p) => ({
              name: p.name,
              model: p.model,
              avatar: p.avatar,
              color: p.color,
              ...(p.effort ? { effort: p.effort } : {}),
              ...(p.contextMode ? { contextMode: p.contextMode } : {}),
              carryForward: p.contextMode === "fork" ? false : p.carryForward,
            })),
            ...(wireQuote ? { quote: wireQuote } : {}),
          });
          if (!result.ok) {
            showError(result.error ?? "Failed to send aside message.");
            if (result.asideId) {
              // Aside created but some advisors missed it: move the unsent
              // text live and pin a retry to the submitted revision only.
              const asideId = result.asideId;
              const liveKey = asideDraftKey(asideId);
              const failedIds = [...new Set(result.failedAgentIds ?? [])];
              this.draftPicksByAnchor.delete(key);
              const draftEntry = this.drafts.get(key);
              const liveEntry = this.drafts.get(liveKey);
              if (draftEntry) {
                this.drafts.delete(key);
                if (!liveEntry && (draftEntry.text.trim().length > 0 || draftEntry.quote)) {
                  this.drafts.set(liveKey, draftEntry);
                }
              }
              if (
                failedIds.length > 0 &&
                this.drafts.get(liveKey)?.revision === submitted.revision &&
                (this.asideRouteEpoch.get(asideId) ?? 0) === 0
              ) {
                this.retryByAside.set(asideId, {
                  targets: failedIds,
                  draftRevision: submitted.revision,
                });
              }
              const currentScope = this.asideScope;
              if (
                currentScope?.kind === "draft" &&
                currentScope.parentWorkspaceId === scope.parentWorkspaceId &&
                currentScope.anchorMessageId === scope.anchorMessageId
              ) {
                this.asideScope = {
                  kind: "live",
                  parentWorkspaceId: scope.parentWorkspaceId,
                  asideId,
                  targetAgentId: null,
                  pickerOpen: false,
                };
              }
              if (this.activeDraftKey() === liveKey) this.presentActiveLiveDraft(liveKey);
              this.publishSnapshot();
            }
            return;
          }
          settled = true;
          const current = this.drafts.get(key);
          const sameDraftText = current?.revision === submitted.revision;
          const targetAsideId =
            result.asideId ??
            this.context.findAsideIdByAnchor?.(scope.parentWorkspaceId, scope.anchorMessageId);
          this.draftPicksByAnchor.delete(key);
          if (sameDraftText) this.drafts.delete(key);
          const liveKey = targetAsideId ? asideDraftKey(targetAsideId) : undefined;
          const liveCurrent = liveKey ? this.drafts.get(liveKey) : undefined;
          if (targetAsideId && !sameDraftText && (current?.text.trim().length || current?.quote)) {
            // Edited follow-up typed in flight: migrate it live, do not blank it.
            this.migrateDraftAsideToLive(key, targetAsideId);
          }
          const currentScope = this.asideScope;
          if (
            targetAsideId &&
            liveKey &&
            currentScope?.kind === "draft" &&
            currentScope.parentWorkspaceId === scope.parentWorkspaceId &&
            currentScope.anchorMessageId === scope.anchorMessageId
          ) {
            this.asideScope = {
              kind: "live",
              parentWorkspaceId: scope.parentWorkspaceId,
              asideId: targetAsideId,
              targetAgentId: null,
              pickerOpen: false,
            };
            if (liveCurrent?.revision === submitted.revision) {
              this.applyDraft(liveKey, EMPTY_DRAFT);
            } else if (this.activeDraftKey() === liveKey) {
              this.presentActiveLiveDraft(liveKey);
            }
          } else if (liveKey && liveCurrent?.revision === submitted.revision) {
            this.applyDraft(liveKey, EMPTY_DRAFT);
          } else if (liveKey && this.activeDraftKey() === liveKey) {
            this.presentActiveLiveDraft(liveKey);
          } else if (sameDraftText) {
            this.applyDraft(key, EMPTY_DRAFT);
          }
        } finally {
          this.sending = false;
          if (!settled) {
            const existingAsideId = this.context.findAsideIdByAnchor?.(
              scope.parentWorkspaceId,
              scope.anchorMessageId,
            );
            if (
              this.asideScope?.kind === "draft" &&
              this.asideScope.parentWorkspaceId === scope.parentWorkspaceId &&
              this.asideScope.anchorMessageId === scope.anchorMessageId
            ) {
              this.reconcileAsideScope();
            } else if (existingAsideId) {
              this.migrateDraftAsideToLive(key, existingAsideId);
            }
          }
          this.publishSnapshot();
        }
        return;
      }
      const scope = this.asideScope;
      const key = asideDraftKey(scope.asideId);
      const submitted = this.captureDraft(key);
      const text = submitted.text.trim();
      if (!text) return;
      const anchorMessageId = this.context.getAsideAnchorMessageId?.(scope.asideId);
      if (!anchorMessageId || !this.context.sendAside) {
        showError("Aside session unavailable.");
        return;
      }
      const retryIds = this.activeRetryFor(scope.asideId);
      const routeEpoch = this.asideRouteEpoch.get(scope.asideId) ?? 0;
      const wireQuote = toWireQuote(submitted.quote);
      this.sending = true;
      this.publishSnapshot();
      try {
        const result = await this.context.sendAside({
          parentWorkspaceId: scope.parentWorkspaceId,
          anchorMessageId,
          content: text,
          ...(retryIds?.length
            ? { targetAgentIds: retryIds, retryTargetsOnly: true }
            : scope.targetAgentId
              ? { targetAgentIds: [scope.targetAgentId] }
              : {}),
          ...(wireQuote ? { quote: wireQuote } : {}),
        });
        if (!result.ok) {
          showError(result.error ?? "Failed to send aside message.");
          if (
            result.failedAgentIds?.length &&
            this.drafts.get(key)?.revision === submitted.revision &&
            (this.asideRouteEpoch.get(scope.asideId) ?? 0) === routeEpoch &&
            submitted.text.trim().length > 0
          ) {
            this.retryByAside.set(scope.asideId, {
              targets: [...new Set(result.failedAgentIds)],
              draftRevision: submitted.revision,
            });
            this.publishSnapshot();
          }
          return;
        }
        this.retryByAside.delete(scope.asideId);
        if (this.drafts.get(key)?.revision === submitted.revision) {
          this.applyDraft(key, EMPTY_DRAFT);
        }
      } finally {
        this.sending = false;
        this.publishSnapshot();
      }
      return;
    }
    const submitted = this.captureDraft(wsId);
    const text = submitted.text.trim();
    if (!text && !submitted.images.length) return;
    const pickedQuote = this.activeQuote;
    const quote = pickedQuote ?? submitted.quote;
    this.sending = true;
    this.publishSnapshot();
    try {
      let images: MessageImage[] | undefined;
      if (submitted.images.length > 0) {
        this.uploading = true;
        this.publishSnapshot();
        try {
          images = await Promise.all(
            submitted.images.map((image) =>
              image.uploaded ? Promise.resolve(image.uploaded) : uploadImage(image.file!),
            ),
          );
        } catch (e) {
          console.error("Image upload failed:", e);
          showError(`Image upload failed: ${e instanceof Error ? e.message : String(e)}`);
          return;
        } finally {
          this.uploading = false;
          this.publishSnapshot();
        }
      }
      const outcome = await sendMessage(
        wsId,
        text,
        submitted.target ?? undefined,
        images,
        toWireQuote(quote),
        "composer",
      );
      // Retain only a definitively unsent draft. An unknown delivery may
      // already be in the conversation; don't leave it ready for a double-send.
      if (outcome === "not_sent" || outcome === "rejected") return;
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
      for (const image of submitted.images) {
        if (image.file && !recovered?.images.includes(image)) URL.revokeObjectURL(image.preview);
      }
    } finally {
      this.sending = false;
      this.publishSnapshot();
    }
  };
}
