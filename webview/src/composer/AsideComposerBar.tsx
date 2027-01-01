import type { Workspace } from "../domain/client";
import { Icon } from "../ui/Icon";
import { agentQueues } from "../workspace/agents";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import type { AsideScope } from "./draftStore";

export { useAsideScope } from "./useAsideScope";

export function AsideComposerBar({
  asideScope,
  resolvedAside,
  projectSealed,
  anchorMessageId,
  onJumpToMessage,
  onSelectAsideAgent,
  onTogglePicker,
  onExitAsideScope,
  inviting = false,
}: {
  asideScope: AsideScope;
  resolvedAside?: Workspace;
  projectSealed: boolean;
  anchorMessageId?: string;
  inviting?: boolean;
  onJumpToMessage: (msgId: string) => void;
  onSelectAsideAgent: (agentId: string | null) => void;
  onTogglePicker: (open: boolean) => void;
  onExitAsideScope: () => void;
}) {
  const pickerLabel = asideScope.kind === "live" ? "Add advisors" : "Add or remove models";
  const chips =
    asideScope.kind === "draft"
      ? asideScope.picks.map((pick) => (
          <button
            key={pick.model}
            type="button"
            className="aside-scope-chip"
            aria-expanded={asideScope.pickerOpen}
            title={`${pick.name} (${shortModel(pick.model)})`}
            onClick={() => onTogglePicker(!asideScope.pickerOpen)}
          >
            <Avatar avatar={pick.avatar} color={pick.color} name={pick.name} size={18} inline />
            <span className="aside-scope-chip-name">{shortModel(pick.model)}</span>
            {pick.contextMode === "fork" && (
              <span className="aside-scope-chip-context">(fork)</span>
            )}
          </button>
        ))
      : resolvedAside!.agents.map((a) => {
          const isSelected = asideScope.targetAgentId === a.id;
          const isStreaming = agentQueues(a) || (!!a.busy && a.lastStreamAt != null);
          return (
            <button
              key={a.id}
              type="button"
              className={`aside-scope-chip${isSelected ? " active" : ""}`}
              aria-pressed={isSelected}
              title={isSelected ? `Clear reply target ${a.name}` : `Reply to ${a.name}`}
              onClick={() => onSelectAsideAgent(isSelected ? null : a.id)}
            >
              <span className="aside-scope-avatar">
                <AgentAvatar agent={a} size={18} inline />
                {isStreaming && <span className="aside-scope-dot" aria-hidden="true" />}
              </span>
              <span className="aside-scope-chip-name">{shortModel(a.model)}</span>
              {resolvedAside?.aside?.advisors[a.id]?.contextMode === "fork" && (
                <span className="aside-scope-chip-context">(fork)</span>
              )}
            </button>
          );
        });
  return (
    <div className="aside-scope-strip" role="region" aria-label="Aside composer scope">
      <button
        type="button"
        className="aside-scope-jump"
        aria-label="Jump to anchored message"
        title="Jump to anchored message"
        disabled={!anchorMessageId}
        onClick={() => anchorMessageId && onJumpToMessage(anchorMessageId)}
      >
        <Icon name="jump" />
      </button>
      <div className="aside-scope-chips">
        {chips.slice(0, -1)}
        <div className="aside-scope-tail">
          {chips.at(-1)}
          {!projectSealed && (
            <button
              type="button"
              className={`aside-scope-add${asideScope.pickerOpen ? " active" : ""}`}
              aria-label={pickerLabel}
              aria-expanded={asideScope.pickerOpen}
              title={pickerLabel}
              disabled={inviting}
              onClick={() => onTogglePicker(!asideScope.pickerOpen)}
            >
              <Icon name="plus" />
            </button>
          )}
        </div>
      </div>
      <div className="aside-scope-actions">
        <kbd className="aside-scope-esc" aria-hidden="true">
          Esc
        </kbd>
        <button
          type="button"
          className="aside-scope-close"
          aria-label="Exit aside"
          title="Exit aside (Esc)"
          disabled={inviting}
          onClick={onExitAsideScope}
        >
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}
