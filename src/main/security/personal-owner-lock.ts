import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CapabilityError,
  PERSONAL_OWNER_CAPSULE_ID,
  PERSONAL_OWNER_LOCK_CODE,
  PERSONAL_OWNER_PARTITION,
  PERSONAL_OWNER_PARTITION_RE,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_PROJECT_NAME,
  PERSONAL_OWNER_WORKSPACE_ID,
  derivePersonalOwnerProfilePartition,
  isPersonalOwnerCapsuleId,
  isPersonalOwnerProjectId,
  isPersonalOwnerWorkspaceId,
  type AuthenticatedCapabilityContext,
  type CapabilityRequestContext,
} from '../../shared/control-plane-contracts';
export { PERSONAL_OWNER_PARTITION_RE, derivePersonalOwnerProfilePartition };
import {
  PERSONAL_OWNER_DEFAULT_TTL_MINUTES,
  PERSONAL_OWNER_TTL_OPTIONS_MINUTES,
  type PersonalOwnerActiveGrant,
  type PersonalOwnerLockUiState,
  type PersonalOwnerPendingRequest,
  type PersonalOwnerTtlMinutes,
} from '../../shared/contracts';
import { StorageLocations } from '../config/storage-locations';

export const PERSONAL_OWNER_PROJECT_SCOPE_KEY = 'project:for-me';
export const PERSONAL_OWNER_PENDING_TTL_MS = 120_000;
export const PERSONAL_OWNER_DENY_COOLDOWN_MS = 30_000;

const PARTITION_SEGMENT_RE = /(?:^|[\\/])partitions[\\/]for-me-owner(?:-[a-z0-9_-]+)?(?:[\\/]|$)/i;
const PERSONAL_OWNER_DIR_SEGMENT_RE = /^for-me-owner(?:-[a-z0-9_-]+)?$/i;
const DEFAULT_FOR_ME_SUFFIX_RE = /(?:^|[\\/])antifan[\\/]for-me(?:[\\/]|$)/i;

const PATH_PARAM_KEYS = new Set([
  'path',
  'file',
  'filepath',
  'files',
  'filepaths',
  'paths',
  'expressionfile',
  'saveto',
  'outputpath',
  'zippath',
  'targetpath',
  'destpath',
  'destination',
  'inputpath',
  'sourcepath',
  'baselinepath',
  'workspacepath',
  'workspaceroot',
  'themeroot',
  'projectroot',
  'rootpath',
  'cwd',
  'dir',
  'directory',
  'folder',
  'reportpath',
  'screenshotpath',
  'artifactpath',
]);

const PARTITION_PARAM_KEYS = new Set(['partition', 'cookiejar', 'targetpartition', 'sessionpartition']);
const PROJECT_PARAM_KEYS = new Set(['projectid']);
const WORKSPACE_PARAM_KEYS = new Set(['workspaceid']);
const CAPSULE_PARAM_KEYS = new Set(['capsuleid']);
const TAB_PARAM_KEYS = new Set([
  'tabid',
  'targettabid',
  'anchortabid',
  'spectabid',
  'comparisontabid',
  'sourcetabid',
  'baselinetabid',
  'secondarytabid',
  'othertabid',
  'tabids',
]);

/** Capability aliases that normalize to the same action scope for grant matching. */
const ACTION_SCOPE_ALIASES: Record<string, string> = {
  'anti.browser.navigate': 'browser.navigate',
  'antifan_navigate': 'browser.navigate',
  'antifan.navigate': 'browser.navigate',
  'navigate': 'browser.navigate',
  'anti.browser.reload': 'browser.reload',
  'antifan_reload': 'browser.reload',
  'antifan.reload': 'browser.reload',
  'reload': 'browser.reload',
  'anti.browser.tabs.list': 'browser.list-tabs',
  'antifan_list_tabs': 'browser.list-tabs',
  'antifan.getTabs': 'browser.list-tabs',
  'getTabs': 'browser.list-tabs',
  'tabs.list': 'browser.list-tabs',
  'browser.get-tab': 'anti.browser.tabs.get',
  'tabs.get': 'anti.browser.tabs.get',
  'anti.browser.tabs.create': 'browser.open-tab',
  'antifan_open_tab': 'browser.open-tab',
  'antifan.openTab': 'browser.open-tab',
  'openTab': 'browser.open-tab',
  'tabs.create': 'browser.open-tab',
  'anti.browser.tabs.activate': 'browser.switch-tab',
  'antifan_switch_tab': 'browser.switch-tab',
  'antifan.switchTab': 'browser.switch-tab',
  'switchTab': 'browser.switch-tab',
  'tabs.activate': 'browser.switch-tab',
  'anti.browser.tabs.close': 'browser.close-tab',
  'antifan_close_tab': 'browser.close-tab',
  'antifan.closeTab': 'browser.close-tab',
  'closeTab': 'browser.close-tab',
  'tabs.close': 'browser.close-tab',
  'anti.browser.rebind_target': 'browser.rebind-target',
  'antifan_rebind_target': 'browser.rebind-target',
  'anti.browser.set_automation_target': 'browser.set-automation-target',
  'antifan_set_automation_target': 'browser.set-automation-target',
  'anti.browser.evaluate': 'browser.evaluate',
  'antifan_eval_js': 'browser.evaluate',
  'antifan.evalJS': 'browser.evaluate',
  'evalJS': 'browser.evaluate',
  'anti.browser.dump_dom': 'browser.dump_dom',
  'anti.inspect.dom': 'inspect.dom',
  'antifan_get_dom': 'inspect.dom',
  'antifan.getDOM': 'inspect.dom',
  'getDOM': 'inspect.dom',
  'anti.inspect.snapshot': 'inspect.snapshot',
  'antifan_agent_snapshot': 'inspect.snapshot',
  'anti.inspect.console': 'inspect.console',
  'antifan_console_messages': 'inspect.console',
  'anti.inspect.network': 'inspect.network',
  'antifan_network_failures': 'inspect.network',
  'anti.inspect.styles': 'inspect.styles',
  'anti.inspect.region': 'inspect.region',
  'anti.inspect.layout': 'inspect.layout',
  'anti.inspect.font': 'inspect.font',
  'anti.inspect.page_inventory': 'inspect.page_inventory',
  'anti.inspect.style_diff': 'inspect.style_diff',
  'anti.inspect.matched_styles': 'inspect.matched_styles',
  'anti.inspect.responsive_matrix': 'inspect.responsive_matrix',
  'anti.screenshot.viewport': 'browser.screenshot',
  'antifan_screenshot': 'browser.screenshot',
  'antifan.captureScreenshot': 'browser.screenshot',
  'captureScreenshot': 'browser.screenshot',
  'anti.screenshot.full_page': 'browser.screenshot.full_page',
  'anti.reference.capture': 'browser.reference.capture',
  'anti.browser.set_viewport': 'browser.set-viewport',
  'antifan_set_viewport': 'browser.set-viewport',
  'anti.browser.get_viewport': 'browser.get-viewport',
  'antifan_get_viewport': 'browser.get-viewport',
  'anti.agent.cursor_click': 'agent.cursor.click',
  'antifan_agent_click': 'agent.cursor.click',
  'antifan.agentClick': 'agent.cursor.click',
  'agentClick': 'agent.cursor.click',
  'anti.agent.cursor_type': 'agent.cursor.type',
  'antifan_agent_type': 'agent.cursor.type',
  'antifan.agentType': 'agent.cursor.type',
  'agentType': 'agent.cursor.type',
  'anti.agent.cursor_scroll': 'agent.cursor.scroll',
  'antifan_agent_scroll': 'agent.cursor.scroll',
  'antifan.agentScroll': 'agent.cursor.scroll',
  'agentScroll': 'agent.cursor.scroll',
  'anti.agent.cursor_hover': 'agent.cursor.hover',
  'antifan_agent_hover': 'agent.cursor.hover',
  'antifan.agentHover': 'agent.cursor.hover',
  'agentHover': 'agent.cursor.hover',
  'anti.agent.cursor_move': 'agent.cursor.move',
  'antifan.agentMove': 'agent.cursor.move',
  'agentMove': 'agent.cursor.move',
  'antifan.agentTrajectory': 'agent.trajectory',
  'agentTrajectory': 'agent.trajectory',
  'antifan_agent_trajectory': 'agent.trajectory',
  'anti.agent.cursor_highlight': 'agent.cursor.highlight',
  'antifan_agent_highlight': 'agent.cursor.highlight',
  'antifan.agentHighlight': 'agent.cursor.highlight',
  'agentHighlight': 'agent.cursor.highlight',
  'anti.agent.cursor_clear': 'agent.cursor.clear',
  'antifan_agent_clear': 'agent.cursor.clear',
  'antifan.agentClear': 'agent.cursor.clear',
  'agentClear': 'agent.cursor.clear',
  'anti.agent.set_control': 'agent.control.set',
  'anti.agent.sequence': 'agent.sequence',
  'antifan_agent_sequence': 'agent.sequence',
  'anti.agent.file_upload': 'agent.file_upload',
  'antifan_upload_file': 'agent.file_upload',
  'anti.agent.drop': 'agent.drop',
  'antifan_drop_files': 'agent.drop',
  'anti.agent.drag': 'agent.drag',
  'anti.browser.dialog': 'browser.dialog',
  'anti.browser.extract': 'browser.extract',
  'anti.diagnostics.memory': 'diagnostics.memory',
  'anti.perf.lighthouse': 'perf.lighthouse',
  'anti.perf.lighthouse_result': 'perf.lighthouse_result',
  'anti.trace.interaction': 'trace.interaction',
  'anti.sheet.extract': 'sheet.extract',
  'antifan_sheet_extract': 'sheet.extract',
  'anti.sheet.write_cell': 'sheet.write_cell',
  'antifan_sheet_write_cell': 'sheet.write_cell',
  'anti.sheet.write_range': 'sheet.write_range',
  'anti.sheet.find_rows': 'sheet.find_rows',
  'anti.project.list': 'project.list',
};

const PASSIVE_NON_PROMPTING_CAPABILITIES = new Set([
  'diagnostics.memory',
  'browser.list-tabs',
  'anti.browser.tabs.get',
  'project.list',
]);

export function normalizePersonalCapabilityKey(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return ACTION_SCOPE_ALIASES[trimmed] ?? trimmed;
}

export function isPersonalOwnerPartitionName(partition: unknown): boolean {
  if (typeof partition !== 'string') return false;
  const trimmed = partition.trim();
  if (!trimmed) return false;
  return PERSONAL_OWNER_PARTITION_RE.test(trimmed);
}

function normalizePersonalOwnerPartitionName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^persist:/i, '');
  return `persist:${cleaned}`;
}

export interface EffectiveTabPartitionInput {
  isPersonalOwnerHost: boolean;
  requestedPartition?: string;
  cookieJar?: string;
  capsulePartition?: string;
  defaultPartition: string;
}

/**
 * Enforces hard partition isolation between "For Me" (`persist:for-me-owner*`) and every other
 * project/session/cookieJar: "For Me" tabs always use an isolated `persist:for-me-owner*`
 * partition, while no other project may borrow it directly or via cookieJar/capsule partition.
 */
export function resolveEffectiveTabPartition(input: EffectiveTabPartitionInput): {
  partition: string;
  forcedPersonalOwner: boolean;
} {
  if (input.isPersonalOwnerHost) {
    if (isPersonalOwnerPartitionName(input.requestedPartition)) {
      return { partition: normalizePersonalOwnerPartitionName(input.requestedPartition!), forcedPersonalOwner: true };
    }
    if (isPersonalOwnerPartitionName(input.defaultPartition)) {
      return { partition: normalizePersonalOwnerPartitionName(input.defaultPartition), forcedPersonalOwner: true };
    }
    return { partition: PERSONAL_OWNER_PARTITION, forcedPersonalOwner: true };
  }
  const cookieJarClean = typeof input.cookieJar === 'string' ? input.cookieJar.trim().toLowerCase() : '';
  if (
    isPersonalOwnerPartitionName(input.requestedPartition) ||
    isPersonalOwnerPartitionName(input.capsulePartition) ||
    isPersonalOwnerPartitionName(input.defaultPartition) ||
    /^for-me(?:-owner(?:-[a-z0-9_-]+)?)?$/i.test(cookieJarClean)
  ) {
    throw createForMeLockedError(
      'Partition "persist:for-me-owner" is reserved exclusively for personal project "For Me".',
    );
  }
  return { partition: input.defaultPartition, forcedPersonalOwner: false };
}

function normalizePathSlashes(input: string): string {
  const withoutExtended = input.replace(/^\\\\\?\\/, '');
  const fwd = withoutExtended.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || /^[a-zA-Z]:\//.test(fwd) ? fwd.toLowerCase() : fwd;
}

function realPathNearestAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const missing: string[] = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      missing.unshift(path.basename(cursor));
      if (parent === cursor) break;
      cursor = parent;
      try {
        const realParent = fs.realpathSync.native(cursor);
        return path.join(realParent, ...missing);
      } catch {
        continue;
      }
    }
    return resolved;
  }
}

function isWithinDirectory(candidateNorm: string, rootNorm: string): boolean {
  if (!candidateNorm || !rootNorm) return false;
  return candidateNorm === rootNorm || candidateNorm.startsWith(`${rootNorm}/`);
}

function unwrapFileUrlIfNeeded(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:/i.test(trimmed)) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return trimmed.replace(/^file:\/+/i, '');
  }
}

export interface PersonalOwnerPathCheckOptions {
  forMeDir?: string;
  partitionsDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Checks lexically and via nearest-ancestor realpath resolution whether `candidatePath` targets
 * the owner-only "For Me" workspace directory or its `Partitions/for-me-owner` session profile.
 */
export function isPersonalOwnerPath(candidatePath: unknown, options: PersonalOwnerPathCheckOptions = {}): boolean {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  const raw = unwrapFileUrlIfNeeded(candidatePath);
  if (!raw || raw.startsWith('http://') || raw.startsWith('https://') || raw === 'about:blank') return false;

  const forMeDir = options.forMeDir ?? StorageLocations.getPersonalOwnerWorkspaceDir(options.env);
  const forMeVariants = [normalizePathSlashes(path.resolve(forMeDir)), normalizePathSlashes(realPathNearestAncestor(forMeDir))];

  const candidateResolved = path.resolve(raw);
  const candidateVariants = [
    normalizePathSlashes(raw),
    normalizePathSlashes(candidateResolved),
    normalizePathSlashes(realPathNearestAncestor(candidateResolved)),
  ];

  for (const cand of candidateVariants) {
    if (!cand) continue;
    for (const root of forMeVariants) {
      if (isWithinDirectory(cand, root)) return true;
    }
    if (PARTITION_SEGMENT_RE.test(cand) || DEFAULT_FOR_ME_SUFFIX_RE.test(cand)) {
      return true;
    }
  }

  if (options.partitionsDir) {
    const partitionsRootResolved = path.resolve(options.partitionsDir);
    const partitionsRoots = [
      normalizePathSlashes(partitionsRootResolved),
      normalizePathSlashes(realPathNearestAncestor(partitionsRootResolved)),
    ];
    for (const rootNorm of partitionsRoots) {
      for (const cand of candidateVariants) {
        if (!cand || !isWithinDirectory(cand, rootNorm)) continue;
        const rel = cand === rootNorm ? '' : cand.slice(rootNorm.length + 1);
        const firstSeg = rel.split('/')[0] || '';
        if (PERSONAL_OWNER_DIR_SEGMENT_RE.test(firstSeg)) return true;
      }
    }
  }

  return false;
}

export function assertPathNotPersonalOwner(candidatePath: unknown, options: PersonalOwnerPathCheckOptions = {}): void {
  if (isPersonalOwnerPath(candidatePath, options)) {
    throw createForMeLockedError('Access to protected personal project "For Me" files or session partition is forbidden.');
  }
}

export function createForMeLockedError(
  message = 'Project "For Me" is locked for owner use only.',
  extraDetails?: Record<string, unknown>,
): CapabilityError {
  return new CapabilityError('POLICY_DENIED', message, {
    code: PERSONAL_OWNER_LOCK_CODE,
    reasonCode: PERSONAL_OWNER_LOCK_CODE,
    locked: true,
    ...(extraDetails ?? {}),
  });
}

export interface TabOwnershipResolution {
  canonicalTabId: string;
  projectId?: string;
  workspaceId?: string;
  capsuleId?: string;
  partition?: string;
  personalOwnerOnly?: boolean;
}

export interface TabDisplayHint {
  tabTitle?: string;
  tabUrl?: string;
}

export interface EnforceAgentAccessInput {
  capabilityName: string;
  params?: Record<string, unknown>;
  context?: (Partial<CapabilityRequestContext & AuthenticatedCapabilityContext> & {
    agentLabel?: string;
    ownerPid?: number;
    attachmentId?: string;
    backendId?: string;
  }) | undefined;
  resolveTabOwnership?: (tabId: string) => TabOwnershipResolution | undefined;
  getTabDisplayHint?: (tabId: string) => TabDisplayHint | undefined;
  isPersonalOwnerProject?: (projectId?: string | null) => boolean;
  callerWorkspaceRoot?: string;
  forMeDir?: string;
  partitionsDir?: string;
  skipApprovalPrompt?: boolean;
  lockService?: PersonalOwnerLockService;
}

interface ExtractedCandidates {
  paths: string[];
  fileUrls: string[];
  partitions: string[];
  projectIds: string[];
  workspaceIds: string[];
  capsuleIds: string[];
  tabIds: string[];
}

const MAX_SCAN_DEPTH = 5;
const MAX_ARRAY_ITEMS = 64;

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
  } else if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, MAX_ARRAY_ITEMS); i++) {
      if (typeof value[i] === 'string') {
        const trimmed = (value[i] as string).trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
}

function scanValueForCandidates(
  value: unknown,
  out: ExtractedCandidates,
  seen: Set<unknown>,
  depth = 0,
): void {
  if (!value || typeof value !== 'object' || depth > MAX_SCAN_DEPTH || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, MAX_ARRAY_ITEMS); i++) {
      scanValueForCandidates(value[i], out, seen, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const [rawKey, fieldValue] of Object.entries(obj)) {
    const key = rawKey.toLowerCase();
    if (PATH_PARAM_KEYS.has(key)) {
      collectStrings(fieldValue, out.paths);
    } else if (key === 'url') {
      if (typeof fieldValue === 'string') {
        const trimmed = fieldValue.trim();
        if (/^file:/i.test(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
          out.fileUrls.push(trimmed);
        }
      }
    } else if (PARTITION_PARAM_KEYS.has(key)) {
      collectStrings(fieldValue, out.partitions);
    } else if (PROJECT_PARAM_KEYS.has(key)) {
      collectStrings(fieldValue, out.projectIds);
    } else if (WORKSPACE_PARAM_KEYS.has(key)) {
      collectStrings(fieldValue, out.workspaceIds);
    } else if (CAPSULE_PARAM_KEYS.has(key)) {
      collectStrings(fieldValue, out.capsuleIds);
    } else if (TAB_PARAM_KEYS.has(key)) {
      collectStrings(fieldValue, out.tabIds);
    }
    if (fieldValue && typeof fieldValue === 'object') {
      scanValueForCandidates(fieldValue, out, seen, depth + 1);
    }
  }
}

function describeCapabilityForOwner(capabilityKey: string): string {
  const descriptions: Record<string, string> = {
    'browser.open-tab': 'Mở tab mới trong For Me',
    'browser.close-tab': 'Đóng tab trong For Me',
    'browser.switch-tab': 'Chuyển sang tab For Me',
    'browser.rebind-target': 'Gắn quyền điều khiển vào tab For Me',
    'browser.set-automation-target': 'Đặt làm automation target',
    'browser.navigate': 'Điều hướng URL trên tab For Me',
    'browser.reload': 'Tải lại tab For Me',
    'browser.evaluate': 'Chạy JavaScript đọc/tương tác trang',
    'browser.dump_dom': 'Đọc DOM của tab For Me',
    'inspect.dom': 'Đọc DOM của tab For Me',
    'inspect.snapshot': 'Chụp DOM snapshot của tab For Me',
    'inspect.console': 'Đọc console log của tab For Me',
    'inspect.network': 'Đọc network log của tab For Me',
    'inspect.styles': 'Đọc CSS styles của tab For Me',
    'inspect.region': 'Kiểm tra vùng giao diện tab For Me',
    'inspect.layout': 'Kiểm tra layout tab For Me',
    'inspect.font': 'Kiểm tra font tab For Me',
    'inspect.page_inventory': 'Đọc inventory trang For Me',
    'inspect.style_diff': 'So sánh CSS tab For Me',
    'inspect.matched_styles': 'Đọc matched CSS rules tab For Me',
    'inspect.responsive_matrix': 'Quét responsive tab For Me',
    'browser.screenshot': 'Chụp màn hình tab For Me',
    'browser.screenshot.full_page': 'Chụp toàn trang tab For Me',
    'browser.reference.capture': 'Chụp ảnh tham chiếu tab For Me',
    'browser.set-viewport': 'Đổi kích thước viewport tab For Me',
    'browser.get-viewport': 'Đọc kích thước viewport tab For Me',
    'agent.cursor.click': 'Click vào trang trong For Me',
    'agent.cursor.type': 'Nhập văn bản vào trang trong For Me',
    'agent.cursor.scroll': 'Cuộn trang trong For Me',
    'agent.cursor.hover': 'Hover lên phần tử trong For Me',
    'agent.cursor.move': 'Di chuyển con trỏ trong For Me',
    'agent.trajectory': 'Chạy chuỗi di chuyển con trỏ trên tab For Me',
    'agent.cursor.highlight': 'Đánh dấu phần tử trong For Me',
    'agent.cursor.clear': 'Xoá lớp đánh dấu trên tab For Me',
    'agent.control.set': 'Thay đổi chế độ điều khiển tab For Me',
    'agent.sequence': 'Chạy chuỗi tương tác trên tab For Me',
    'agent.file_upload': 'Tải file lên trang trong For Me',
    'agent.drop': 'Kéo thả vào trang trong For Me',
    'agent.drag': 'Kéo phần tử trong For Me',
    'browser.dialog': 'Xử lý hộp thoại JS trong For Me',
    'browser.extract': 'Trích xuất nội dung trang For Me',
    'perf.lighthouse': 'Chạy Lighthouse trên tab For Me',
    'perf.lighthouse_result': 'Đọc kết quả Lighthouse tab For Me',
    'trace.interaction': 'Ghi trace tương tác trên tab For Me',
    'sheet.extract': 'Đọc dữ liệu Google Sheets trên tab For Me',
    'sheet.write_cell': 'Sửa ô Google Sheets trên tab For Me',
    'sheet.write_range': 'Sửa vùng Google Sheets trên tab For Me',
    'sheet.find_rows': 'Tìm dòng Google Sheets trên tab For Me',
  };
  return descriptions[capabilityKey] ?? `Thực thi "${capabilityKey}" trên For Me`;
}

export function isValidPersonalOwnerTtlMinutes(value: unknown): value is PersonalOwnerTtlMinutes {
  return typeof value === 'number' && (PERSONAL_OWNER_TTL_OPTIONS_MINUTES as readonly number[]).includes(value);
}

interface StoredPendingRequest {
  request: PersonalOwnerPendingRequest;
  key: string;
  expireTimer?: NodeJS.Timeout;
}

interface StoredGrant {
  grant: PersonalOwnerActiveGrant;
  key: string;
  expireTimer?: NodeJS.Timeout;
}

export class PersonalOwnerLockService {
  private readonly now: () => number;
  private readonly pendingById = new Map<string, StoredPendingRequest>();
  private readonly pendingIdByKey = new Map<string, string>();
  private readonly grantsById = new Map<string, StoredGrant>();
  private readonly grantsByKey = new Map<string, Set<string>>();
  private readonly deniedUntilByKey = new Map<string, number>();
  private readonly listeners = new Set<(state: PersonalOwnerLockUiState) => void>();

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
  }

  private grantKey(attachmentId: string, capability: string, tabId: string): string {
    return `${attachmentId}::${normalizePersonalCapabilityKey(capability)}::${tabId}`;
  }

  private pruneExpired(currentNow = this.now()): boolean {
    let changed = false;
    for (const [id, entry] of this.pendingById.entries()) {
      if (currentNow >= entry.request.expiresAt) {
        if (entry.expireTimer) clearTimeout(entry.expireTimer);
        this.pendingById.delete(id);
        if (this.pendingIdByKey.get(entry.key) === id) {
          this.pendingIdByKey.delete(entry.key);
        }
        changed = true;
      }
    }
    for (const [id, entry] of this.grantsById.entries()) {
      if (currentNow >= entry.grant.expiresAt) {
        this.deleteGrantInternal(id);
        changed = true;
      }
    }
    for (const [key, until] of this.deniedUntilByKey.entries()) {
      if (currentNow >= until) {
        this.deniedUntilByKey.delete(key);
      }
    }
    return changed;
  }

  private deleteGrantInternal(id: string): boolean {
    const entry = this.grantsById.get(id);
    if (!entry) return false;
    if (entry.expireTimer) clearTimeout(entry.expireTimer);
    this.grantsById.delete(id);
    const keySet = this.grantsByKey.get(entry.key);
    if (keySet) {
      keySet.delete(id);
      if (keySet.size === 0) this.grantsByKey.delete(entry.key);
    }
    return true;
  }

  private emit(): void {
    const state = this.getUiState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // UI listeners are best-effort; lock state in RAM stays authoritative.
      }
    }
  }

  subscribe(listener: (state: PersonalOwnerLockUiState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getUiState(currentNow = this.now()): PersonalOwnerLockUiState {
    this.pruneExpired(currentNow);
    return {
      pendingRequests: Array.from(this.pendingById.values()).map((item) => ({ ...item.request })),
      activeGrants: Array.from(this.grantsById.values()).map((item) => ({ ...item.grant })),
      now: currentNow,
    };
  }

  hasValidGrant(input: { attachmentId?: string; capability: string; tabId: string }, currentNow = this.now()): boolean {
    const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
    const tabId = typeof input.tabId === 'string' ? input.tabId.trim() : '';
    if (!attachmentId || !tabId) return false;
    this.pruneExpired(currentNow);
    const key = this.grantKey(attachmentId, input.capability, tabId);
    const ids = this.grantsByKey.get(key);
    if (!ids || ids.size === 0) return false;
    for (const id of ids) {
      const entry = this.grantsById.get(id);
      if (entry && currentNow < entry.grant.expiresAt) {
        return true;
      }
    }
    return false;
  }

  /**
   * Queues an in-RAM owner approval request when an agent is denied with FOR_ME_LOCKED,
   * deduplicating rapid retries while pending and respecting deny cooldowns.
   */
  requestApproval(input: {
    attachmentId?: string;
    agentLabel?: string;
    agentPid?: number;
    capability: string;
    tabId: string;
    tabTitle?: string;
    tabUrl?: string;
  }): { request?: PersonalOwnerPendingRequest; deniedRecently: boolean } {
    const currentNow = this.now();
    this.pruneExpired(currentNow);

    const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
    if (!attachmentId) {
      return { deniedRecently: false };
    }
    const normalizedCapability = normalizePersonalCapabilityKey(input.capability);
    const tabId = input.tabId.trim() || PERSONAL_OWNER_PROJECT_SCOPE_KEY;
    const key = this.grantKey(attachmentId, normalizedCapability, tabId);

    const deniedUntil = this.deniedUntilByKey.get(key);
    if (deniedUntil !== undefined && currentNow < deniedUntil) {
      return { deniedRecently: true };
    }

    const existingId = this.pendingIdByKey.get(key);
    if (existingId) {
      const existing = this.pendingById.get(existingId);
      if (existing) {
        existing.request.retryCount += 1;
        existing.request.lastSeenAt = currentNow;
        existing.request.expiresAt = currentNow + PERSONAL_OWNER_PENDING_TTL_MS;
        if (input.tabTitle) existing.request.tabTitle = input.tabTitle;
        if (input.tabUrl) existing.request.tabUrl = input.tabUrl;
        if (existing.expireTimer) clearTimeout(existing.expireTimer);
        existing.expireTimer = setTimeout(() => {
          if (this.pendingById.delete(existingId)) {
            if (this.pendingIdByKey.get(key) === existingId) this.pendingIdByKey.delete(key);
            this.emit();
          }
        }, PERSONAL_OWNER_PENDING_TTL_MS);
        existing.expireTimer.unref?.();
        return { request: { ...existing.request }, deniedRecently: false };
      }
    }

    const id = `for-me-req-${crypto.randomUUID()}`;
    const label = typeof input.agentLabel === 'string' && input.agentLabel.trim()
      ? input.agentLabel.trim()
      : `Agent ${attachmentId.slice(0, 14)}`;
    const request: PersonalOwnerPendingRequest = {
      id,
      attachmentId,
      agentLabel: label,
      ...(typeof input.agentPid === 'number' && Number.isInteger(input.agentPid) && input.agentPid > 0
        ? { agentPid: input.agentPid }
        : {}),
      capability: normalizedCapability,
      actionSummary: describeCapabilityForOwner(normalizedCapability),
      tabId,
      ...(input.tabTitle ? { tabTitle: input.tabTitle } : {}),
      ...(input.tabUrl ? { tabUrl: input.tabUrl } : {}),
      createdAt: currentNow,
      lastSeenAt: currentNow,
      expiresAt: currentNow + PERSONAL_OWNER_PENDING_TTL_MS,
      retryCount: 1,
    };

    const expireTimer = setTimeout(() => {
      if (this.pendingById.delete(id)) {
        if (this.pendingIdByKey.get(key) === id) this.pendingIdByKey.delete(key);
        this.emit();
      }
    }, PERSONAL_OWNER_PENDING_TTL_MS);
    expireTimer.unref?.();

    this.pendingById.set(id, { request, key, expireTimer });
    this.pendingIdByKey.set(key, id);
    this.emit();
    return { request: { ...request }, deniedRecently: false };
  }

  approveRequest(
    requestId: string,
    durationMinutes: number = PERSONAL_OWNER_DEFAULT_TTL_MINUTES,
  ): { ok: true; grant: PersonalOwnerActiveGrant } | { ok: false; reason: 'UNKNOWN_REQUEST' | 'INVALID_TTL' } {
    if (!isValidPersonalOwnerTtlMinutes(durationMinutes)) {
      return { ok: false, reason: 'INVALID_TTL' };
    }
    const currentNow = this.now();
    this.pruneExpired(currentNow);
    const entry = this.pendingById.get(requestId);
    if (!entry) {
      this.emit();
      return { ok: false, reason: 'UNKNOWN_REQUEST' };
    }

    if (entry.expireTimer) clearTimeout(entry.expireTimer);
    this.pendingById.delete(requestId);
    if (this.pendingIdByKey.get(entry.key) === requestId) {
      this.pendingIdByKey.delete(entry.key);
    }
    this.deniedUntilByKey.delete(entry.key);

    const ttlMs = durationMinutes * 60_000;
    const grantId = `for-me-grant-${crypto.randomUUID()}`;
    const grant: PersonalOwnerActiveGrant = {
      id: grantId,
      attachmentId: entry.request.attachmentId,
      agentLabel: entry.request.agentLabel,
      ...(entry.request.agentPid !== undefined ? { agentPid: entry.request.agentPid } : {}),
      capability: entry.request.capability,
      actionSummary: entry.request.actionSummary,
      tabId: entry.request.tabId,
      ...(entry.request.tabTitle ? { tabTitle: entry.request.tabTitle } : {}),
      ...(entry.request.tabUrl ? { tabUrl: entry.request.tabUrl } : {}),
      durationMinutes,
      grantedAt: currentNow,
      expiresAt: currentNow + ttlMs,
    };

    const expireTimer = setTimeout(() => {
      if (this.deleteGrantInternal(grantId)) {
        this.emit();
      }
    }, ttlMs);
    expireTimer.unref?.();

    this.grantsById.set(grantId, { grant, key: entry.key, expireTimer });
    let set = this.grantsByKey.get(entry.key);
    if (!set) {
      set = new Set<string>();
      this.grantsByKey.set(entry.key, set);
    }
    set.add(grantId);
    this.emit();
    return { ok: true, grant: { ...grant } };
  }

  denyRequest(requestId: string): { ok: boolean } {
    const currentNow = this.now();
    this.pruneExpired(currentNow);
    const entry = this.pendingById.get(requestId);
    if (!entry) {
      this.emit();
      return { ok: false };
    }
    if (entry.expireTimer) clearTimeout(entry.expireTimer);
    this.pendingById.delete(requestId);
    if (this.pendingIdByKey.get(entry.key) === requestId) {
      this.pendingIdByKey.delete(entry.key);
    }
    this.deniedUntilByKey.set(entry.key, currentNow + PERSONAL_OWNER_DENY_COOLDOWN_MS);
    this.emit();
    return { ok: true };
  }

  revokeGrant(grantId: string): { ok: boolean } {
    const revoked = this.deleteGrantInternal(grantId);
    if (revoked) this.emit();
    return { ok: revoked };
  }

  revokeAllGrants(): { ok: true; revokedCount: number } {
    const count = this.grantsById.size;
    for (const id of Array.from(this.grantsById.keys())) {
      this.deleteGrantInternal(id);
    }
    if (count > 0) this.emit();
    return { ok: true, revokedCount: count };
  }

  dispose(): void {
    for (const entry of this.pendingById.values()) {
      if (entry.expireTimer) clearTimeout(entry.expireTimer);
    }
    for (const entry of this.grantsById.values()) {
      if (entry.expireTimer) clearTimeout(entry.expireTimer);
    }
    this.pendingById.clear();
    this.pendingIdByKey.clear();
    this.grantsById.clear();
    this.grantsByKey.clear();
    this.deniedUntilByKey.clear();
    this.listeners.clear();
  }
}

/**
 * Central fail-closed gate for every agent capability/RPC dispatch. Refuses all access to "For Me"
 * tabs, projects, workspaces, session partitions, or profile directories unless a matching in-RAM
 * temporary owner grant exists for `(attachmentId, capability, tabId)`. Never leaks tab URL/title.
 */
export function enforceAgentCapabilityAccess(input: EnforceAgentAccessInput): void {
  const normalizedCap = normalizePersonalCapabilityKey(input.capabilityName);

  // Memory telemetry keeps CPU/RAM numbers of For Me tabs while masking URL/title downstream.
  if (normalizedCap === 'diagnostics.memory') {
    return;
  }

  const candidates: ExtractedCandidates = {
    paths: [],
    fileUrls: [],
    partitions: [],
    projectIds: [],
    workspaceIds: [],
    capsuleIds: [],
    tabIds: [],
  };
  const seen = new Set<unknown>();
  if (input.params) scanValueForCandidates(input.params, candidates, seen);

  const ctx = input.context;
  if (ctx?.projectId) candidates.projectIds.push(ctx.projectId);
  if (ctx?.workspaceId) candidates.workspaceIds.push(ctx.workspaceId);
  if (ctx?.browserTarget?.projectId) candidates.projectIds.push(ctx.browserTarget.projectId);
  if (ctx?.browserTarget?.workspaceId) candidates.workspaceIds.push(ctx.browserTarget.workspaceId);
  if (ctx?.browserTarget?.tabId) candidates.tabIds.push(ctx.browserTarget.tabId);

  const pathOpts: PersonalOwnerPathCheckOptions = {
    forMeDir: input.forMeDir,
    partitionsDir: input.partitionsDir,
  };

  // Profile directory and partition access is never grantable to agents.
  for (const partition of candidates.partitions) {
    if (isPersonalOwnerPartitionName(partition)) {
      throw createForMeLockedError(
        'Partition "persist:for-me-owner" is reserved exclusively for personal project "For Me".',
        { requiresOwnerUiApproval: false },
      );
    }
  }
  for (const rawPath of [...candidates.paths, ...candidates.fileUrls]) {
    if (isPersonalOwnerPath(rawPath, pathOpts)) {
      throw createForMeLockedError(
        'Access to protected personal project "For Me" files or session partition is forbidden.',
        { requiresOwnerUiApproval: false },
      );
    }
    if (input.callerWorkspaceRoot && !/^file:/i.test(rawPath) && !path.isAbsolute(rawPath)) {
      const resolvedFromCaller = path.resolve(input.callerWorkspaceRoot, rawPath);
      if (isPersonalOwnerPath(resolvedFromCaller, pathOpts)) {
        throw createForMeLockedError(
          'Access to protected personal project "For Me" files or session partition is forbidden.',
          { requiresOwnerUiApproval: false },
        );
      }
    }
  }

  const isForMeProject = (projectId?: string | null): boolean => {
    if (!projectId) return false;
    if (isPersonalOwnerProjectId(projectId)) return true;
    return input.isPersonalOwnerProject?.(projectId) === true;
  };

  let targetsPersonalProject =
    candidates.projectIds.some((id) => isForMeProject(id)) ||
    candidates.workspaceIds.some((id) => isPersonalOwnerWorkspaceId(id)) ||
    candidates.capsuleIds.some((id) => isPersonalOwnerCapsuleId(id));

  const touchedPersonalTabs = new Map<string, TabOwnershipResolution>();
  if (input.resolveTabOwnership) {
    for (const rawTabId of candidates.tabIds) {
      const resolved = input.resolveTabOwnership(rawTabId);
      if (!resolved) continue;
      if (
        resolved.personalOwnerOnly === true ||
        isForMeProject(resolved.projectId) ||
        isPersonalOwnerWorkspaceId(resolved.workspaceId) ||
        isPersonalOwnerCapsuleId(resolved.capsuleId) ||
        isPersonalOwnerPartitionName(resolved.partition)
      ) {
        targetsPersonalProject = true;
        touchedPersonalTabs.set(resolved.canonicalTabId || rawTabId, resolved);
      }
    }
  }

  if (!targetsPersonalProject) {
    return;
  }

  // Listing / get / project.list fail closed cleanly without ever triggering an approval popup.
  if (PASSIVE_NON_PROMPTING_CAPABILITIES.has(normalizedCap)) {
    if (normalizedCap === 'anti.browser.tabs.get') {
      throw createForMeLockedError(undefined, { requiresOwnerUiApproval: false });
    }
    if (
      normalizedCap === 'browser.list-tabs' &&
      (candidates.projectIds.some((id) => isForMeProject(id)) ||
        candidates.workspaceIds.some((id) => isPersonalOwnerWorkspaceId(id)) ||
        candidates.capsuleIds.some((id) => isPersonalOwnerCapsuleId(id)) ||
        touchedPersonalTabs.size > 0)
    ) {
      throw createForMeLockedError(undefined, { requiresOwnerUiApproval: false });
    }
    if (
      normalizedCap === 'project.list' &&
      (candidates.projectIds.some((id) => isForMeProject(id)) || candidates.workspaceIds.some((id) => isPersonalOwnerWorkspaceId(id)))
    ) {
      throw createForMeLockedError(undefined, { requiresOwnerUiApproval: false });
    }
    return;
  }

  const scopeKeys = touchedPersonalTabs.size > 0
    ? Array.from(touchedPersonalTabs.keys())
    : [PERSONAL_OWNER_PROJECT_SCOPE_KEY];

  const attachmentId = typeof ctx?.attachmentId === 'string' ? ctx.attachmentId.trim() : '';
  if (!attachmentId) {
    throw createForMeLockedError(
      'Project "For Me" is locked for owner use only. An authenticated attachment is required before requesting temporary access.',
      { requiresOwnerUiApproval: false },
    );
  }
  const lockService = input.lockService;

  const missingTabKey = scopeKeys.find(
    (tabKey) => !lockService || !lockService.hasValidGrant({ attachmentId, capability: normalizedCap, tabId: tabKey }),
  );
  if (!missingTabKey) {
    return;
  }

  let pendingApprovalId: string | undefined;
  let deniedRecently = false;
  if (lockService && input.skipApprovalPrompt !== true) {
    const hint = missingTabKey !== PERSONAL_OWNER_PROJECT_SCOPE_KEY
      ? input.getTabDisplayHint?.(missingTabKey)
      : { tabTitle: PERSONAL_OWNER_PROJECT_NAME };
    const agentLabel = ctx?.agentLabel
      ?? (ctx?.backendId ? `${ctx.backendId} (${attachmentId.slice(0, 12)})` : undefined);
    const queued = lockService.requestApproval({
      attachmentId,
      agentLabel,
      agentPid: ctx?.ownerPid,
      capability: normalizedCap,
      tabId: missingTabKey,
      tabTitle: hint?.tabTitle,
      tabUrl: hint?.tabUrl,
    });
    pendingApprovalId = queued.request?.id;
    deniedRecently = queued.deniedRecently;
  }

  throw createForMeLockedError(
    'Project "For Me" is locked for owner use only. Approve this request in the AntiFan UI to grant temporary access.',
    {
      requiresOwnerUiApproval: true,
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
      ...(deniedRecently ? { deniedRecently: true } : {}),
    },
  );
}

export interface HostTabLookupPort<TClosed = unknown, TSession = unknown> {
  resolveTargetTabId?: (tabId?: string | null) => string | undefined;
  getTabList?: () => Array<{ id: string; title?: string; url?: string; projectId?: string; capsuleId?: string }>;
  isPersonalOwnerHost?: () => boolean;
  isPersonalOwnerTab?: (tabId: string) => boolean;
  getTabSession?: (tabId: string) => TSession;
  getClosedTabInfo?: (tabId: string) => TClosed | undefined;
}

export function resolveCanonicalHostTabId(host: HostTabLookupPort<unknown, unknown> | undefined, tabId: string): string {
  if (!host || typeof host.resolveTargetTabId !== 'function') return tabId;
  return host.resolveTargetTabId(tabId) ?? tabId;
}

export function resolveTabOwnershipFromHost<TSession = unknown>(
  tabId: string,
  host: HostTabLookupPort<unknown, TSession> | undefined,
  deps: {
    measuredTabAffiliation?: (canonicalTabId: string) => { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined;
    isPersonalOwnerSession?: (session: TSession) => boolean;
    isPersonalOwnerProjectIdOrRecord?: (projectId?: string | null) => boolean;
  } = {},
): TabOwnershipResolution | undefined {
  if (!host) return undefined;
  const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
  const row = host.getTabList?.().find((t) => t?.id === canonicalTabId);
  const isPersonal = Boolean(
    host.isPersonalOwnerHost?.() ||
      host.isPersonalOwnerTab?.(canonicalTabId) ||
      host.isPersonalOwnerTab?.(tabId),
  );
  let sessPersonal = false;
  if (deps.isPersonalOwnerSession && typeof host.getTabSession === 'function') {
    try {
      sessPersonal = deps.isPersonalOwnerSession(host.getTabSession(canonicalTabId));
    } catch {}
  }
  const aff = deps.measuredTabAffiliation?.(canonicalTabId);
  const projectPersonal = deps.isPersonalOwnerProjectIdOrRecord
    ? deps.isPersonalOwnerProjectIdOrRecord(aff?.projectId) || deps.isPersonalOwnerProjectIdOrRecord(row?.projectId)
    : isPersonalOwnerProjectId(aff?.projectId) || isPersonalOwnerProjectId(row?.projectId);
  const personal = isPersonal || sessPersonal || projectPersonal || isPersonalOwnerCapsuleId(row?.capsuleId ?? aff?.capsuleId);
  return {
    canonicalTabId,
    projectId: aff?.projectId ?? row?.projectId ?? (personal ? PERSONAL_OWNER_PROJECT_ID : undefined),
    workspaceId: aff?.workspaceId ?? (personal ? PERSONAL_OWNER_WORKSPACE_ID : undefined),
    capsuleId: aff?.capsuleId ?? row?.capsuleId ?? (personal ? PERSONAL_OWNER_CAPSULE_ID : undefined),
    partition: (personal || sessPersonal) ? PERSONAL_OWNER_PARTITION : undefined,
    personalOwnerOnly: personal,
  };
}

export function resolveTabDisplayHintFromHost(
  tabId: string,
  host: HostTabLookupPort<unknown, unknown> | undefined,
): TabDisplayHint | undefined {
  if (!host) return undefined;
  const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
  const row = host.getTabList?.().find((t) => t?.id === canonicalTabId);
  return row ? { tabTitle: row.title, tabUrl: row.url } : undefined;
}

export function describeClosedTabAcrossHosts<T>(
  tabId: string,
  hosts: Iterable<HostTabLookupPort<T, unknown>>,
): T | undefined {
  for (const host of hosts) {
    if (host.isPersonalOwnerHost?.()) continue;
    const canonicalTabId = resolveCanonicalHostTabId(host, tabId);
    if (host.isPersonalOwnerTab?.(tabId) || host.isPersonalOwnerTab?.(canonicalTabId)) continue;
    const info = host.getClosedTabInfo?.(canonicalTabId) ?? host.getClosedTabInfo?.(tabId);
    if (info) return info;
  }
  return undefined;
}

export function formatPersonalOwnerApprovalAction(req: { actionSummary?: string; capability?: string }): string {
  const cap = typeof req.capability === 'string' ? req.capability.trim() : '';
  const summary = typeof req.actionSummary === 'string' ? req.actionSummary.trim() : '';
  if (summary && cap && summary !== cap) {
    return `${summary} (${cap})`;
  }
  return summary || cap;
}
