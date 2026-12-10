import type { WorkspaceLookup } from "../workspace/history-residency";
import type { Workspace } from "../workspace/workspace";

/**
 * Single owner of root workspaces and anchored aside rooms.
 * Keeps both collections behind named operations so every caller chooses
 * explicitly between root-only, aside-only, or unified (`any`/`all`) lookup.
 */
export class WorkspaceRegistry implements WorkspaceLookup {
  private readonly rootMap = new Map<string, Workspace>();
  private readonly asideMap = new Map<string, Workspace>();

  root(id: string): Workspace | undefined {
    return this.rootMap.get(id);
  }

  aside(id: string): Workspace | undefined {
    return this.asideMap.get(id);
  }

  any(id: string): Workspace | undefined {
    return this.rootMap.get(id) ?? this.asideMap.get(id);
  }

  hasRoot(id: string): boolean {
    return this.rootMap.has(id);
  }

  hasAside(id: string): boolean {
    return this.asideMap.has(id);
  }

  roots(): IterableIterator<Workspace> {
    return this.rootMap.values();
  }

  asides(): IterableIterator<Workspace> {
    return this.asideMap.values();
  }

  all(): Workspace[] {
    return this.asideMap.size
      ? [...this.rootMap.values(), ...this.asideMap.values()]
      : [...this.rootMap.values()];
  }

  allIds(): string[] {
    return this.asideMap.size
      ? [...this.rootMap.keys(), ...this.asideMap.keys()]
      : [...this.rootMap.keys()];
  }

  get rootCount(): number {
    return this.rootMap.size;
  }

  get asideCount(): number {
    return this.asideMap.size;
  }

  add(workspace: Workspace): void {
    if (workspace.aside) {
      this.asideMap.set(workspace.id, workspace);
    } else {
      this.rootMap.set(workspace.id, workspace);
    }
  }

  delete(id: string): boolean {
    return this.rootMap.delete(id) || this.asideMap.delete(id);
  }

  childrenOf(parentId: string): Workspace[] {
    const children: Workspace[] = [];
    for (const child of this.asideMap.values()) {
      if (child.aside?.parentWorkspaceId === parentId) children.push(child);
    }
    return children;
  }

  findAsideByAnchor(parentId: string, anchorMessageId: string): Workspace | undefined {
    for (const child of this.asideMap.values()) {
      if (
        child.aside?.parentWorkspaceId === parentId &&
        child.aside?.anchorMessageId === anchorMessageId
      ) {
        return child;
      }
    }
    return undefined;
  }

  parentOf(workspace: Workspace): Workspace | undefined {
    return workspace.aside ? this.rootMap.get(workspace.aside.parentWorkspaceId) : undefined;
  }

  /** Resolves the root workspace whose project seal state governs `target`. */
  sealSubject(target: Workspace | string | undefined): Workspace | undefined {
    if (!target) return undefined;
    const workspace = typeof target === "string" ? this.any(target) : target;
    if (!workspace) return undefined;
    return workspace.aside ? this.rootMap.get(workspace.aside.parentWorkspaceId) : workspace;
  }

  /** True when a root workspace and all of its child asides are idle. */
  familyIdle(workspace: Workspace): boolean {
    if (!workspace.isIdle) return false;
    if (workspace.aside) return true;
    return this.childrenOf(workspace.id).every((child) => child.isIdle);
  }
}
