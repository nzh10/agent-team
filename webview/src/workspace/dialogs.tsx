import { useState, useRef, useEffect, useMemo, useId, type CSSProperties } from "react";
import { catalogMatch, splitAcpEffortModel } from "../../../shared/models";
import type { TelemetryAction } from "../../../shared/telemetry";
import { recordTelemetry } from "../ui/telemetry";
import { EffortSelect, effortOf } from "./EffortSelect";
import { ModelSelect } from "./ModelSelect";
import type { AgentPreset, CodexAuthState, ModelOption, HostInfo } from "../domain/client";
import { Avatar } from "./avatar";
import { DialogFrame } from "./DialogFrame";
import { CopyButton } from "../ui/CopyButton";
import { Select } from "../ui/Select";

import { dedupeLogicalModels, isCodexSetup, needsCodexSetup, usableModels } from "./models";
export { ConfirmDialog } from "./ConfirmDialog";
export const CODEX_LOGIN_COMMAND = "npx codex login";

function cancelAddDialog(
  action: Extract<TelemetryAction, `dialog.add_${string}`>,
  close: () => void,
) {
  return () => {
    recordTelemetry(action, "cancel");
    close();
  };
}

function FormActions({
  label,
  disabled,
  onClose,
}: {
  label: string;
  disabled: boolean;
  onClose: () => void;
}) {
  return (
    <div className="dialog-actions">
      <button type="button" className="btn-secondary" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="btn-primary" disabled={disabled}>
        {label}
      </button>
    </div>
  );
}

function defaultAddSelection(
  selectableModels: ModelOption[],
  preset: AgentPreset | undefined,
  fallback: string,
) {
  const available =
    preset?.model &&
    catalogMatch(
      selectableModels.map((m) => m.id),
      preset.model,
    );
  const model = available ?? fallback;
  const requestedEffort =
    preset?.effort ??
    (preset?.model && available ? splitAcpEffortModel(preset.model)?.effort : undefined);
  const effort =
    (!preset?.model || available) &&
    requestedEffort &&
    effortOf(selectableModels, model).levels.includes(requestedEffort)
      ? requestedEffort
      : "";
  return { model, effort };
}

export function AddAgentDialog({
  newChat = false,
  presets,
  models,
  codexAuth,
  onOpenCodexSetup,
  suspended = false,
  onClose,
  onAdd,
}: {
  newChat?: boolean;
  presets: AgentPreset[];
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  suspended?: boolean;
  onClose: () => void;
  onAdd: (
    name: string,
    model: string,
    avatar: string,
    color: string,
    effort?: string,
    title?: string,
  ) => void;
}) {
  const showCodexHint = needsCodexSetup(codexAuth);
  const selectableModels = useMemo(
    () => dedupeLogicalModels(usableModels(models, codexAuth)),
    [codexAuth, models],
  );

  const [selectedPreset, setSelectedPreset] = useState(0);
  const initial = defaultAddSelection(selectableModels, presets[0], selectableModels[0]?.id ?? "");
  const [model, setModel] = useState(initial.model);
  const [effort, setEffort] = useState(initial.effort);

  // When models refresh live (e.g. after signing in to Codex and clicking
  // Re-check), pick a valid model if nothing usable was selected yet.
  useEffect(() => {
    if (model && selectableModels.some((m) => m.id === model)) return;
    const matched = model
      ? catalogMatch(
          selectableModels.map((m) => m.id),
          model,
        )
      : undefined;
    if (matched) {
      setModel(matched);
      setEffort((prev) => (effortOf(selectableModels, matched).levels.includes(prev) ? prev : ""));
      return;
    }
    const next = defaultAddSelection(
      selectableModels,
      presets[selectedPreset],
      selectableModels[0]?.id ?? "",
    );
    setModel(next.model);
    setEffort(next.effort);
  }, [selectableModels, model, presets, selectedPreset]);

  const chooseModel = (next: string) => {
    if (isCodexSetup(next)) {
      onOpenCodexSetup?.();
      return;
    }
    setModel(next);
    if (!effortOf(selectableModels, next).levels.includes(effort)) setEffort("");
  };
  const [title, setTitle] = useState("");
  const [customName, setCustomName] = useState("");

  const preset = presets[selectedPreset];
  const effortOptions = effortOf(selectableModels, model);
  const finalName = customName || preset?.name || "Agent";
  const cancel = newChat ? onClose : cancelAddDialog("dialog.add_agent", onClose);

  return (
    <DialogFrame
      className="agent-dialog"
      title={newChat ? "New chat" : "Add Agent"}
      onClose={cancel}
      suspended={suspended}
      onSubmit={(event) => {
        event.preventDefault();
        if (!model) return;
        if (!newChat) recordTelemetry("dialog.add_agent", "confirm");
        onAdd(
          finalName,
          model,
          preset?.avatar ?? "🤖",
          preset?.color ?? "#888",
          effort || undefined,
          ...(newChat && title.trim() ? [title.trim()] : []),
        );
        onClose();
      }}
    >
      <div
        className="preset-list"
        role="group"
        aria-label="Agent presets"
        style={{ "--preset-index": selectedPreset } as CSSProperties}
      >
        {presets.map((p, i) => (
          <button
            key={p.name}
            type="button"
            className="preset-item"
            aria-pressed={i === selectedPreset}
            onClick={() => {
              setSelectedPreset(i);
              if (p.model || p.effort) {
                const next = defaultAddSelection(selectableModels, p, model);
                setModel(next.model);
                setEffort(next.effort);
              }
              setCustomName("");
            }}
          >
            <span aria-hidden="true">
              <Avatar avatar={p.avatar} color={p.color} name={p.name} size={28} inline />
            </span>
            <span className="clip" title={p.name}>
              {p.name}
            </span>
          </button>
        ))}
      </div>

      <div className="agent-settings">
        {newChat && (
          <label className="dialog-field chat-title">
            <span>Chat title</span>
            <input
              data-dialog-focus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="New chat"
            />
          </label>
        )}
        <div className="dialog-field agent-model">
          <label className="dialog-field-label" htmlFor="add-agent-model">
            Model
          </label>
          <ModelSelect
            id="add-agent-model"
            variant="dialog"
            models={selectableModels}
            value={model}
            showCodexSetup={showCodexHint}
            onChange={chooseModel}
          />
          {showCodexHint && onOpenCodexSetup && (
            <button type="button" className="codex-auth-hint" onClick={onOpenCodexSetup}>
              Sign in to Codex…
            </button>
          )}
        </div>

        <label className="dialog-field">
          <span>{newChat ? "Agent name" : "Name (or use preset)"}</span>
          <input
            data-dialog-focus={newChat ? undefined : true}
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            placeholder={preset?.name}
          />
        </label>

        {effortOptions.levels.length > 0 && (
          <div className="dialog-field">
            <label className="dialog-field-label" htmlFor="add-agent-effort">
              Effort
            </label>
            <EffortSelect
              id="add-agent-effort"
              {...effortOptions}
              value={effort}
              onChange={setEffort}
              label="Reasoning effort"
              fresh
            />
          </div>
        )}
      </div>
      <FormActions label={newChat ? "Create chat" : "Add"} disabled={!model} onClose={cancel} />
    </DialogFrame>
  );
}

export function CodexSetupDialog({
  codexAuth,
  rechecking,
  onRecheck,
  onClose,
}: {
  codexAuth: CodexAuthState | null;
  rechecking: boolean;
  onRecheck: () => void;
  onClose: () => void;
}) {
  const [checkRequested, setCheckRequested] = useState(false);
  const sawRecheckingRef = useRef(false);

  useEffect(() => {
    if (rechecking) {
      sawRecheckingRef.current = true;
      return;
    }
    if (sawRecheckingRef.current && codexAuth?.authenticated) {
      sawRecheckingRef.current = false;
      onClose();
    }
  }, [rechecking, codexAuth?.authenticated, onClose]);

  const handleRecheck = () => {
    setCheckRequested(true);
    onRecheck();
  };

  const statusNote = (() => {
    if (rechecking) return null;
    if (codexAuth?.authenticated) return "Codex is signed in.";
    if (codexAuth?.status === "error") {
      return codexAuth.error ? `Check failed: ${codexAuth.error}` : "Check failed. Try again.";
    }
    if (codexAuth?.status === "unavailable") {
      return "Codex CLI binary is unavailable on the server.";
    }
    if (!codexAuth?.checkedAt) return "Waiting for the Codex sign-in status…";
    return checkRequested ? "Still signed out. Finish signing in, then select Re-check." : null;
  })();

  return (
    <DialogFrame
      title="Sign in to Codex"
      className="dialog-codex-setup"
      overlayClass="dialog-codex-setup-overlay"
      priority={1}
      onClose={onClose}
    >
      <p className="dialog-body">
        Run this command on the computer running YAAT. After signing in, select Re-check.
      </p>
      <div className="codex-cmd-box">
        <code className="codex-cmd-code">{CODEX_LOGIN_COMMAND}</code>
        <CopyButton
          className="btn-secondary codex-copy-btn"
          variant="menu"
          text={() => CODEX_LOGIN_COMMAND}
        />
      </div>
      {statusNote && (
        <p
          className={`codex-auth-status${codexAuth?.authenticated ? " authenticated" : ""}`}
          role="status"
        >
          {statusNote}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
        <button
          data-dialog-focus
          type="button"
          className="btn-primary"
          disabled={rechecking}
          aria-busy={rechecking}
          aria-live="polite"
          onClick={handleRecheck}
        >
          {rechecking ? "Checking…" : "Re-check"}
        </button>
      </div>
    </DialogFrame>
  );
}

// Projects can be organisational-only: no repository or checkout is needed.
export function CreateProjectDialog({
  hosts = [],
  onListDirs,
  dirSuggestions,
  onClose,
  onCreate,
}: {
  hosts?: HostInfo[];
  onClose: () => void;
  onCreate: (name: string, root: string | null) => void;
} & DirectorySource) {
  const [name, setName] = useState("");
  const [withoutGit, setWithoutGit] = useState(false);
  const local = hosts.find((host) => host.type === "local");
  const {
    path: root,
    field,
    dismiss,
  } = useDirectoryField({
    onListDirs: local?.connected === false ? undefined : onListDirs,
    dirSuggestions,
    disabled: withoutGit,
    label: "Repository path",
    placeholder: withoutGit ? "No repository" : "/path/to/repository",
  });
  const cancel = cancelAddDialog("dialog.add_project", onClose);
  const onEscape = () => {
    if (!dismiss()) cancel();
  };
  const canSubmit = name.trim().length > 0 && (withoutGit || root.trim().length > 0);
  return (
    <DialogFrame
      title="New Project"
      onClose={cancel}
      onEscape={onEscape}
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        recordTelemetry("dialog.add_project", "confirm");
        onCreate(name.trim(), withoutGit ? null : root.trim());
        onClose();
      }}
    >
      <label className="dialog-field">
        <span>Name</span>
        <input
          data-dialog-focus
          value={name}
          placeholder="Project name…"
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {field}
      <label className="dialog-checkbox">
        <input
          type="checkbox"
          checked={withoutGit}
          onChange={(e) => setWithoutGit(e.target.checked)}
        />
        <span>Create without a Git repository</span>
      </label>
      <FormActions label="Create project" disabled={!canSubmit} onClose={cancel} />
    </DialogFrame>
  );
}

type DirectorySource = {
  onListDirs?: (prefix: string) => void;
  dirSuggestions?: { prefix: string; dirs: string[] };
};

function useDirectoryField({
  onListDirs,
  dirSuggestions,
  initialPath = "",
  disabled = false,
  label,
  placeholder,
}: DirectorySource & {
  initialPath?: string;
  disabled?: boolean;
  label: string;
  placeholder: string;
}) {
  const [dirPath, setDirPath] = useState(initialPath);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestIdx, setSuggestIdx] = useState(-1);
  const inputId = useId();
  const listId = `${inputId}-directories`;
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    return () => {
      clearTimeout(debounceRef.current);
      clearTimeout(blurTimerRef.current);
    };
  }, []);

  const requestDirs = (value: string) => {
    clearTimeout(debounceRef.current);
    if (onListDirs) debounceRef.current = setTimeout(() => onListDirs(value), 120);
  };

  // The server echoes the prefix, so stale replies for older input are ignored.
  const suggestions =
    !disabled && onListDirs && dirSuggestions?.prefix === dirPath ? dirSuggestions.dirs : [];

  const expanded = suggestOpen && suggestions.length > 0;
  const activeIndex = expanded && suggestIdx < suggestions.length ? suggestIdx : -1;
  useEffect(() => {
    if (activeIndex !== -1) {
      document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeIndex, listId]);

  const closeSuggestions = () => {
    setSuggestOpen(false);
    setSuggestIdx(-1);
  };

  const handlePathChange = (value: string) => {
    setDirPath(value);
    setSuggestOpen(true);
    setSuggestIdx(-1);
    requestDirs(value);
  };

  const pickSuggestion = (dir: string) => {
    clearTimeout(debounceRef.current);
    setDirPath(dir);
    closeSuggestions();
  };

  const handlePathKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || !expanded) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSuggestIdx((activeIndex + 1) % suggestions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSuggestIdx(activeIndex > 0 ? activeIndex - 1 : suggestions.length - 1);
    } else if (e.key === "Enter" && activeIndex !== -1) {
      e.preventDefault();
      pickSuggestion(suggestions[activeIndex]);
    }
  };

  const field = (
    <div className="dialog-field path-field">
      <label className="dialog-field-label" htmlFor={inputId}>
        {label}
      </label>
      <input
        id={inputId}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={activeIndex !== -1 ? `${listId}-${activeIndex}` : undefined}
        value={dirPath}
        disabled={disabled}
        onChange={(e) => handlePathChange(e.target.value)}
        onKeyDown={handlePathKeyDown}
        onFocus={() => {
          clearTimeout(blurTimerRef.current);
          setSuggestOpen(true);
          requestDirs(dirPath);
        }}
        onBlur={() => {
          // Tapping/clicking anywhere else closes the list — the only way
          // to dismiss on mobile, where there is no Esc. Delayed so a
          // click that lands past the list (e.g. on Create after the
          // list shrinks) completes before the layout shifts. Picking a
          // suggestion never blurs: items preventDefault on mousedown.
          setSuggestIdx(-1);
          blurTimerRef.current = setTimeout(closeSuggestions, 150);
        }}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
      />
      {expanded && (
        <div
          className="dir-suggest"
          role="listbox"
          id={listId}
          aria-label={`${label} suggestions`}
          tabIndex={-1}
        >
          {suggestions.map((dir, i) => (
            <div
              key={dir}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === activeIndex}
              className={`dir-suggest-item${i === activeIndex ? " active" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pickSuggestion(dir);
              }}
            >
              {dir}
            </div>
          ))}
        </div>
      )}
    </div>
  );
  return {
    path: dirPath,
    field,
    dismiss: () => {
      if (!expanded) return false;
      closeSuggestions();
      return true;
    },
  };
}

// A workspace is just a name plus a directory, a session of that folder's
// project (the server brings the project and its lead the first time). The
// path field lists matching directories from the server for explicit selection.
export function CreateWorkspaceDialog({
  hosts,
  onClose,
  onCreate,
  onListDirs,
  dirSuggestions,
  initialPath,
  projectFolders = [],
}: {
  hosts: HostInfo[];
  onClose: () => void;
  onCreate: (name: string, path: string, hostId?: string, projectName?: string) => void;
  onListDirs: (prefix: string) => void;
  dirSuggestions: { prefix: string; dirs: string[] };
  initialPath: string;
  // Where the projects work (their repositories and worktrees): a folder
  // outside them all starts a project, which can be named here.
  projectFolders?: string[];
}) {
  const [name, setName] = useState("");
  const [projectName, setProjectName] = useState("");
  const [hostId, setHostId] = useState(hosts[0]?.id ?? "local");
  const {
    path: dirPath,
    field,
    dismiss,
  } = useDirectoryField({
    onListDirs,
    dirSuggestions,
    initialPath,
    label: "Directory path",
    placeholder: "~/workspace/...",
  });
  const cancel = cancelAddDialog("dialog.add_session", onClose);
  const onEscape = () => {
    if (!dismiss()) cancel();
  };

  const canSubmit = dirPath.trim().length > 0;
  const defaultName = dirPath.split("/").filter(Boolean).pop() ?? "";
  const folder = dirPath.trim().replace(/\/+$/, "");
  const newProject =
    defaultName !== "" &&
    defaultName !== "~" &&
    !projectFolders.some((f) => folder === f || folder.startsWith(`${f}/`));

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const finalName = (name.trim() || defaultName || "session").trim();
    const project = newProject ? projectName.trim() : "";
    recordTelemetry("dialog.add_session", "confirm");
    onCreate(finalName, dirPath.trim(), hostId || undefined, project || undefined);
    onClose();
  };

  return (
    <DialogFrame title="New Session" onClose={cancel} onEscape={onEscape} onSubmit={handleSubmit}>
      <label className="dialog-field">
        <span>Name</span>
        <input
          data-dialog-focus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={defaultName || "Session name…"}
        />
      </label>
      {field}
      {newProject && (
        <label className="dialog-field">
          <span>Project</span>
          <input
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
            placeholder={defaultName}
          />
        </label>
      )}
      {hosts.length > 1 && (
        <div className="dialog-field">
          <label className="dialog-field-label" htmlFor="create-session-host">
            Host
          </label>
          <Select
            id="create-session-host"
            value={hostId}
            options={hosts.map((h) => ({ value: h.id, label: h.label }))}
            onChange={setHostId}
          />
        </div>
      )}
      <FormActions label="Create session" disabled={!canSubmit} onClose={cancel} />
    </DialogFrame>
  );
}
