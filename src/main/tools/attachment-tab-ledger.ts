/**
 * Which tabs each execution attachment created through `anti.browser.tabs.create`.
 */

export interface TabOwnerScope {
  workspaceId: string;
  projectId: string;
  originTerminalSessionId?: string;
}

export class AttachmentTabLedger {
  private readonly tabsByAttachment = new Map<string, Set<string>>();

  constructor(private readonly _options: { now?: () => number; ownerTtlMs?: number } = {}) {}

  bindAttachment(_attachmentId: string, _scope: TabOwnerScope | undefined): void {
    // Terminal-origin scoping removed; tab authority is by tabId alone.
  }

  record(attachmentId: string, tabId: string, _scope?: TabOwnerScope): void {
    if (!attachmentId || !tabId) return;
    let tabs = this.tabsByAttachment.get(attachmentId);
    if (!tabs) {
      tabs = new Set();
      this.tabsByAttachment.set(attachmentId, tabs);
    }
    tabs.add(tabId);
  }

  owns(attachmentId: string, tabId: string): boolean {
    return this.tabsByAttachment.get(attachmentId)?.has(tabId) === true;
  }

  prune(isLive: (tabId: string) => boolean): void {
    for (const [attachmentId, tabs] of this.tabsByAttachment) {
      for (const tabId of tabs) {
        if (!isLive(tabId)) tabs.delete(tabId);
      }
      if (tabs.size === 0) this.tabsByAttachment.delete(attachmentId);
    }
  }

  release(attachmentId: string): void {
    this.tabsByAttachment.delete(attachmentId);
  }

  retainAttachments(liveAttachmentIds: ReadonlySet<string>): void {
    for (const attachmentId of [...this.tabsByAttachment.keys()]) {
      if (!liveAttachmentIds.has(attachmentId)) this.release(attachmentId);
    }
  }
}
