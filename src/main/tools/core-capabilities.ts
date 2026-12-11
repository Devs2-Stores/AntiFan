// Core capabilities: register the local Super Core evidence store (packages/super-core)
// in the control-plane catalogue. These are LOCAL capabilities — the MCP proxy
// handles them in-process and never forwards them to the bridge; registration
// here keeps the advertised surface honest (check-mcp-budget-dominance requires
// every advertised tool to resolve to a registration) and lets in-app callers
// reach the same store through the control plane.
//
// The store is lazy-loaded: packages/super-core is a sibling TS package whose
// dist/ may not exist in every install. execute() fails closed with
// CORE_UNAVAILABLE rather than fabricating an empty store.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { CapabilityCatalogue } from './capability-catalogue';
import { CapabilityError } from '../../shared/control-plane-contracts';

export interface CoreStorePort {
  query(opts: Record<string, unknown>): unknown;
  contextPack(opts: Record<string, unknown>): unknown;
  recommend(opts: Record<string, unknown>): unknown;
  receipt(opts: Record<string, unknown>): unknown;
  ingestOutcome(opts: Record<string, unknown>): unknown;
  adjudicate(opts: Record<string, unknown>): unknown;
  stats(): unknown;
  health(opts?: Record<string, unknown>): unknown;
  reuseMetric(opts: Record<string, unknown>): unknown;
  domain(name: string): unknown;
  invalidate(opts: Record<string, unknown>): unknown;
  revoke(opts: Record<string, unknown>): unknown;
  snapshot(note?: string): unknown;
  rollback(releaseId: string): unknown;
  resolveConflict(opts: Record<string, unknown>): unknown;
  // v4
  recordExperienceNode(opts: Record<string, unknown>): unknown;
  recordExperienceEdge(opts: Record<string, unknown>): unknown;
  experienceChain(fromNodeId: string, depth?: number): unknown;
  recordAntiPattern(opts: Record<string, unknown>): unknown;
  antiPatterns(opts?: Record<string, unknown>): unknown;
  recordWorkaround(opts: Record<string, unknown>): unknown;
  workarounds(opts?: Record<string, unknown>): unknown;
  recordFixPattern(opts: Record<string, unknown>): unknown;
  fixPatterns(opts?: Record<string, unknown>): unknown;
  findSimilar(opts: Record<string, unknown>): unknown;
  classifyUncertainty(opts: Record<string, unknown>): unknown;
  decayCheck(opts?: Record<string, unknown>): unknown;
  corpusAudit(): unknown;
  candidates(opts?: Record<string, unknown>): unknown;
  checkPhaseGate(phase: string, gate: string): unknown;
  recordRegression(opts: Record<string, unknown>): unknown;
  replayRegression(regressionId: string): unknown;
  recordObservation(opts: Record<string, unknown>): unknown;
  recordPrinciple(opts: Record<string, unknown>): unknown;
  principles(opts?: Record<string, unknown>): unknown;
  recordHiddenRequirement(opts: Record<string, unknown>): unknown;
  hiddenRequirements(opts?: Record<string, unknown>): unknown;
  recordCommercial(opts: Record<string, unknown>): unknown;
  commercialIntel(opts?: Record<string, unknown>): unknown;
  recordTool(opts: Record<string, unknown>): unknown;
  toolIntel(opts?: Record<string, unknown>): unknown;
  recordArchetype(opts: Record<string, unknown>): unknown;
  archetypes(opts?: Record<string, unknown>): unknown;
  recordPlatformSemantic(opts: Record<string, unknown>): unknown;
  platformSemantics(opts?: Record<string, unknown>): unknown;
  recordPracticeParity(opts: Record<string, unknown>): unknown;
  practiceParity(opts?: Record<string, unknown>): unknown;
  recordSkillVersion(opts: Record<string, unknown>): unknown;
  skillGenealogy(opts: Record<string, unknown>): unknown;
  contextPackV2(opts: Record<string, unknown>): unknown;
  receiptV2(opts: Record<string, unknown>): unknown;
  knowledgeGaps(opts?: Record<string, unknown>): unknown;
  markInjected(opts: { packId: string; sessionId?: string; projectRoot?: string; claimIds: string[] }): unknown;
  reinforce(opts: { claimIds: string[]; reason: 'outcome' | 'receipt' | 'manual'; day?: string }): unknown;
  searchIndex(opts: { text: string; platform?: string; scope?: string; kinds?: string[]; limit?: number }): unknown;
  timeline(opts: { anchorId: string; before?: number; after?: number }): unknown;
  getMany(opts: { ids: string[]; maxIds?: number }): unknown;
  recordUnknown(opts: Record<string, unknown>): unknown;
  updateUnknown(opts: Record<string, unknown>): unknown;
  unknowns(opts?: Record<string, unknown>): unknown;
  adjudicateBatch(opts: Record<string, unknown>): unknown;
  upsertSessionSummary(opts: Record<string, unknown>): unknown;
  lastSummary(opts?: { projectRoot?: string }): unknown;
}

const SUPER_CORE_ENTRY_PARTS = ['packages', 'super-core', 'dist', 'index.js'] as const;

export interface ResolveCoreRepoRootOptions {
  startDir?: string;
  cwd?: string;
  compiledRoot?: string;
  existsSync?: (p: string) => boolean;
}

/**
 * Resolve the AntiFan repo root that holds packages/super-core/dist/index.js.
 * Checks 4 levels up first (.compiled/src/main/tools -> repo root), falls back
 * to 3 levels up (flat compiled or source layout), then walks up from startDir,
 * ANTIFAN_COMPILED_ROOT, and cwd so out-of-tree compiled test runs still find
 * packages/super-core.
 */
export function resolveSuperCoreRepoRoot(options: ResolveCoreRepoRootOptions = {}): string {
  const startDir = path.resolve(options.startDir ?? __dirname);
  const exists = options.existsSync ?? fs.existsSync;
  const hasSuperCoreEntry = (root: string): boolean =>
    exists(path.join(root, ...SUPER_CORE_ENTRY_PARTS));

  const fourUp = path.resolve(startDir, '..', '..', '..', '..');
  if (hasSuperCoreEntry(fourUp)) return fourUp;

  const threeUp = path.resolve(startDir, '..', '..', '..');
  if (hasSuperCoreEntry(threeUp)) return threeUp;

  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    if (hasSuperCoreEntry(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const compiledRoot = options.compiledRoot !== undefined ? options.compiledRoot : process.env.ANTIFAN_COMPILED_ROOT;
  if (compiledRoot) {
    let probe = path.resolve(compiledRoot);
    for (let i = 0; i < 6; i++) {
      if (hasSuperCoreEntry(probe)) return probe;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  const cwd = options.cwd !== undefined ? options.cwd : process.cwd();
  if (cwd) {
    let probe = path.resolve(cwd);
    for (let i = 0; i < 6; i++) {
      if (hasSuperCoreEntry(probe)) return probe;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  return fourUp;
}

export function resolveSuperCorePaths(options: ResolveCoreRepoRootOptions & { superCoreDb?: string } = {}): {
  repoRoot: string;
  entryPath: string;
  dbPath: string;
} {
  const repoRoot = resolveSuperCoreRepoRoot(options);
  const entryPath = path.join(repoRoot, ...SUPER_CORE_ENTRY_PARTS);
  const envDb = options.superCoreDb !== undefined ? options.superCoreDb : process.env.SUPER_CORE_DB;
  const dbPath = envDb || path.join(repoRoot, '.super-core', 'core.db');
  return { repoRoot, entryPath, dbPath };
}

// Lazy adapter: resolves packages/super-core/dist relative to this compiled
// module (.compiled/src/main/tools -> repo root is ../../../..), with safe
// fallbacks for flat layouts and ANTIFAN_COMPILED_ROOT. SUPER_CORE_DB overrides
// the database location for tests and non-standard layouts.
export function createLazyCorePort(options?: ResolveCoreRepoRootOptions & { superCoreDb?: string }): CoreStorePort {
  let instance: CoreStorePort | null | undefined;
  const load = (): CoreStorePort => {
    if (instance !== undefined) {
      if (instance === null) throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Super Core store unavailable (packages/super-core not built)');
      return instance;
    }
    try {
      const req = createRequire(__filename);
      const { entryPath, dbPath } = resolveSuperCorePaths(options);
      const mod = req(entryPath) as { openCore: (p: string) => CoreStorePort };
      instance = mod.openCore(dbPath);
      return instance;
    } catch {
      instance = null;
      throw new CapabilityError('CAPABILITY_NOT_FOUND', 'Super Core store unavailable (packages/super-core not built)');
    }
  };
  return {
    query: (o) => load().query(o),
    contextPack: (o) => load().contextPack(o),
    recommend: (o) => load().recommend(o),
    receipt: (o) => load().receipt(o),
    ingestOutcome: (o) => load().ingestOutcome(o),
    adjudicate: (o) => load().adjudicate(o),
    stats: () => load().stats(),
    health: (o) => load().health(o),
    reuseMetric: (o) => load().reuseMetric(o),
    domain: (n) => load().domain(n),
    invalidate: (o) => load().invalidate(o),
    revoke: (o) => load().revoke(o),
    rollback: (r) => load().rollback(r),
    snapshot: (n) => load().snapshot(n),
    resolveConflict: (o) => load().resolveConflict(o),
    // v4
    recordExperienceNode: (o) => load().recordExperienceNode(o),
    recordExperienceEdge: (o) => load().recordExperienceEdge(o),
    experienceChain: (id, d) => load().experienceChain(id, d),
    recordAntiPattern: (o) => load().recordAntiPattern(o),
    antiPatterns: (o) => load().antiPatterns(o),
    recordWorkaround: (o) => load().recordWorkaround(o),
    workarounds: (o) => load().workarounds(o),
    recordFixPattern: (o) => load().recordFixPattern(o),
    fixPatterns: (o) => load().fixPatterns(o),
    findSimilar: (o) => load().findSimilar(o),
    classifyUncertainty: (o) => load().classifyUncertainty(o),
    decayCheck: (o) => load().decayCheck(o),
    corpusAudit: () => load().corpusAudit(),
    candidates: (o) => load().candidates(o),
    checkPhaseGate: (p, g) => load().checkPhaseGate(p, g),
    recordRegression: (o) => load().recordRegression(o),
    replayRegression: (r) => load().replayRegression(r),
    recordObservation: (o) => load().recordObservation(o),
    recordPrinciple: (o) => load().recordPrinciple(o),
    principles: (o) => load().principles(o),
    recordHiddenRequirement: (o) => load().recordHiddenRequirement(o),
    hiddenRequirements: (o) => load().hiddenRequirements(o),
    markInjected: (o) => load().markInjected(o),
    reinforce: (o) => load().reinforce(o),
    searchIndex: (o) => load().searchIndex(o),
    timeline: (o) => load().timeline(o),
    getMany: (o) => load().getMany(o),
    recordUnknown: (o) => load().recordUnknown(o),
    updateUnknown: (o) => load().updateUnknown(o),
    unknowns: (o) => load().unknowns(o),
    adjudicateBatch: (o) => load().adjudicateBatch(o),
    upsertSessionSummary: (o) => load().upsertSessionSummary(o),
    lastSummary: (o) => load().lastSummary(o),
    recordCommercial: (o) => load().recordCommercial(o),
    commercialIntel: (o) => load().commercialIntel(o),
    recordTool: (o) => load().recordTool(o),
    toolIntel: (o) => load().toolIntel(o),
    recordArchetype: (o) => load().recordArchetype(o),
    archetypes: (o) => load().archetypes(o),
    recordPlatformSemantic: (o) => load().recordPlatformSemantic(o),
    platformSemantics: (o) => load().platformSemantics(o),
    recordPracticeParity: (o) => load().recordPracticeParity(o),
    practiceParity: (o) => load().practiceParity(o),
    recordSkillVersion: (o) => load().recordSkillVersion(o),
    skillGenealogy: (o) => load().skillGenealogy(o),
    contextPackV2: (o) => load().contextPackV2(o),
    receiptV2: (o) => load().receiptV2(o),
    knowledgeGaps: (o) => load().knowledgeGaps(o),
  };
}

/** Paging inputs shared by the Core list reads (clamped in packages/super-core `pageArgs`). */
const LIST_PAGE = {
  limit: { type: 'number', description: 'Rows per page (default 100; fix_patterns 50; max 1000)' },
  offset: { type: 'number', description: 'Rows to skip, newest first' },
} as const;

const READ_POLICY = {
  effect: 'read' as const,
  risk: 'read' as const,
  requiresBrowserTarget: false,
  schedulerLane: 'unbounded' as const,
  duplicateMode: 'in-process-join' as const,
  recordedVisibility: 'tenant-scoped' as const,
  receiptReadPermission: 'read' as const,
  timeoutMs: 15_000,
  retentionPolicy: 'run-durable' as const,
  ownerCancellationBehavior: 'abort-immediate' as const,
  subscriberDisconnectBehavior: 'abort-when-unobserved' as const,
  cancellationAckTimeoutMs: 5_000,
  policyVersion: 1,
};

const WRITE_POLICY = {
  ...READ_POLICY,
  effect: 'write' as const,
  risk: 'write' as const,
  receiptReadPermission: 'write' as const,
};

export function registerCoreCapabilities(catalogue: CapabilityCatalogue, core: CoreStorePort): void {
  const reg = (name: string, description: string, inputSchema: object, policy: object, run: (p: never) => unknown) =>
    catalogue.register({ name, description, risk: (policy as { risk: 'read' | 'write' }).risk, policy: policy as never, inputSchema: inputSchema as never, execute: (params: never) => run(params) });

  reg('core.query', 'Query the local Super Core evidence store: anchored claims filtered by text/platform/unit/kind.',
    { type: 'object', properties: { text: { type: 'string' }, platform: { type: 'string' }, unitId: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, kind: { type: 'string' }, limit: { type: 'number' }, includeGlobal: { type: 'boolean' } } },
    READ_POLICY, (p: Parameters<CoreStorePort['query']>[0]) => core.query(p));

  reg('core.context_pack', 'Build a Context Pack for a task: relevant claims, unresolved conflicts, unknowns, permission scope.',
    { type: 'object', properties: { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, diagnostics: { type: 'boolean' }, scope: { type: 'string', description: 'Project root (absolute path) whose units rank first. A preference, not a filter: cross-project claims still fill the pack.' } }, required: ['task'] },
    READ_POLICY, (p: Parameters<CoreStorePort['contextPack']>[0]) => core.contextPack(p));

  reg('core.recommend', 'Recommend from evidence: Context Pack + recommendation or explicit abstention.',
    { type: 'object', properties: { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, scope: { type: 'string', description: 'Project root (absolute path) whose units rank first. A preference, not a filter: cross-project claims still fill the pack.' } }, required: ['task'] },
    READ_POLICY, (p: Parameters<CoreStorePort['recommend']>[0]) => core.recommend(p));

  reg('core.stats', 'Return Super Core store counts for verification.',
    { type: 'object', properties: {} },
    READ_POLICY, () => core.stats());

  reg('core.health', 'Aggregated Core Health: status, reasonCode, stats, audit, decay and phase gates. Read-only.',
    { type: 'object', properties: { staleDays: { type: 'number' } } },
    READ_POLICY, (p: { staleDays?: number }) => core.health(p));

  reg('core.reuse_metric', 'Historical reuse for a task: found + injected + outcome-linked counts, each witnessed by rows. Read-only.',
    { type: 'object', properties: { task: { type: 'string' }, limit: { type: 'number' } }, required: ['task'] },
    READ_POLICY, (p: { task: string; limit?: number }) => core.reuseMetric(p));

  // v4: Experience Graph
  reg('core.record_experience_node', 'Record an experience graph node.',
    { type: 'object', properties: { kind: { type: 'string' }, refId: { type: 'string' }, label: { type: 'string' }, context: { type: 'string' } }, required: ['kind'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordExperienceNode(p));
  reg('core.record_experience_edge', 'Record an experience graph edge.',
    { type: 'object', properties: { fromNodeId: { type: 'string' }, toNodeId: { type: 'string' }, kind: { type: 'string' }, evidence: { type: 'string' } }, required: ['fromNodeId', 'toNodeId', 'kind'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordExperienceEdge(p));
  reg('core.experience_chain', 'Traverse the experience graph from a node.',
    { type: 'object', properties: { fromNodeId: { type: 'string' }, depth: { type: 'number' } }, required: ['fromNodeId'] },
    READ_POLICY, (p: { fromNodeId: string; depth?: number }) => core.experienceChain(p.fromNodeId, p.depth));

  // v4: Anti-Pattern Library
  reg('core.record_anti_pattern', 'Record an anti-pattern.',
    { type: 'object', properties: { name: { type: 'string' }, whatNotToDo: { type: 'string' }, symptoms: { type: 'string' }, evidence: { type: 'string' }, affectedPlatform: { type: 'string' }, replacement: { type: 'string' } }, required: ['name'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordAntiPattern(p));
  reg('core.anti_patterns', 'List anti-patterns. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { platform: { type: 'string' }, status: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.antiPatterns(p));

  // v4: Workaround Library
  reg('core.record_workaround', 'Record a workaround.',
    { type: 'object', properties: { problem: { type: 'string' }, condition: { type: 'string' }, solution: { type: 'string' }, reason: { type: 'string' }, platform: { type: 'string' }, version: { type: 'string' }, evidence: { type: 'string' } }, required: ['problem'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordWorkaround(p));
  reg('core.workarounds', 'List workarounds. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { platform: { type: 'string' }, stillValid: { type: 'boolean' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.workarounds(p));

  // v4: Fix Patterns
  reg('core.record_fix_pattern', 'Record a fix pattern.',
    { type: 'object', properties: { before: { type: 'string' }, after: { type: 'string' }, why: { type: 'string' }, evidence: { type: 'string' }, lesson: { type: 'string' } } },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordFixPattern(p));
  reg('core.fix_patterns', 'List fix patterns. Newest first; pages of limit (default 50, max 1000) from offset.',
    { type: 'object', properties: { platform: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.fixPatterns(p));

  // v4: Case-Based Reasoning
  reg('core.find_similar', 'Find similar claims, cases, decisions, anti-patterns, workarounds, fix patterns.',
    { type: 'object', properties: { task: { type: 'string' }, platform: { type: 'string' }, limit: { type: 'number' }, includeGlobal: { type: 'boolean' } }, required: ['task'] },
    READ_POLICY, (p: Record<string, unknown>) => core.findSimilar(p));

  // v4: Uncertainty Engine
  reg('core.classify_uncertainty', 'Classify uncertainty level for a claim or task.',
    { type: 'object', properties: { claimId: { type: 'string' }, task: { type: 'string' } } },
    READ_POLICY, (p: Record<string, unknown>) => core.classifyUncertainty(p));

  // v4: Knowledge Decay
  reg('core.decay_check', 'Check for stale/aging claims.',
    { type: 'object', properties: { staleDays: { type: 'number' } } },
    READ_POLICY, (p: Record<string, unknown>) => core.decayCheck(p));
  reg('core.knowledge_gaps', 'Classify per-platform knowledge gaps: NO_EVIDENCE, STALE, CONFLICTED, NONE.',
    { type: 'object', properties: { staleDays: { type: 'number' } } },
    READ_POLICY, (p: Record<string, unknown>) => core.knowledgeGaps(p));

  // v4: Corpus Audit — read-only evaluation; the store records only on an
  // explicit {record:true}, which this surface never passes.
  reg('core.corpus_audit', 'Run a corpus completion audit (read-only evaluation).',
    { type: 'object', properties: {} },
    READ_POLICY, () => core.corpusAudit());
  reg('core.candidates', 'List adjudication candidates (default PENDING).',
    { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' }, triage: { type: 'boolean' } } },
    READ_POLICY, (p: Record<string, unknown>) => core.candidates(p));

  // v4: Phase Gates
  reg('core.check_phase_gate', 'Check a phase gate.',
    { type: 'object', properties: { phase: { type: 'string' }, gate: { type: 'string' } }, required: ['phase', 'gate'] },
    READ_POLICY, (p: { phase: string; gate: string }) => core.checkPhaseGate(p.phase, p.gate));
  // v4: Core Regression — record stores the definition; only replay writes a result.
  reg('core.record_regression', 'Record a core regression definition (checks re-executed by core.replay_regression).',
    { type: 'object', properties: { newKnowledge: { type: 'string' }, affectedRules: { type: 'array', items: { type: 'string' } }, affectedCases: { type: 'array', items: { type: 'string' } }, affectedRecommendations: { type: 'array', items: { type: 'string' } }, checks: { type: 'array', items: { type: 'object' } } } },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordRegression(p));
  reg('core.replay_regression', 'Re-execute a recorded regression\'s checks against live state and write replayResult + replayedAt.',
    { type: 'object', properties: { regressionId: { type: 'string' } }, required: ['regressionId'] },
    WRITE_POLICY, (p: { regressionId: string }) => core.replayRegression(p.regressionId));
  reg('core.record_observation', 'Record a raw observation (source, kind, payload) into the learning loop.',
    { type: 'object', properties: { source: { type: 'string' }, kind: { type: 'string' }, payload: {} }, required: ['source', 'kind'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordObservation(p));

  // v4: Principles
  reg('core.record_principle', 'Record a personal engineering principle. Needs source (where the lesson came from, e.g. "leader-session:2026-11-03:user correction about X") or derivedFrom (JSON list of anchors); a principle without either is refused.',
    { type: 'object', properties: { statement: { type: 'string' }, source: { type: 'string' }, derivedFrom: { type: 'string' } }, required: ['statement'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordPrinciple(p));
  reg('core.principles', 'List principles. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { status: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.principles(p));

  // v4: Hidden Requirements
  reg('core.record_hidden_requirement', 'Record a hidden requirement.',
    { type: 'object', properties: { task: { type: 'string' }, explicitReq: { type: 'string' }, inferredReq: { type: 'string' }, likelihood: { type: 'string' }, evidence: { type: 'string' } }, required: ['task'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordHiddenRequirement(p));
  reg('core.hidden_requirements', 'List hidden requirements. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { task: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.hiddenRequirements(p));

  // v4: Commercial Intelligence
  reg('core.record_commercial', 'Record commercial intelligence.',
    { type: 'object', properties: { taskType: { type: 'string' }, quote: { type: 'number' }, scope: { type: 'string' }, estimate: { type: 'number' }, actual: { type: 'number' }, risk: { type: 'string' }, revisionCount: { type: 'number' } }, required: ['taskType'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordCommercial(p));
  reg('core.commercial_intel', 'List commercial intelligence. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { taskType: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.commercialIntel(p));

  // v4: Tool Intelligence
  reg('core.record_tool', 'Record tool intelligence.',
    { type: 'object', properties: { name: { type: 'string' }, problemSolved: { type: 'string' }, workflowStage: { type: 'string' }, inputs: { type: 'string' }, outputs: { type: 'string' }, failureModes: { type: 'string' }, timeSaved: { type: 'number' }, maintenanceCost: { type: 'number' }, roi: { type: 'number' }, usageFrequency: { type: 'string' } }, required: ['name'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordTool(p));
  reg('core.tool_intel', 'List tool intelligence. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { status: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.toolIntel(p));

  // v4: Archetypes
  reg('core.record_archetype', 'Record a project archetype.',
    { type: 'object', properties: { name: { type: 'string' }, platform: { type: 'string' }, maturityLevel: { type: 'number' }, evidence: { type: 'array', items: { type: 'string' } } }, required: ['name'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordArchetype(p));
  reg('core.archetypes', 'List archetypes. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { platform: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.archetypes(p));

  // v4: Platform Semantics
  reg('core.record_platform_semantic', 'Record a platform semantic fact.',
    { type: 'object', properties: { platform: { type: 'string' }, semanticRole: { type: 'string' }, propertyName: { type: 'string' }, cssFact: { type: 'string' }, semanticTruth: { type: 'string' }, evidence: { type: 'string' } }, required: ['platform', 'semanticRole'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordPlatformSemantic(p));
  reg('core.platform_semantics', 'List platform semantics. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { platform: { type: 'string' }, semanticRole: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.platformSemantics(p));

  // v4: Practice Parity
  reg('core.record_practice_parity', 'Record declared vs observed practice parity.',
    { type: 'object', properties: { practice: { type: 'string' }, declared: { type: 'string' }, observed: { type: 'string' }, gap: { type: 'string' }, evidence: { type: 'string' } }, required: ['practice'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordPracticeParity(p));
  reg('core.practice_parity', 'List practice parity records. Newest first; pages of limit (default 100, max 1000) from offset.',
    { type: 'object', properties: { practice: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Record<string, unknown>) => core.practiceParity(p));

  // v4: Skill Genealogy
  reg('core.record_skill_version', 'Record a skill version event.',
    { type: 'object', properties: { skillId: { type: 'string' }, version: { type: 'string' }, failure: { type: 'string' }, fix: { type: 'string' }, production: { type: 'string' } }, required: ['skillId'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.recordSkillVersion(p));
  reg('core.skill_genealogy', 'List skill version history.',
    { type: 'object', properties: { skillId: { type: 'string' } }, required: ['skillId'] },
    READ_POLICY, (p: Record<string, unknown>) => core.skillGenealogy(p));

  // v4: Enriched Context Pack & Receipt
  reg('core.context_pack_v2', 'Build an enriched Context Pack with rules, cases, pitfalls, workarounds, pattern, uncertainty, confidence.',
    { type: 'object', properties: { task: { type: 'string' }, platform: { type: 'string' }, unitIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' }, sessionId: { type: 'string' }, includeGlobal: { type: 'boolean' }, scope: { type: 'string', description: 'Project root (absolute path) whose units rank first. A preference, not a filter: cross-project claims still fill the pack.' } }, required: ['task'] },
    READ_POLICY, (p: Record<string, unknown>) => core.contextPackV2(p));
  reg('core.receipt_v2', 'Issue an enriched Decision Receipt with why, cases, risks, alternatives, uncertainty, confidence.',
    { type: 'object', properties: { task: { type: 'string' }, packId: { type: 'string' }, recommendation: { type: 'string' }, abstained: { type: 'boolean' }, platform: { type: 'string' } }, required: ['task', 'recommendation'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.receiptV2(p));

  reg('core.resolve_conflict', 'Resolve or classify a conflict (GENERAL_RULE, CONTEXTUAL_RULE, LEGACY_RULE, EXCEPTION, CONFLICTED, UNRESOLVED).',
    { type: 'object', properties: { id: { type: 'string' }, classification: { type: 'string', enum: ['GENERAL_RULE', 'CONTEXTUAL_RULE', 'LEGACY_RULE', 'EXCEPTION', 'CONFLICTED', 'UNRESOLVED'] }, note: { type: 'string' }, resolved: { type: 'boolean' } }, required: ['id', 'classification'] },
    WRITE_POLICY, (p: Record<string, unknown>) => core.resolveConflict(p));
  reg('core.domain', 'Return a domain view (units, claims, eligible skills, gaps) or insufficient-evidence.',
    { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    READ_POLICY, (p: { name: string }) => core.domain(p.name));

  reg('core.receipt', 'Issue a Decision Receipt binding task context and evidence revisions.',
    { type: 'object', properties: { task: { type: 'string' }, packId: { type: 'string' }, recommendation: { type: 'string' }, abstained: { type: 'boolean' } }, required: ['task', 'recommendation'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['receipt']>[0]) => core.receipt(p));

  reg('core.ingest_outcome', 'Ingest a verified outcome as a case + pending candidate (never auto-promoted).',
    { type: 'object', properties: { task: { type: 'string' }, context: { type: 'string' }, outcome: { type: 'string' }, verificationRef: { type: 'string' }, unitId: { type: 'string' }, platform: { type: 'string' }, packIds: { type: 'array', items: { type: 'string' } }, linkKind: { type: 'string', enum: ['session', 'leader-job', 'manual'] }, lesson: { type: 'string' }, projectRoot: { type: 'string' } }, required: ['task', 'outcome'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['ingestOutcome']>[0]) => core.ingestOutcome(p));

  reg('core.adjudicate', 'Adjudicate a candidate (PROMOTE/REJECT/SUPERSEDE) with explicit authority.',
    { type: 'object', properties: { candidateId: { type: 'string' }, decision: { type: 'string', enum: ['PROMOTE', 'REJECT', 'SUPERSEDE'] }, authority: { type: 'string' }, rationale: { type: 'string' }, scope: { type: 'string', enum: ['production', 'acceptance-test'] } }, required: ['candidateId', 'decision', 'authority'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['adjudicate']>[0]) => core.adjudicate(p));

  reg('core.invalidate', 'Mark claims stale when their source changed or was deleted.',
    { type: 'object', properties: { entryId: { type: 'string' }, path: { type: 'string' } } },
    WRITE_POLICY, (p: Parameters<CoreStorePort['invalidate']>[0]) => core.invalidate(p));

  reg('core.revoke', 'Revoke claims derived from a restricted source (permission propagation).',
    { type: 'object', properties: { entryId: { type: 'string' }, path: { type: 'string' } } },
    WRITE_POLICY, (p: Parameters<CoreStorePort['revoke']>[0]) => core.revoke(p));

  reg('core.snapshot', 'Create a release snapshot for regression/rollback.',
    { type: 'object', properties: { note: { type: 'string' } } },
    WRITE_POLICY, (p: { note?: string }) => core.snapshot(p.note));

  reg('core.rollback', 'Restore claims/candidates to a release snapshot.',
    { type: 'object', properties: { releaseId: { type: 'string' } }, required: ['releaseId'] },
    WRITE_POLICY, (p: { releaseId: string }) => core.rollback(p.releaseId));

  // Injection ledger, reinforcement, layered retrieval, unknowns registry, batch adjudication, session summaries.
  const STR_ARRAY = { type: 'array', items: { type: 'string' } } as const;
  const OBJ_ARRAY = { type: 'array', items: { type: 'object' } } as const;
  reg('core.mark_injected', 'Record the claim ids a pack actually rendered into a session (the only writer of claims.lastSeen).',
    { type: 'object', properties: { packId: { type: 'string' }, sessionId: { type: 'string' }, projectRoot: { type: 'string' }, claimIds: STR_ARRAY }, required: ['packId', 'claimIds'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['markInjected']>[0]) => core.markInjected(p));
  reg('core.reinforce', 'Reinforce claims that a verified outcome or receipt relied on (idempotent per UTC day).',
    { type: 'object', properties: { claimIds: STR_ARRAY, reason: { type: 'string', enum: ['outcome', 'receipt', 'manual'] }, day: { type: 'string' } }, required: ['claimIds', 'reason'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['reinforce']>[0]) => core.reinforce(p));
  reg('core.search_index', 'Index first: compact rows (id, kind, title, score) across claims/candidates. Fetch bodies only for chosen ids with core.get_many.',
    { type: 'object', properties: { text: { type: 'string' }, platform: { type: 'string' }, scope: { type: 'string' }, kinds: STR_ARRAY, limit: { type: 'number' } }, required: ['text'] },
    READ_POLICY, (p: Parameters<CoreStorePort['searchIndex']>[0]) => core.searchIndex(p));
  reg('core.timeline', 'Rows around an index id, ordered by time.',
    { type: 'object', properties: { anchorId: { type: 'string' }, before: { type: 'number' }, after: { type: 'number' } }, required: ['anchorId'] },
    READ_POLICY, (p: Parameters<CoreStorePort['timeline']>[0]) => core.timeline(p));
  reg('core.get_many', 'Full bodies and evidence anchors for ids chosen from core.search_index (max 50).',
    { type: 'object', properties: { ids: STR_ARRAY, maxIds: { type: 'number' } }, required: ['ids'] },
    READ_POLICY, (p: Parameters<CoreStorePort['getMany']>[0]) => core.getMany(p));
  reg('core.record_unknown', 'Record an open question Core could not verify (deduplicated by normalized question).',
    { type: 'object', properties: { domain: { type: 'string' }, question: { type: 'string' }, scope: { type: 'string' }, platform: { type: 'string' }, severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }, requiredAuthority: { type: 'string' }, requiredConfidence: { type: 'string' }, probes: OBJ_ARRAY }, required: ['domain', 'question'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['recordUnknown']>[0]) => core.recordUnknown(p));
  reg('core.update_unknown', 'Compare-and-swap update of an unknown (expectedRevision); resolve with evidence.',
    { type: 'object', properties: { unknownId: { type: 'string' }, expectedRevision: { type: 'number' }, status: { type: 'string', enum: ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] }, severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] }, supporting: STR_ARRAY, contradicting: STR_ARRAY, resolution: { type: 'object' } }, required: ['unknownId', 'expectedRevision'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['updateUnknown']>[0]) => core.updateUnknown(p));
  reg('core.unknowns', 'List recorded unknowns (open questions). Newest first.',
    { type: 'object', properties: { status: { type: 'string', enum: ['open', 'investigating', 'blocked', 'contradicted', 'resolved'] }, platform: { type: 'string' }, scope: { type: 'string' }, ...LIST_PAGE } },
    READ_POLICY, (p: Parameters<CoreStorePort['unknowns']>[0]) => core.unknowns(p));
  reg('core.adjudicate_batch', 'Adjudicate several candidates in one call; authority is mandatory and still human-granted.',
    { type: 'object', properties: { items: OBJ_ARRAY, authority: { type: 'string' }, scope: { type: 'string', enum: ['production', 'acceptance-test'] } }, required: ['items', 'authority'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['adjudicateBatch']>[0]) => core.adjudicateBatch(p));
  reg('core.upsert_session_summary', 'Store the summary of a session segment (request/investigated/learned/completed/nextSteps/notes).',
    { type: 'object', properties: { sessionId: { type: 'string' }, segment: { type: 'number' }, projectRoot: { type: 'string' }, request: { type: 'string' }, investigated: { type: 'string' }, learned: { type: 'string' }, completed: { type: 'string' }, nextSteps: { type: 'string' }, notes: { type: 'string' } }, required: ['sessionId'] },
    WRITE_POLICY, (p: Parameters<CoreStorePort['upsertSessionSummary']>[0]) => core.upsertSessionSummary(p));
  reg('core.last_summary', 'Newest stored session summary for a project root.',
    { type: 'object', properties: { projectRoot: { type: 'string' } } },
    READ_POLICY, (p: Parameters<CoreStorePort['lastSummary']>[0]) => core.lastSummary(p));
}
