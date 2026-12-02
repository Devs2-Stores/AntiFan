/**
 * Which projects show their Web Hub inside the Terminal Manager instead of in a window of their
 * own. The choice is per project and survives a restart: clicking a project's Web tab docks it,
 * "Detach" gives it its window back. A project with no entry keeps its own window.
 *
 * The file holds a JSON array of project ids. A missing, unreadable or malformed file is an empty
 * set: a lost preference costs one click, never a launch.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export class ProjectDockStore {
  private readonly docked: Set<string>;

  constructor(private readonly filePath: string) {
    this.docked = new Set(ProjectDockStore.read(filePath));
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
    return this.docked.has(projectId);
  }

  public list(): string[] {
    return [...this.docked];
  }

  /** Record the preference; returns whether it changed (an unchanged value writes nothing). */
  public set(projectId: string, docked: boolean): boolean {
    if (this.docked.has(projectId) === docked) return false;
    if (docked) this.docked.add(projectId);
    else this.docked.delete(projectId);
    this.persist();
    return true;
  }

  private persist(): void {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify([...this.docked]), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
      console.warn('[project-dock] could not persist the dock preference:', err);
    }
  }

  /** Forget preferences of projects that no longer exist; returns whether anything was dropped. */
  public prune(isKnown: (projectId: string) => boolean): boolean {
    let changed = false;
    for (const id of [...this.docked]) {
      if (!isKnown(id)) { this.docked.delete(id); changed = true; }
    }
    if (changed) this.persist();
    return changed;
  }
}
