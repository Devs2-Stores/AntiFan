/**
 * AntiFan Browser Desktop — Annotation Manager & Artifact Generator
 * 100% Feature Parity with Antigravity Browser Element Annotation / Add Comment Pipeline.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CapabilityError } from '../../shared/control-plane-contracts';
import {
  buildAgentTaskHeader,
  buildEvidenceEnvelope,
  classifyTaskIntent,
  getInitialTerminalState,
  isSuperFastMode,
} from '../../shared/annotation-prompt';
import { PlatformDetector } from '../qa/scanners/platform-detector';
import { ThemeSourceMapper, themeSourceDirs } from '../browser/theme-source-mapper';

export const NEUTRAL_ANNOTATION_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
export const NEUTRAL_ANNOTATION_MIN_PROTECT_AGE_MS = 24 * 3600 * 1000;
export const NEUTRAL_ANNOTATION_MAX_FILES = 200;

/**
 * Prunes neutral fallback annotation files (`.md` / `.png`) under `<runtimeDir>/annotations/.antifan/{annotations,snapshots}`
 * past `maxAgeMs` or above `maxFiles`, while never touching user workspace annotations, `qa-receipts/`, symlinks,
 * or files newer than `minProtectAgeMs`.
 */
export function pruneNeutralRuntimeAnnotations(
  runtimeDir: string,
  options: { maxAgeMs?: number; minProtectAgeMs?: number; maxFiles?: number; nowMs?: number } = {},
): { scannedFiles: number; deletedFiles: number; freedBytes: number } {
  if (!runtimeDir) return { scannedFiles: 0, deletedFiles: 0, freedBytes: 0 };
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? NEUTRAL_ANNOTATION_MAX_AGE_MS);
  const minProtectAgeMs = Math.max(0, options.minProtectAgeMs ?? NEUTRAL_ANNOTATION_MIN_PROTECT_AGE_MS);
  const maxFiles = Math.max(0, options.maxFiles ?? NEUTRAL_ANNOTATION_MAX_FILES);
  const nowMs = options.nowMs ?? Date.now();
  const annotationsRoot = path.join(runtimeDir, 'annotations');
  const antifanDir = path.join(annotationsRoot, '.antifan');
  try {
    const rootStat = fs.lstatSync(annotationsRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { scannedFiles: 0, deletedFiles: 0, freedBytes: 0 };
    const antifanStat = fs.lstatSync(antifanDir);
    if (antifanStat.isSymbolicLink() || !antifanStat.isDirectory()) return { scannedFiles: 0, deletedFiles: 0, freedBytes: 0 };
  } catch {
    return { scannedFiles: 0, deletedFiles: 0, freedBytes: 0 };
  }
  const subdirs = [path.join(antifanDir, 'annotations'), path.join(antifanDir, 'snapshots')];

  const items: Array<{ path: string; size: number; mtimeMs: number }> = [];
  for (const dir of subdirs) {
    let entries: fs.Dirent[];
    try {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!/\.(?:md|png)$/i.test(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        items.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {}
    }
  }

  items.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remaining = items.length;
  let deletedFiles = 0;
  let freedBytes = 0;

  for (const item of items) {
    const ageMs = nowMs - item.mtimeMs;
    if (ageMs < minProtectAgeMs) continue;
    if (ageMs > maxAgeMs || remaining > maxFiles) {
      try {
        fs.unlinkSync(item.path);
        deletedFiles += 1;
        freedBytes += item.size;
        remaining -= 1;
      } catch {}
    }
  }
  return { scannedFiles: items.length, deletedFiles, freedBytes };
}

export const ACTIVE_CSS_PROPERTIES: Record<string, true> = {
  display: true,
  'flex-direction': true,
  'justify-content': true,
  'align-items': true,
  'align-self': true,
  gap: true,
  'grid-template-columns': true,
  'grid-template-rows': true,
  position: true,
  top: true,
  right: true,
  bottom: true,
  left: true,
  'z-index': true,
  width: true,
  'max-width': true,
  'min-width': true,
  height: true,
  'max-height': true,
  'min-height': true,
  padding: true,
  margin: true,
  color: true,
  'background-color': true,
  background: true,
  'font-size': true,
  'font-weight': true,
  'font-family': true,
  'line-height': true,
  'text-align': true,
  'text-transform': true,
  border: true,
  'border-radius': true,
  'box-shadow': true,
  opacity: true,
  transform: true,
  overflow: true,
  'box-sizing': true,
  cursor: true,
  'pointer-events': true,
  visibility: true,
};

const COMMON_UTILITY_CLASSES: Record<string, true> = {
  flex: true,
  grid: true,
  hidden: true,
  block: true,
  inline: true,
  'inline-block': true,
  relative: true,
  absolute: true,
  fixed: true,
  'w-full': true,
  'h-full': true,
  container: true,
  wrapper: true,
  active: true,
  open: true,
  show: true,
};

export interface AnnotationPayload {
  annotationId?: string;
  tabId?: string;
  workspaceDir?: string;
  url?: string;
  title?: string;
  selector?: string;
  tagName?: string;
  id?: string;
  classes?: string[];
  dimensions?: string;
  domAncestry?: string;
  childCount?: number;
  childTags?: string[];
  position?: Record<string, any>;
  viewport?: Record<string, any>;
  attributes?: Record<string, any>;
  liquidContext?: Record<string, any>;
  computedStyles?: Record<string, any>;
  outerHTML?: string;
  textContent?: string;
  userComment?: string;
  targetImageBase64?: string;
  viewportImageBase64?: string;
  attachedImages?: Array<{ name: string; dataUrl: string }>;
  interactionState?: Record<string, any>;
  accessibilitySnapshot?: Record<string, any>;
  sourceHints?: Record<string, any>;
  runtimeErrors?: any[];
  resourceFailures?: any[];
  slowResources?: any[];
  captureWarnings?: string[];
  multiItems?: any[];
  isUnique?: boolean;
  matchCount?: number;
  captureTimeDomIndex?: number;
  isClone?: boolean;
  canonicalEvidence?: Record<string, any>;
  relativeSubpath?: string;
  relativeSubpathStability?: string;
  isLoopItem?: boolean;
  indexStability?: string;
  boxModel?: Record<string, any>;
  parentLayout?: Record<string, any>;
  siblingSemantics?: any[];
  actionChip?: string;
}
function buildRecommendedSkillsSection(platform: string, userComment: string, actionChip?: string): string {
  // Super-Fast is a mode of its own; the enforcement side matches the same tag
  // with SUPER_FAST_TAG_RE in src/omp-hooks/edit-mode.ts. It outranks both other
  // heuristics: Fast already edits theme files directly, so it never routes the
  // performance skill and never renders a second mode directive.
  const isFast = isSuperFastMode(userComment, actionChip);
  const isDirect = actionChip === 'direct' || /\[⚡?\s*direct[- ]?edit\]/i.test(userComment) || /sửa trực tiếp|không tra core|skip core|tắt core/i.test(userComment);
  const isSpeed = actionChip === 'speed' || /\[🚀?\s*pagespeed\]/i.test(userComment) || /pagespeed|tối ưu speed|tối ưu tốc độ|cwv|lcp|cls/i.test(userComment);
  const showDirectDirective = isDirect && !isFast;
  const showSpeedDirective = isSpeed && !isFast;
  const skills: string[] = [];
  let primaryThemeSkill = '';
  if (platform === 'haravan') {
    primaryThemeSkill = 'skill://haravan-theme';
    skills.push('skill://haravan-theme');
  } else if (platform === 'shopify') {
    primaryThemeSkill = 'skill://shopify-theme';
    skills.push('skill://shopify-theme');
  } else if (platform === 'sapo') {
    primaryThemeSkill = 'skill://sapo-theme';
    skills.push('skill://sapo-theme');
  }
  if (isDirect || isFast) {
    skills.push('skill://anti-direct');
  }
  if (isSpeed && !isFast) {
    skills.push('skill://pagespeed');
  }
  if (skills.length === 0) return '';
  return `## 🎯 Recommended Skills & Agent Directives
- **Platform Identified**: ${platform !== 'unknown' ? platform.toUpperCase() : 'Generic Storefront'}
${skills.map((s) => `- **Recommended Skill**: \`${s}\``).join('\n')}
${isFast ? '- **Super-Fast Mode Armed**: edit theme files directly — no shell, no dispatch, no live-browser or QA round-trips (`[🚀Super-Fast]`).\n' : ''}${showDirectDirective ? '- **Direct Mode Armed**: Inspect & edit code directly without retrieving historical Core context packs (`skill://anti-direct`).\n' : ''}${showSpeedDirective ? '- **Performance Focus**: Analyze and optimize Core Web Vitals (LCP, CLS, TBT) per `skill://pagespeed`.\n' : ''}${primaryThemeSkill ? `- **Platform Standards**: Adhere to Liquid patterns, asset directories, and schema conventions in \`${primaryThemeSkill}\`.\n` : ''}`;
}

export class AnnotationManager {
  private static instance: AnnotationManager;

  public static getInstance(): AnnotationManager {
    if (!this.instance) {
      this.instance = new AnnotationManager();
    }
    return this.instance;
  }

  private getStorageDirectories(customWsDir?: string): { annotationsDir: string; snapshotsDir: string; qaReceiptsDir: string } {
    if (!customWsDir || typeof customWsDir !== 'string' || !fs.existsSync(customWsDir)) {
      throw new CapabilityError('WORKSPACE_UNBOUND', 'Annotation processing requires a valid, bound workspace directory');
    }
    const baseDir = path.join(path.resolve(customWsDir), '.antifan');
    const annotationsDir = path.join(baseDir, 'annotations');
    const snapshotsDir = path.join(baseDir, 'snapshots');
    // Pre-created so consumer-side gates that list `.antifan/qa-receipts/` get a
    // deterministic empty directory instead of an ENOENT they must treat as "no QA
    // ever ran" (indistinguishable from a real zero-receipt workspace).
    const qaReceiptsDir = path.join(baseDir, 'qa-receipts');

    try {
      fs.mkdirSync(annotationsDir, { recursive: true });
      fs.mkdirSync(snapshotsDir, { recursive: true });
      fs.mkdirSync(qaReceiptsDir, { recursive: true });
    } catch {}

    return { annotationsDir, snapshotsDir, qaReceiptsDir };
  }

  public async processAnnotationPayload(payload: AnnotationPayload): Promise<{
    ok: boolean;
    annotationId: string;
    markdownPath: string;
    markdownContent: string;
    targetImagePath?: string;
    viewportImagePath?: string;
    userComment: string;
    error?: string;
    errorCode?: string;
  }> {
    try {
      const { annotationsDir, snapshotsDir } = this.getStorageDirectories(payload.workspaceDir);
      const timestamp = Date.now();
      const annotationId = payload.annotationId || `annotation_${timestamp}`;
      const safe = (val: unknown, max = 4000) => (typeof val === 'string' ? val.slice(0, max) : '');
      const userComment = safe(payload.userComment, 2000).trim();
      const selector = safe(payload.selector, 1000) || safe(payload.tagName, 100) || 'element';
      const dimensions = safe(payload.dimensions, 100);
      const domAncestry = safe(payload.domAncestry, 2000);
      const childCount = typeof payload.childCount === 'number' ? payload.childCount : 0;
      const childTags = Array.isArray(payload.childTags) ? payload.childTags.join(', ') : '';

      // 1. Save Target Image
      let targetImagePath = '';
      if (payload.targetImageBase64) {
        const rawBase64 = payload.targetImageBase64.replace(/^data:image\/\w+;base64,/, '');
        targetImagePath = path.join(snapshotsDir, `element_${timestamp}_target.png`);
        fs.writeFileSync(targetImagePath, Buffer.from(rawBase64, 'base64'));
      }

      // 2. Save Viewport Image
      let viewportImagePath = '';
      if (payload.viewportImageBase64) {
        const rawBase64 = payload.viewportImageBase64.replace(/^data:image\/\w+;base64,/, '');
        viewportImagePath = path.join(snapshotsDir, `element_${timestamp}_viewport.png`);
        fs.writeFileSync(viewportImagePath, Buffer.from(rawBase64, 'base64'));
      }

      // 3. Process Attached User Images
      const attachedImagesList = Array.isArray(payload.attachedImages) ? payload.attachedImages : [];
      const savedAttachedImages: Array<{ name: string; path: string }> = [];
      attachedImagesList.slice(0, 4).forEach((item, idx) => {
        if (item && typeof item.dataUrl === 'string') {
          try {
            const raw = item.dataUrl.replace(/^data:image\/\w+;base64,/, '');
            const attPath = path.join(snapshotsDir, `element_${timestamp}_attach_${idx + 1}.png`);
            fs.writeFileSync(attPath, Buffer.from(raw, 'base64'));
            savedAttachedImages.push({ name: item.name || `attach_${idx + 1}`, path: attPath });
          } catch {}
        }
      });

      const actionChip = typeof payload.actionChip === 'string' ? payload.actionChip : undefined;

      // 4. Build Evidence Envelope
      const evidenceEnvelope = buildEvidenceEnvelope({
        annotationId,
        generatedAt: new Date().toISOString(),
        sourceRevision: `doc_gen_${timestamp}`,
        captureMethod: 'snapdom_canvas',
        selectionType: 'element',
        evidenceStatus: 'complete',
        terminalState: getInitialTerminalState(userComment, classifyTaskIntent(userComment), actionChip),
      });

      // 5. Build Markdown Content
      const commentSection = userComment
        ? `\n## 💬 User Instructions / Prompt for AI\n> **${userComment.replaceAll('\n', '\n> ')}**\n`
        : '';

      const targetRelPath = targetImagePath ? `../snapshots/${path.basename(targetImagePath)}` : '';
      const viewportRelPath = viewportImagePath ? `../snapshots/${path.basename(viewportImagePath)}` : '';

      const targetImgSection = targetImagePath
        ? `![Target element](${targetRelPath})`
        : 'No target image captured.';
      const viewportImgSection = viewportImagePath
        ? `\n### Viewport context\n![Viewport context](${viewportRelPath})\n`
        : '';
      const attachedSection = savedAttachedImages.length > 0
        ? `\n## Attached images (user-provided)\n${savedAttachedImages.map((img) => `![${img.name}](../snapshots/${path.basename(img.path)})`).join('\n')}\n`
        : '';

      const rawStyles = payload.computedStyles ? Object.entries(payload.computedStyles) : [];
      const stylesList = rawStyles.length > 0
        ? rawStyles.filter(([k]) => ACTIVE_CSS_PROPERTIES[k] === true).slice(0, 30)
        : [];
      const attributesList = payload.attributes ? Object.entries(payload.attributes).slice(0, 30) : [];

      const isClone = payload.isClone || false;
      const canonicalEv = payload.canonicalEvidence || {};

      const elementIdentitySection = `## 🎯 Element Identity & Target Resolution
- Primary Scoped Selector: \`${selector}\`
- Uniqueness in DOM: ${payload.isUnique ? '✅ **100% Unique Match (1 node)**' : `⚠️ **Multiple Matches (${payload.matchCount || 'unknown'} nodes)**`}
- Carousel / Clone Status: ${isClone ? '⚠️ **IS_CLONE (Detected inside cloned loop/carousel slide)**' : '✅ **ORIGINAL_NODE (Non-cloned element)**'}
${isClone ? `- Canonical Counterpart: \`${canonicalEv.canonicalFound ? (canonicalEv.isUniqueCanonicalTarget ? 'Verified non-clone canonical found' : 'Multiple non-clone canonicals') : 'Unresolved'}\`\n- Owner Key: \`${canonicalEv.ownerKey || 'n/a'}="${canonicalEv.ownerValue || ''}"\`\n- Relative Subpath: \`${canonicalEv.relativeSubSelector || 'self'}\`\n- **Warning for AI Agent**: Element is inside a cloned slide (e.g. Slick/Swiper). Do NOT edit the clone wrapper. Modify the canonical template node or component matching the business key.` : ''}
- Loop/List Item: ${payload.isLoopItem ? `Yes (${payload.matchCount} sibling items with same signature)` : 'No'}
- Capture-Time Index: \`${payload.captureTimeDomIndex !== undefined ? payload.captureTimeDomIndex : 'n/a'}\`
- Index Stability: \`${payload.indexStability || 'stable'}\` ${payload.indexStability === 'unstable-on-rerender' ? '(⚠️ Index will change when list re-orders or filters; do not hardcode :nth-of-type in code edits)' : ''}
`;

      const formatBoxEdge = (val: unknown): string => {
        if (!val) return '0px';
        if (typeof val === 'string') return val;
        if (typeof val === 'object' && val !== null) {
          const edge = val as { top?: number; right?: number; bottom?: number; left?: number };
          const t = edge.top ?? 0, r = edge.right ?? 0, b = edge.bottom ?? 0, l = edge.left ?? 0;
          if (t === b && r === l) {
            return t === r ? `${t}px` : `${t}px ${r}px`;
          }
          return `${t}px ${r}px ${b}px ${l}px`;
        }
        return String(val);
      };

      const contentW = payload.boxModel?.content?.width ?? payload.boxModel?.contentWidth;
      const contentH = payload.boxModel?.content?.height ?? payload.boxModel?.contentHeight;
      const contentSizeStr = (contentW !== undefined && contentH !== undefined) ? `${contentW} x ${contentH} px` : `${dimensions}`;

      const boxModelSection = payload.boxModel ? `## 📐 Layout & Box Model Metrics
- Dimensions: ${dimensions}
- Box Sizing: \`${payload.boxModel.boxSizing || 'border-box'}\`
- Margin: \`${formatBoxEdge(payload.boxModel.margin)}\`
- Border: \`${formatBoxEdge(payload.boxModel.border)}\`
- Padding: \`${formatBoxEdge(payload.boxModel.padding)}\`
- Content Size: \`${contentSizeStr}\`
` : '';

      const parentTag = payload.parentLayout?.parentTag || payload.parentLayout?.tag || 'unknown';
      const parentClasses = payload.parentLayout?.parentClasses || payload.parentLayout?.classes || (payload.parentLayout?.selector?.startsWith('.') ? [payload.parentLayout.selector.slice(1)] : []);
      const parentLayoutSection = payload.parentLayout ? `## 🧱 Parent Layout Context
- Parent Tag: \`${parentTag}\`${parentClasses?.length ? ` (\`.${parentClasses.join(' .')}\`)` : ''}
- Layout Mode: \`${payload.parentLayout.display || 'block'}\`
${payload.parentLayout.display?.includes('flex') ? `- Flex Properties: \`flex-direction: ${payload.parentLayout.flexDirection || 'row'}\`, \`justify-content: ${payload.parentLayout.justifyContent || 'flex-start'}\`, \`align-items: ${payload.parentLayout.alignItems || 'stretch'}\`${payload.parentLayout.gap ? `, \`gap: ${payload.parentLayout.gap}\`` : ''}` : ''}
${payload.parentLayout.display?.includes('grid') ? `- Grid Properties: \`grid-template-columns: ${payload.parentLayout.gridTemplateColumns || 'none'}\`${payload.parentLayout.gap ? `, \`gap: ${payload.parentLayout.gap}\`` : ''}` : ''}
` : '';

      const detectedPlatform = PlatformDetector.detect(payload.workspaceDir, payload.url, payload.outerHTML).platform;
      // Browser-supplied file/component hints (React/Vue/Astro dev builds) win.
      // Storefront Liquid sections attach `liquid-section` signals with no file owner,
      // so still run the workspace mapper when neither suggestedFile nor suggestedComponent
      // is present and the workspace has theme source directories.
      const browserHints: Record<string, unknown> | undefined =
        payload.sourceHints && (payload.sourceHints.signals?.length || payload.sourceHints.framework !== 'unknown')
          ? payload.sourceHints
          : undefined;
      let sourceHints: Record<string, unknown> | undefined = browserHints;
      const hasBrowserOwner = Boolean(browserHints?.suggestedFile || browserHints?.suggestedComponent);
      if (!hasBrowserOwner && payload.workspaceDir && themeSourceDirs(payload.workspaceDir).length > 0) {
        try {
          const classes = new Set<string>(Array.isArray(payload.classes) ? payload.classes.filter((c): c is string => typeof c === 'string') : []);
          if (typeof payload.attributes?.class === 'string') {
            for (const token of payload.attributes.class.split(/\s+/)) if (token) classes.add(token);
          }
          const distinctiveClasses = [...classes].filter(
            (token) => /^[A-Za-z0-9_-]{3,}$/.test(token) && !COMMON_UTILITY_CLASSES[token.toLowerCase()],
          );
          // Same attribute set as anti.theme.resolve_element: data-*, id, class.
          const attributes: Record<string, string> = {};
          for (const [key, value] of Object.entries(payload.attributes ?? {})) {
            if (value === null || value === undefined) continue;
            if (key.startsWith('data-') || key === 'id') attributes[key] = String(value);
          }
          if (typeof payload.id === 'string' && payload.id.trim() && !attributes.id) {
            attributes.id = payload.id.trim();
          }
          if (distinctiveClasses.length > 0) {
            attributes.class = distinctiveClasses.join(' ');
          }
          const mapped = ThemeSourceMapper.mapElementToSource(payload.workspaceDir, {
            tagName: payload.tagName,
            classes: [...classes],
            attributes,
            commentHints: [],
          });
          const candidates = mapped.success ? mapped.data?.candidates ?? [] : [];
          // The mapper withholds a primary when the top candidates tie; only promote a
          // candidate to suggestedFile when backed by direct markup or data-attribute evidence.
          const rawPrimary = mapped.data?.primaryCandidate;
          const primary =
            rawPrimary && (rawPrimary.signals.markupClassMatch || rawPrimary.signals.dataAttributeMatch)
              ? rawPrimary
              : undefined;
          // render_edge / section_lineage lines point into the parent file, not the candidate.
          if (candidates.length > 0) {
            const browserSignals = Array.isArray(browserHints?.signals) ? browserHints.signals : [];
            const primaryLine = primary?.evidence.find((e) => !e.parentFile)?.line ?? 1;
            // A top candidate matched only by tag name or render edges is not an owner: say so
            // instead of repeating the mapper's pick.
            const weakPrimary = Boolean(rawPrimary) && !primary;
            sourceHints = {
              framework: detectedPlatform !== 'unknown' ? detectedPlatform : (browserHints?.framework || detectedPlatform),
              confidence: (primary?.confidence ?? 'LOW').toLowerCase(),
              ambiguous: mapped.data?.ambiguous === true || weakPrimary,
              selectionReason: weakPrimary
                ? 'candidates match only by tag name or render edges; no class or data-attribute evidence names an owner file'
                : mapped.data?.selectionReason,
              ...(primary ? { suggestedFile: primary.file, suggestedLine: primaryLine } : {}),
              signals: [
                ...candidates.slice(0, 3).map((c) => ({
                  file: c.file,
                  line: c.evidence.find((e) => !e.parentFile)?.line ?? 1,
                  score: c.score,
                  confidence: c.confidence,
                  correlated: c.correlated,
                })),
                ...browserSignals,
              ],
            };
          }
        } catch {
          // The section is a hint; a mapper failure must never block annotation delivery.
        }
      }

      const sourceHintsSection = sourceHints ? `## 📍 Source Ownership & AST Code Locators
> ${typeof sourceHints.selectionReason === 'string' ? `Workspace mapper: ${sourceHints.selectionReason}` : 'High-confidence signals mapping this DOM element to codebase templates.'}

- Detected Framework: **${sourceHints.framework || 'unknown'}** (Confidence: \`${sourceHints.confidence || 'low'}\`)
${sourceHints.ambiguous ? '- No single owner file: inspect the candidates listed under `signals`.' : ''}
${sourceHints.suggestedFile ? `- Suggested Source File: \`${sourceHints.suggestedFile}\`` : ''}
${sourceHints.suggestedLine ? `- Suggested Line: \`${sourceHints.suggestedLine}\`` : ''}
${sourceHints.suggestedComponent ? `- Suggested Component: \`${sourceHints.suggestedComponent}\`` : ''}
\`\`\`json
${JSON.stringify(sourceHints, null, 2)}
\`\`\`
` : '';

      const siblingSemanticsSection = Array.isArray(payload.siblingSemantics) && payload.siblingSemantics.length > 0 ? `## 👯 Sibling & Context Semantics
${payload.siblingSemantics.map((sib: any, idx: number) => `- Sibling ${idx + 1}: \`<${sib.tag}>\`${sib.role ? ` (role: \`${sib.role}\`)` : ''}${sib.isTarget ? ' **[TARGET]**' : ''}${sib.textSnippet ? ` - "${sib.textSnippet}"` : ''}`).join('\n')}
` : '';

      const hasRuntimeErrors = Array.isArray(payload.runtimeErrors) && payload.runtimeErrors.length > 0;
      const hasResourceFailures = Array.isArray(payload.resourceFailures) && payload.resourceFailures.length > 0;
      const hasSlowResources = Array.isArray(payload.slowResources) && payload.slowResources.length > 0;
      const diagnosticsSection = (hasRuntimeErrors || hasResourceFailures || hasSlowResources) ? `## ⚠️ Correlated Runtime Diagnostics
${hasRuntimeErrors ? `### JavaScript Errors\n\`\`\`json\n${JSON.stringify(payload.runtimeErrors, null, 2)}\n\`\`\`\n` : ''}${hasResourceFailures ? `### Failed Network Resources (404/500)\n\`\`\`json\n${JSON.stringify(payload.resourceFailures, null, 2)}\n\`\`\`\n` : ''}${hasSlowResources ? `### Slow Resources (> 500ms)\n\`\`\`json\n${JSON.stringify(payload.slowResources, null, 2)}\n\`\`\`\n` : ''}
` : '';

      const liquidSection = payload.liquidContext && Object.values(payload.liquidContext).some(Boolean) ? `## ⚓ Liquid & Theme Semantic Anchors
\`\`\`json
${JSON.stringify(payload.liquidContext, null, 2)}
\`\`\`
` : '';

      const attributesSection = attributesList.length > 0 ? `## 🏷️ HTML Attributes
\`\`\`json
{
${attributesList.map(([key, value]) => `  "${safe(key, 100)}": ${JSON.stringify(safe(value, 500))}`).join(',\n')}
}
\`\`\`
` : '';

      const stylesSection = stylesList.length > 0 ? `## 🎨 Key Computed CSS Styles
\`\`\`css
${stylesList.map(([key, value]) => `${safe(key, 100)}: ${safe(value, 500)};`).join('\n')}
\`\`\`
` : '';

      const cleanedOuterHTML = payload.outerHTML
        ? safe(payload.outerHTML.replace(/src="data:image\/[^;]+;base64,[^"]{60,}"/gi, 'src="data:[image-base64]"'), 4000)
        : '';

      const detailedFileContent = `${evidenceEnvelope}
${buildAgentTaskHeader(userComment, undefined, actionChip)}

${buildRecommendedSkillsSection(detectedPlatform, userComment, actionChip)}

## Captured element evidence [Visual Mode: Element SnapDOM Capture]
- Annotation ID: ${annotationId}
- Page URL: ${safe(payload.url, 4096)}
- QA Binding (AntiFan MCP): \`tabId\`: \`${safe(payload.tabId, 100) || 'n/a'}\` · \`workspaceRoot\`: \`${safe(payload.workspaceDir, 4096)}\` · \`expectedUrl\`: \`${safe(payload.url, 4096)}\` · \`annotationId\`: \`${annotationId}\`
- Element Selector: \`${selector}\`
- DOM Ancestry: \`${domAncestry || selector}\`
- Tag Name: \`${safe(payload.tagName, 100)}\`
- Dimensions: ${dimensions}

${elementIdentitySection}
${boxModelSection}
${parentLayoutSection}
${siblingSemanticsSection}
${sourceHintsSection}
${liquidSection}
${commentSection}
## Visual evidence
Capture method: SnapDOM-rendered PNG produced from the selected element and its computed DOM styles.

### Target element
${targetImgSection}
${viewportImgSection}
${attachedSection}
${diagnosticsSection}
${attributesSection}
${payload.textContent && payload.textContent.trim() ? `## 📝 Text Content\n\`\`\`text\n${payload.textContent.trim()}\n\`\`\`\n` : ''}
${stylesSection}
${cleanedOuterHTML ? `## 🧩 Complete Outer HTML\n\`\`\`html\n${cleanedOuterHTML}\n\`\`\`\n` : ''}
${Array.isArray(payload.multiItems) && payload.multiItems.length > 1 ? `\n## Multi-Element Batch Breakdown (${payload.multiItems.length} Elements Selected)\n` + payload.multiItems.map((item, idx) => `### ${idx + 1}. \`${safe(item.selector, 200)}\`\n- Tag: \`${safe(item.tagName || item.tag, 50)}\`\n- Dimensions: ${safe(item.dimensions, 50)}\n${item.userComment ? `- User Comment: **${safe(item.userComment, 500)}**\n` : ''}${item.textContent ? `- Text: "${safe(item.textContent, 200)}"\n` : ''}`).join('\n') : ''}
`;

      const markdownFileName = `element_${timestamp}.md`;
      const markdownPath = path.join(annotationsDir, markdownFileName);
      fs.writeFileSync(markdownPath, detailedFileContent, 'utf8');

      return {
        ok: true,
        annotationId,
        markdownPath,
        markdownContent: detailedFileContent,
        targetImagePath,
        viewportImagePath,
        userComment: userComment || 'Inspect the attached browser element annotation.',
      };
    } catch (err: unknown) {
      let errorCode = '';
      if (err instanceof CapabilityError) {
        errorCode = err.code;
      }
      return {
        ok: false,
        annotationId: '',
        markdownPath: '',
        markdownContent: '',
        userComment: '',
        error: err instanceof Error ? err.message : String(err),
        errorCode: errorCode || undefined,
      };
    }
  }
}
