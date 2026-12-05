import * as fs from 'node:fs';
import * as path from 'node:path';
import { ControlPlaneEvent, SESSION_FORMAT_VERSION, makeControlPlaneId } from '../../shared/control-plane-contracts';

export interface EventStoreHeader {
  formatVersion: number;
  projectId: string;
  workspaceId: string;
  createdAt: number;
}

export interface EventStoreOptions {
  filePath: string;
  projectId: string;
  workspaceId: string;
  maxEventBytes?: number;
  maxFileBytes?: number;
  maxArchives?: number;
  fsSeam?: EventStoreFs;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVES = 2;
const ROTATION_TAIL_EVENTS = 200;
const NON_TERMINAL_RUN_STATES = new Set(['queued', 'starting', 'streaming', 'waiting-tool', 'cancelling']);

interface EventStoreFs {
  existsSync: typeof fs.existsSync;
  mkdirSync: typeof fs.mkdirSync;
  readFileSync: typeof fs.readFileSync;
  writeFileSync: typeof fs.writeFileSync;
  appendFileSync: typeof fs.appendFileSync;
  renameSync: typeof fs.renameSync;
}

export class EventStore {
  private readonly fs: EventStoreFs;
  private readonly usingRealFs: boolean;
  private readonly maxEventBytes: number;
  private readonly maxFileBytes: number;
  private readonly maxArchives: number;
  private readonly header: EventStoreHeader;
  private persistedHeader: EventStoreHeader;
  private approxFileBytes = 0;
  private nextRotateAtBytes = 0;
  private nextSequence = 1;

  constructor(private readonly options: EventStoreOptions) {
    this.fs = options.fsSeam || fs;
    this.usingRealFs = !options.fsSeam;
    this.maxEventBytes = options.maxEventBytes ?? 1024 * 1024;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxArchives = options.maxArchives ?? DEFAULT_MAX_ARCHIVES;
    this.nextRotateAtBytes = this.maxFileBytes;
    this.header = { formatVersion: SESSION_FORMAT_VERSION, projectId: options.projectId, workspaceId: options.workspaceId, createdAt: Date.now() };
    this.persistedHeader = this.header;
    const initialLines = this.ensureInitialized();
    this.nextSequence = this.resolveInitialNextSequence(initialLines);
  }

  get filePath(): string { return this.options.filePath; }

  private validateHeaderLine(firstLine: string | undefined): EventStoreHeader {
    if (!firstLine) throw new Error('Event store is empty and cannot be recovered');
    const existing = JSON.parse(firstLine) as EventStoreHeader;
    if (existing.formatVersion !== SESSION_FORMAT_VERSION) throw new Error(`Unsupported event store format version: ${existing.formatVersion}`);
    if (existing.projectId !== this.options.projectId || existing.workspaceId !== this.options.workspaceId) throw new Error('Event store lineage does not match Project/Workspace');
    return existing;
  }

  private readFirstLineFast(): string | undefined {
    const fd = fs.openSync(this.options.filePath, 'r');
    try {
      for (const chunkSize of [4096, 65536]) {
        const buf = Buffer.allocUnsafe(chunkSize);
        const bytesRead = fs.readSync(fd, buf, 0, chunkSize, 0);
        if (bytesRead === 0) return undefined;
        const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
        if (nl !== -1 || bytesRead < chunkSize) {
          const end = nl === -1 ? bytesRead : nl;
          return buf.subarray(0, end).toString('utf8').replace(/\r$/, '').trim() || undefined;
        }
      }
      return this.readLines()[0];
    } finally {
      fs.closeSync(fd);
    }
  }

  private ensureInitialized(): string[] | null {
    const dir = path.dirname(this.options.filePath);
    if (!this.fs.existsSync(dir)) this.fs.mkdirSync(dir, { recursive: true });
    if (this.fs.existsSync(this.options.filePath)) {
      if (this.usingRealFs) {
        const first = this.readFirstLineFast();
        this.persistedHeader = this.validateHeaderLine(first);
        return null;
      }
      const lines = this.readLines();
      this.persistedHeader = this.validateHeaderLine(lines[0]);
      return lines;
    }
    const headerLine = `${JSON.stringify(this.header)}\n`;
    this.fs.writeFileSync(this.options.filePath, headerLine, 'utf8');
    this.persistedHeader = this.header;
    this.approxFileBytes = Buffer.byteLength(headerLine, 'utf8');
    return null;
  }

  private resolveInitialNextSequence(initialLines: string[] | null = null): number {
    if (!this.usingRealFs) {
      const lines = initialLines ?? this.readLines();
      this.persistedHeader = this.validateHeaderLine(lines[0]);
      if (lines.length <= 1) return 1;
      return this.replayFromLines(lines).reduce((max, event) => Math.max(max, event.sequence + 1), 1);
    }
    const fileSize = fs.statSync(this.options.filePath).size;
    this.approxFileBytes = fileSize;
    if (fileSize === 0) throw new Error('Event store header is missing');

    const tryTailWindow = (windowBytes: number): number | null => {
      const startOffset = Math.max(0, fileSize - windowBytes);
      const readLen = fileSize - startOffset;
      const buf = Buffer.allocUnsafe(readLen);
      const fd = fs.openSync(this.options.filePath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
      } finally {
        fs.closeSync(fd);
      }
      const slice = buf.subarray(0, bytesRead);

      // Parse newline boundaries directly on UTF-8 byte offsets so truncateSync never splits a multibyte character.
      const lineSlices: Array<{ startByte: number; endByte: number; text: string }> = [];
      let cursor = 0;
      if (startOffset > 0) {
        const firstNl = slice.indexOf(0x0a);
        if (firstNl === -1) return null;
        cursor = firstNl + 1;
      }
      while (cursor < slice.length) {
        const nl = slice.indexOf(0x0a, cursor);
        const end = nl === -1 ? slice.length : nl;
        const text = slice.subarray(cursor, end).toString('utf8').replace(/\r$/, '').trim();
        if (text.length > 0) {
          lineSlices.push({ startByte: startOffset + cursor, endByte: nl === -1 ? startOffset + end : startOffset + nl + 1, text });
        }
        if (nl === -1) break;
        cursor = nl + 1;
      }

      if (lineSlices.length === 0) return null;
      if (startOffset === 0 && lineSlices.length === 1) {
        this.validateHeaderLine(lineSlices[0]!.text);
        return 1;
      }

      const last = lineSlices[lineSlices.length - 1]!;
      try {
        const event = JSON.parse(last.text) as ControlPlaneEvent;
        if (event.formatVersion === SESSION_FORMAT_VERSION && typeof event.sequence === 'number' && typeof event.type === 'string') {
          return event.sequence + 1;
        }
      } catch {
        // Torn tail at the very end: repair via exact byte truncateSync when previous line is a valid event or header.
        if (lineSlices.length >= 2) {
          const prev = lineSlices[lineSlices.length - 2]!;
          try {
            if (startOffset === 0 && lineSlices.length === 2) {
              this.validateHeaderLine(prev.text);
              fs.truncateSync(this.options.filePath, prev.endByte);
              this.approxFileBytes = prev.endByte;
              return 1;
            }
            const prevEvent = JSON.parse(prev.text) as ControlPlaneEvent;
            if (prevEvent.formatVersion === SESSION_FORMAT_VERSION && typeof prevEvent.sequence === 'number' && typeof prevEvent.type === 'string') {
              fs.truncateSync(this.options.filePath, prev.endByte);
              this.approxFileBytes = prev.endByte;
              return prevEvent.sequence + 1;
            }
          } catch {}
        }
      }
      return null;
    };

    const fast = tryTailWindow(64 * 1024) ?? (fileSize > 64 * 1024 ? tryTailWindow(this.maxEventBytes + 4096) : null);
    if (fast !== null) return fast;
    return this.replay().reduce((max, event) => Math.max(max, event.sequence + 1), 1);
  }

  private readLines(): string[] {
    return this.fs.readFileSync(this.options.filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  }

  append<T>(event: Omit<ControlPlaneEvent<T>, 'formatVersion' | 'id' | 'sequence'>): ControlPlaneEvent<T> {
    const record: ControlPlaneEvent<T> = { ...event, formatVersion: SESSION_FORMAT_VERSION, id: makeControlPlaneId('event'), sequence: this.nextSequence++ };
    const line = JSON.stringify(record);
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > this.maxEventBytes) throw new Error(`Event exceeds ${this.maxEventBytes} byte limit`);
    this.fs.appendFileSync(this.options.filePath, `${line}\n`, 'utf8');
    this.approxFileBytes += lineBytes + 1;
    if (this.usingRealFs && this.maxFileBytes > 0 && this.approxFileBytes > this.nextRotateAtBytes) {
      this.rotateKeepingInFlight();
    }
    return record;
  }

  private rotateKeepingInFlight(): void {
    let tempPath: string | null = null;
    const bak1 = `${this.options.filePath}.bak.1`;
    let movedMainToBak1 = false;
    try {
      const allEvents = this.replay();
      const activeRuns = new Set<string>();
      for (const evt of allEvents) {
        const runId = evt.runId ?? (evt.payload as { runId?: unknown } | undefined)?.runId;
        if (typeof runId !== 'string' || !runId) continue;
        if (evt.type === 'run/start') {
          activeRuns.add(runId);
        } else if (evt.type === 'run/end') {
          activeRuns.delete(runId);
        } else if (evt.type === 'backend/status') {
          const state = (evt.payload as { state?: unknown } | undefined)?.state;
          if (typeof state === 'string') {
            if (NON_TERMINAL_RUN_STATES.has(state)) activeRuns.add(runId);
            else activeRuns.delete(runId);
          }
        }
      }

      const keptBySeq = new Map<number, ControlPlaneEvent>();
      for (const evt of allEvents) {
        const runId = evt.runId ?? (evt.payload as { runId?: unknown } | undefined)?.runId;
        if (typeof runId === 'string' && activeRuns.has(runId)) {
          keptBySeq.set(evt.sequence, evt);
        }
      }
      for (const evt of allEvents.slice(-ROTATION_TAIL_EVENTS)) {
        keptBySeq.set(evt.sequence, evt);
      }
      const keptEvents = [...keptBySeq.values()].sort((a, b) => a.sequence - b.sequence);
      const serialized = [JSON.stringify(this.persistedHeader), ...keptEvents.map((e) => JSON.stringify(e))].join('\n') + '\n';
      tempPath = `${this.options.filePath}.rot-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      fs.writeFileSync(tempPath, serialized, 'utf8');

      if (this.maxArchives > 0) {
        const oldest = `${this.options.filePath}.bak.${this.maxArchives}`;
        if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
        for (let idx = this.maxArchives - 1; idx >= 1; idx--) {
          const src = `${this.options.filePath}.bak.${idx}`;
          const dst = `${this.options.filePath}.bak.${idx + 1}`;
          if (fs.existsSync(src)) fs.renameSync(src, dst);
        }
        fs.renameSync(this.options.filePath, bak1);
        movedMainToBak1 = true;
      }
      fs.renameSync(tempPath, this.options.filePath);
      movedMainToBak1 = false;
      tempPath = null;
      this.approxFileBytes = Buffer.byteLength(serialized, 'utf8');
      this.nextRotateAtBytes = Math.max(this.maxFileBytes, Math.round(this.approxFileBytes * 1.5));
    } catch (err) {
      if (movedMainToBak1 && !fs.existsSync(this.options.filePath) && fs.existsSync(bak1)) {
        try { fs.renameSync(bak1, this.options.filePath); } catch {}
      }
      if (tempPath) {
        try { fs.unlinkSync(tempPath); } catch {}
      }
      this.nextRotateAtBytes = Math.max(this.maxFileBytes, Math.round(this.approxFileBytes * 1.5));
      console.warn('[EventStore] Non-fatal rotation skip:', err instanceof Error ? err.message : String(err));
    }
  }

  replay(): ControlPlaneEvent[] {
    return this.replayFromLines(this.readLines());
  }

  private replayFromLines(linesInput: string[]): ControlPlaneEvent[] {
    const lines = [...linesInput];
    const header = lines.shift();
    if (!header) throw new Error('Event store header is missing');
    const parsedHeader = JSON.parse(header) as EventStoreHeader;
    if (parsedHeader.formatVersion !== SESSION_FORMAT_VERSION) throw new Error(`Unsupported event store format version: ${parsedHeader.formatVersion}`);
    const events: ControlPlaneEvent[] = [];
    let validLineCount = 0;
    for (const [index, line] of lines.entries()) {
      try {
        const event = JSON.parse(line) as ControlPlaneEvent;
        if (event.formatVersion !== SESSION_FORMAT_VERSION || typeof event.sequence !== 'number' || typeof event.type !== 'string') throw new Error('Invalid event record');
        events.push(event);
        validLineCount = index + 1;
      } catch (error) {
        if (index === lines.length - 1) {
          const repaired = [header, ...lines.slice(0, validLineCount)].join('\n') + '\n';
          this.fs.writeFileSync(this.options.filePath, repaired, 'utf8');
          break;
        }
        throw new Error(`Event store contains corrupt data: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return events.sort((a, b) => a.sequence - b.sequence);
  }

  checkpoint(): void {
    const lines = this.readLines();
    const tempPath = `${this.options.filePath}.tmp-${process.pid}-${Date.now()}`;
    this.fs.writeFileSync(tempPath, `${lines.join('\n')}\n`, 'utf8');
    this.fs.renameSync(tempPath, this.options.filePath);
  }
}
