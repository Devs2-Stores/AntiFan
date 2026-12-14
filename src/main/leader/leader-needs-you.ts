/**
 * Lightweight Needs-You Aggregator for the Leader Board.
 *
 * Reads pending mid-round worker questions (`<job>/questions/q-<n>.json` without matching
 * `q-<n>.answer.json`, matching `scripts/leader/ask-leader.mjs`) with zero background timers
 * and zero SQLite bus coupling.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  LeaderNeedsYouAnswerRequest,
  LeaderNeedsYouImage,
  LeaderNeedsYouItem,
  LeaderNeedsYouOption,
} from '../../shared/contracts';
import { StorageLocations } from '../config/storage-locations';
import { leaderJobsRoot } from './leader-jobs-board';

const QUESTION_FILE_RE = /^q-(\d+)\.json$/;
const QUESTION_ID_RE = /^q-(\d+)$/;
const MAX_IMAGE_BYTES_DEFAULT = 2 * 1024 * 1024;
const MAX_IMAGES_PER_ITEM_DEFAULT = 4;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const RECOMMENDED_MARKER_RE = /\((?:recommended|khuyến nghị|khuyen nghi)\)/i;
const IMAGE_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?()[\]]+\.(?:png|jpe?g|webp)|(?:\/[^\s"'`<>|*?()[\]]+)+\.(?:png|jpe?g|webp))/gi;

export interface LeaderNeedsYouOptions {
  /** Override directories scanned for leader jobs/questions. */
  leaderDirs?: readonly string[];
  /** Maximum image size in bytes (exclusive upper bound, default: 2 MiB). */
  maxImageBytes?: number;
  /** Maximum inline image thumbnails returned per item (default: 4). */
  maxImagesPerItem?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Environment override used when deriving default leader dirs. */
  env?: NodeJS.ProcessEnv;
}

export interface LeaderNeedsYouListResult {
  ok: boolean;
  items: LeaderNeedsYouItem[];
}

export interface LeaderNeedsYouAnswerResult {
  ok: boolean;
  delivered?: boolean;
  error?: string;
}

interface RawWorkerQuestion {
  id?: unknown;
  round?: unknown;
  worker?: unknown;
  text?: unknown;
  options?: unknown;
  askedAt?: unknown;
  images?: unknown;
  attachments?: unknown;
}

function defaultLeaderDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  try {
    candidates.push(path.join(StorageLocations.getDataRoot(), 'leader'));
  } catch {
    // Fallback when storage locations are unavailable in isolated tests.
  }
  try {
    candidates.push(leaderJobsRoot(env));
  } catch {
    // Ignore fallback failure.
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of candidates) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolved);
  }
  return unique;
}

function safeReadJson<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, '')) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const tmp = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
      if (attempt >= 8 || !RENAME_RETRY_CODES.has(code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // Best-effort cleanup.
        }
        throw err;
      }
      try {
        Atomics.wait(sleepBuf, 0, 0, 25 * (attempt + 1));
      } catch {
        // Ignore Atomics fallback.
      }
    }
  }
}

function isValidAnswerFile(answerPath: string, expectedId: string): boolean {
  const parsed = safeReadJson<Record<string, unknown>>(answerPath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.id !== undefined && parsed.id !== expectedId) return false;
  return typeof parsed.text === 'string' || typeof parsed.choice === 'string';
}

function parseEpochMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function normalizeExplicitOption(raw: string): LeaderNeedsYouOption {
  const trimmed = raw.trim();
  const recommended = RECOMMENDED_MARKER_RE.test(trimmed);
  const cleanLabel = trimmed.replace(RECOMMENDED_MARKER_RE, '').replace(/\s{2,}/g, ' ').trim();
  return {
    label: cleanLabel || trimmed,
    value: trimmed,
    ...(recommended ? { recommended: true } : {}),
  };
}

/**
 * Extracts trailing bullet choices from Leader markdown notes such as:
 *   Question text?
 *      - Option A (recommended)
 *      - Option B
 */
export function extractOptionsFromNote(note: string): {
  options: LeaderNeedsYouOption[];
  recommendedOption?: string;
} {
  if (!note || typeof note !== 'string') return { options: [] };
  const lines = note.replace(/\r\n/g, '\n').split('\n');
  let end = lines.length - 1;
  while (end >= 0 && !lines[end]!.trim()) {
    end -= 1;
  }
  if (end < 0) return { options: [] };

  const collected: string[] = [];
  let cursor = end;
  while (cursor >= 0) {
    const line = lines[cursor]!;
    const match = /^\s*[-*]\s+(.+)$/.exec(line);
    if (!match) break;
    const item = match[1]!.trim();
    if (item) collected.unshift(item);
    cursor -= 1;
  }

  // Only treat trailing bullets as choices when there are at least 2 options and the line above
  // looks like a question/prompt (or a recommended marker is present).
  const headerLine = cursor >= 0 ? lines[cursor]!.trim() : '';
  const hasRecommended = collected.some((entry) => RECOMMENDED_MARKER_RE.test(entry));
  const looksLikePrompt = headerLine.endsWith('?') || headerLine.endsWith(':') || hasRecommended;
  if (collected.length < 2 || !looksLikePrompt) {
    return { options: [] };
  }

  const options = collected.map((entry) => {
    const recommended = RECOMMENDED_MARKER_RE.test(entry);
    const label = entry.replace(RECOMMENDED_MARKER_RE, '').replace(/\s{2,}/g, ' ').trim();
    return {
      label: label || entry,
      value: label || entry,
      ...(recommended ? { recommended: true } : {}),
    };
  });
  const recommendedOption = options.find((opt) => opt.recommended)?.value;
  return {
    options,
    ...(recommendedOption ? { recommendedOption } : {}),
  };
}

function collectImagePathCandidates(rawSources: unknown[], text: string, baseDir?: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (rawPath: string) => {
    const cleaned = rawPath.trim().replace(/[),.;:!?]+$/, '');
    if (!cleaned) return;
    const resolved = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : baseDir
        ? path.resolve(baseDir, cleaned)
        : '';
    if (!resolved) return;
    const ext = path.extname(resolved).toLowerCase();
    if (!IMAGE_MIME_BY_EXT[ext]) return;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(resolved);
  };

  for (const src of rawSources) {
    if (!Array.isArray(src)) continue;
    for (const entry of src) {
      if (typeof entry === 'string') {
        pushCandidate(entry);
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.path === 'string') pushCandidate(rec.path);
        else if (typeof rec.filePath === 'string') pushCandidate(rec.filePath);
      }
    }
  }

  if (typeof text === 'string' && text.length > 0) {
    IMAGE_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMAGE_PATH_RE.exec(text)) !== null) {
      pushCandidate(match[0]);
    }
  }

  return candidates;
}

function readSafeInlineImages(
  candidatePaths: readonly string[],
  maxImageBytes: number,
  maxImagesPerItem: number,
): LeaderNeedsYouImage[] {
  const images: LeaderNeedsYouImage[] = [];
  for (const filePath of candidatePaths) {
    if (images.length >= maxImagesPerItem) break;
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) continue;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0 || stat.size >= maxImageBytes) continue;
      const bytes = fs.readFileSync(filePath);
      if (bytes.length === 0 || bytes.length >= maxImageBytes) continue;
      images.push({
        name: path.basename(filePath),
        path: filePath,
        mimeType,
        dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
        sizeBytes: bytes.length,
      });
    } catch {
      // Missing or unreadable attachment is silently skipped.
    }
  }
  return images;
}

interface DiscoveredQuestionDir {
  jobId: string;
  jobDir: string;
  questionsDir: string;
  jobTitle?: string;
}

function discoverQuestionDirs(leaderDirs: readonly string[], withJobDetails = true): DiscoveredQuestionDir[] {
  const found: DiscoveredQuestionDir[] = [];
  const seenQuestionsDirs = new Set<string>();

  const registerDir = (jobDir: string, fallbackJobId: string) => {
    const questionsDir = path.join(jobDir, 'questions');
    let qStat: fs.Stats | undefined;
    try {
      qStat = fs.statSync(questionsDir, { throwIfNoEntry: false });
    } catch {
      return;
    }
    if (!qStat?.isDirectory()) return;

    let canonicalQDir: string;
    try {
      canonicalQDir = fs.realpathSync.native(questionsDir);
    } catch {
      canonicalQDir = path.resolve(questionsDir);
    }
    const key = process.platform === 'win32' ? canonicalQDir.toLowerCase() : canonicalQDir;
    if (seenQuestionsDirs.has(key)) return;
    seenQuestionsDirs.add(key);
    if (!withJobDetails) {
      found.push({ jobId: fallbackJobId, jobDir, questionsDir });
      return;
    }

    const jobMeta = safeReadJson<Record<string, unknown>>(path.join(jobDir, 'job.json'));
    const jobId =
      typeof jobMeta?.job === 'string' && jobMeta.job.trim()
        ? jobMeta.job.trim()
        : fallbackJobId;
    const jobTitle =
      typeof jobMeta?.title === 'string' && jobMeta.title.trim()
        ? jobMeta.title.trim()
        : typeof jobMeta?.goal === 'string' && jobMeta.goal.trim()
          ? jobMeta.goal.trim()
          : undefined;

    found.push({ jobId, jobDir, questionsDir, ...(jobTitle ? { jobTitle } : {}) });
  };

  for (const rootDir of leaderDirs) {
    if (!rootDir) continue;
    let rootStat: fs.Stats;
    try {
      rootStat = fs.statSync(rootDir);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    // Support direct `<leaderDir>/questions/q-*.json`
    registerDir(rootDir, path.basename(rootDir) || 'leader');

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      registerDir(path.join(rootDir, entry.name), entry.name);
    }
  }

  return found;
}

function readQuestion(file: string) {
  const raw = safeReadJson<RawWorkerQuestion & { text: string }>(file);
  return raw && typeof raw.text === 'string' && raw.text.trim() ? raw : null;
}

// Only retain validity, never the text or images. A malformed answer must not hide
// a question, so counting file names alone is not equivalent to the open board.
type Validity = { ino: number; size: number; mtimeMs: number; ctimeMs: number; valid: boolean };
let badgeFiles = new Map<string, Validity>();

export function countLeaderNeedsYou(options: LeaderNeedsYouOptions = {}) {
  const next = new Map<string, Validity>();
  const valid = (file: string, answerId?: string) => {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(file, { throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (!stat?.isFile()) return false;
    const { ino, size, mtimeMs, ctimeMs } = stat;
    let hit = badgeFiles.get(file);
    if (!hit || hit.ino !== ino || hit.size !== size || hit.mtimeMs !== mtimeMs || hit.ctimeMs !== ctimeMs) {
      hit = { ino, size, mtimeMs, ctimeMs, valid: answerId ? isValidAnswerFile(file, answerId) : !!readQuestion(file) };
    }
    next.set(file, hit);
    return hit.valid;
  };

  let count = 0;
  for (const { questionsDir } of discoverQuestionDirs(options.leaderDirs ?? defaultLeaderDirs(options.env), false)) {
    let names: Set<string>;
    try {
      names = new Set(fs.readdirSync(questionsDir));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!QUESTION_FILE_RE.test(name)) continue;
      const id = name.slice(0, -5);
      const answer = `${id}.answer.json`;
      if (names.has(answer) && valid(path.join(questionsDir, answer), id)) continue;
      if (valid(path.join(questionsDir, name))) count++;
    }
  }
  badgeFiles = next;
  return { ok: true, count };
}

function readPendingLeaderQuestions(
  leaderDirs: readonly string[],
  maxImageBytes: number,
  maxImagesPerItem: number,
): LeaderNeedsYouItem[] {
  const dirs = discoverQuestionDirs(leaderDirs);
  const items: LeaderNeedsYouItem[] = [];

  for (const dir of dirs) {
    let fileNames: string[];
    try {
      fileNames = fs.readdirSync(dir.questionsDir);
    } catch {
      continue;
    }

    const questionFiles = fileNames
      .map((name) => ({ name, match: QUESTION_FILE_RE.exec(name) }))
      .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
      .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));

    for (const { name } of questionFiles) {
      const id = name.slice(0, -'.json'.length);
      const answerPath = path.join(dir.questionsDir, `${id}.answer.json`);
      if (isValidAnswerFile(answerPath, id)) continue;

      const questionPath = path.join(dir.questionsDir, name);
      const raw = readQuestion(questionPath);
      if (!raw) continue;

      const qId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : id;
      const text = raw.text.trim();
      const rawOptions = Array.isArray(raw.options)
        ? raw.options.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];

      let options: LeaderNeedsYouOption[];
      let recommendedOption: string | undefined;
      if (rawOptions.length > 0) {
        options = rawOptions.map(normalizeExplicitOption);
        recommendedOption = options.find((o) => o.recommended)?.value;
      } else {
        const extracted = extractOptionsFromNote(text);
        options = extracted.options;
        recommendedOption = extracted.recommendedOption;
      }

      let fallbackMtime = 0;
      try {
        fallbackMtime = fs.statSync(questionPath).mtimeMs;
      } catch {
        fallbackMtime = Date.now();
      }
      const createdAt = parseEpochMs(raw.askedAt, fallbackMtime);
      const round = typeof raw.round === 'number' && Number.isFinite(raw.round) ? raw.round : null;
      const worker = typeof raw.worker === 'string' && raw.worker.trim() ? raw.worker.trim() : undefined;

      const imagePaths = collectImagePathCandidates([raw.images, raw.attachments], text, dir.jobDir);
      const images = readSafeInlineImages(imagePaths, maxImageBytes, maxImagesPerItem);

      const title = dir.jobTitle
        ? `${dir.jobTitle} (${qId})`
        : `${dir.jobId} · ${qId}`;

      items.push({
        id: qId,
        source: 'leader-question',
        title,
        question: text,
        options,
        ...(recommendedOption ? { recommendedOption } : {}),
        images,
        createdAt,
        jobId: dir.jobId,
        ...(worker ? { worker } : {}),
        round,
      });
    }
  }

  return items;
}

/**
 * Lists all unanswered Needs-You items across live Leader worker questions.
 */
export function listLeaderNeedsYou(options: LeaderNeedsYouOptions = {}): LeaderNeedsYouListResult {
  const leaderDirs = options.leaderDirs ?? defaultLeaderDirs(options.env);
  const maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES_DEFAULT;
  const maxImagesPerItem = options.maxImagesPerItem ?? MAX_IMAGES_PER_ITEM_DEFAULT;

  const leaderItems = readPendingLeaderQuestions(leaderDirs, maxImageBytes, maxImagesPerItem);
  leaderItems.sort((a, b) => a.createdAt - b.createdAt);

  return {
    ok: true,
    items: leaderItems,
  };
}

/**
 * Delivers an owner's answer to a live Leader worker question (`q-<n>.answer.json`).
 */
export function answerLeaderNeedsYou(
  payload: LeaderNeedsYouAnswerRequest,
  options: LeaderNeedsYouOptions = {},
): LeaderNeedsYouAnswerResult {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, delivered: false, error: 'Invalid answer payload' };
  }
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  const answer = typeof payload.answer === 'string' ? payload.answer.trim() : '';
  const source = payload.source;
  const jobId = typeof payload.jobId === 'string' ? payload.jobId.trim() : undefined;

  if (!id) {
    return { ok: false, delivered: false, error: 'Item id is required' };
  }
  if (!answer) {
    return { ok: false, delivered: false, error: 'Answer text is required' };
  }
  if (source !== 'leader-question') {
    return { ok: false, delivered: false, error: `Unsupported source: ${String(source)}` };
  }

  const nowMs = (options.now ?? Date.now)();

  if (!QUESTION_ID_RE.test(id)) {
    return { ok: false, delivered: false, error: `Invalid leader question id: ${id}` };
  }
  if (jobId && (jobId.includes('..') || jobId.includes('/') || jobId.includes('\\'))) {
    return { ok: false, delivered: false, error: `Invalid jobId: ${jobId}` };
  }

  const leaderDirs = options.leaderDirs ?? defaultLeaderDirs(options.env);
  const dirs = discoverQuestionDirs(leaderDirs);
  const matchedDir = dirs.find((dir) => {
    if (jobId && dir.jobId !== jobId && path.basename(dir.jobDir) !== jobId) {
      return false;
    }
    return fs.existsSync(path.join(dir.questionsDir, `${id}.json`));
  });

  if (!matchedDir) {
    return {
      ok: false,
      delivered: false,
      error: `Pending leader question not found: ${jobId ? `${jobId}/${id}` : id}`,
    };
  }

  const questionPath = path.join(matchedDir.questionsDir, `${id}.json`);
  const answerPath = path.join(matchedDir.questionsDir, `${id}.answer.json`);

  if (isValidAnswerFile(answerPath, id)) {
    return { ok: false, delivered: false, error: `Question ${id} was already answered` };
  }

  const rawQuestion = safeReadJson<RawWorkerQuestion>(questionPath);
  const rawOptions = Array.isArray(rawQuestion?.options)
    ? rawQuestion.options.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];

  // Preserve ask-leader.mjs / LJ reply contract: only include `choice` when it matches one of options verbatim.
  const verbatimChoice = rawOptions.find((opt) => opt.trim() === answer);

  const answerPayload: Record<string, unknown> = {
    id,
    text: answer,
    ...(verbatimChoice ? { choice: verbatimChoice } : {}),
    answeredBy: 'owner',
    answeredAt: nowMs,
  };

  try {
    writeJsonAtomic(answerPath, answerPayload);
    return { ok: true, delivered: true };
  } catch (err) {
    return {
      ok: false,
      delivered: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
