/**
 * Which project the Terminal Manager currently wants docked. The renderer's dock / hide / rect
 * messages are handled asynchronously (the project window may still be created), so a late
 * completion must not dock a project the person has already left or replaced.
 */
export class ProjectDockIntent {
  private wanted: string | undefined;

  public want(projectId: string): void { this.wanted = projectId; }

  /** Clears only when `projectId` is still the wanted one: a late hide of A never drops B. */
  public clear(projectId: string): void { if (this.wanted === projectId) this.wanted = undefined; }

  public isWanted(projectId: string): boolean { return this.wanted === projectId; }
}

/**
 * Register the intent synchronously, await the (possibly slow) window, and apply only when the
 * intent still holds afterwards. Returns whether `apply` ran.
 */
export async function dockWithIntent<T>(
  intent: ProjectDockIntent,
  projectId: string,
  prepare: () => Promise<T>,
  apply: (prepared: T) => void,
): Promise<boolean> {
  intent.want(projectId);
  const prepared = await prepare();
  if (!intent.isWanted(projectId)) return false;
  apply(prepared);
  return true;
}
