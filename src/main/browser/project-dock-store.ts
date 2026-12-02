/**
 * Which projects show their Web Hub in a window of their own instead of inside the Terminal
 * Manager. Docked is the default: every project's Web Hub lives in the manager's Web tab, and
 * only an explicit "Detach" gives a project its own window back. The choice is per project and
 * survives a restart; docking again forgets the detach.
 *
 * The file holds a JSON array of detached project ids. A missing, unreadable or malformed file is
 * an empty set: a lost preference costs one click, never a launch.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export class ProjectDockStore {
  private readonly detachedIds: Set<string>;

  constructor(private readonly filePath: string) {
    this.detachedIds = new Set(ProjectDockStore.read(filePath));
  }

  private static read(filePath: string): string[] {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
    } catch {
      return [];
    }
  }

  public isDocked(projectId: string): boolean {
    return !this.detachedIds.has(projectId);
  }

  /** Projects the person detached into their own window. */
  public detached(): string[] {
    return [...this.detachedIds];
  }

  /** Record the preference; returns whether it changed (an unchanged value writes nothing). */
  public set(projectId: string, docked: boolean): boolean {
    if (this.isDocked(projectId) === docked) return false;
    if (docked) this.detachedIds.delete(projectId);
    else this.detachedIds.add(projectId);
    this.persist();
    return true;
  }

  private persist(): void {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify([...this.detachedIds]), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
      console.warn('[project-dock] could not persist the dock preference:', err);
    }
  }

  /** Forget preferences of projects that no longer exist; returns whether anything was dropped. */
  public prune(isKnown: (projectId: string) => boolean): boolean {
    let changed = false;
    for (const id of [...this.detachedIds]) {
      if (!isKnown(id)) { this.detachedIds.delete(id); changed = true; }
    }
    if (changed) this.persist();
    return changed;
  }
}
