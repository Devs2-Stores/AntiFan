#!/usr/bin/env node
/**
 * AntiFan P0.1 — Owner CLI for managing durable project <-> shop <-> environment bindings.
 * Reads/writes <configDir>/project-shop-bindings.json atomically.
 * Zero external dependencies so it runs standalone even when AntiFan Desktop is stopped or compiled output is absent.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const PROJECT_ID_RE = /^project-[0-9a-f-]{20,}$/;
const WORKSPACE_ID_RE = /^workspace-[0-9a-f-]{20,}$/;
const SHOP_ID_RE = /^(haravan|sapo|shopify|non-shop):([a-z0-9][a-z0-9._-]{0,252})$/;
const THEME_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const ENVIRONMENTS = new Set(['dev', 'staging', 'production']);
const WRITE_POLICIES = new Set(['read-only', 'dev-write', 'prod-approval-required']);
const BINDINGS_FILE = 'project-shop-bindings.json';
const CAPSULES_FILE = 'workspace-capsules.json';

function resolveConfigDir(explicitDir) {
  if (explicitDir && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  if (process.env.ANTIFAN_CONFIG_DIR && process.env.ANTIFAN_CONFIG_DIR.trim()) {
    return path.resolve(process.env.ANTIFAN_CONFIG_DIR.trim());
  }
  if (process.env.ANTIFAN_DATA_ROOT && process.env.ANTIFAN_DATA_ROOT.trim()) {
    return path.join(path.resolve(process.env.ANTIFAN_DATA_ROOT.trim()), 'config');
  }
  const candidates = [
    path.join('E:', 'Work', '.antifan-data', 'config'),
    path.join('E:\\', 'Work', '.antifan-data', 'config'),
    path.join('E:', '.antifan-data', 'config'),
    path.join('D:', 'Work', '.antifan-data', 'config'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return path.resolve(dir);
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'AntiFan', 'data', 'config');
}

function parseCsvList(value, lowercase = false) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const seen = new Set();
  const out = [];
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const item = lowercase ? trimmed.toLowerCase() : trimmed;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function effectiveEnvironment(binding) {
  return binding?.environment === 'dev' || binding?.environment === 'staging'
    ? binding.environment
    : 'production';
}

function readBindingsFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { version: 1, projects: {}, updatedAt: Date.now() };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const projects = parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)
    ? parsed.projects
    : {};
  return {
    version: 1,
    projects: { ...projects },
    updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
  };
}

function readCapsuleHints(configDir) {
  const capsulesPath = path.join(configDir, CAPSULES_FILE);
  const hints = new Map();
  if (!fs.existsSync(capsulesPath)) return hints;
  try {
    const raw = JSON.parse(fs.readFileSync(capsulesPath, 'utf8'));
    if (!Array.isArray(raw?.capsules)) return hints;
    for (const c of raw.capsules) {
      if (typeof c?.projectId === 'string' && PROJECT_ID_RE.test(c.projectId)) {
        hints.set(c.projectId, {
          name: typeof c.name === 'string' ? c.name : '',
          workspaceId: typeof c.workspaceId === 'string' ? c.workspaceId : '',
          workspacePath: typeof c.workspacePath === 'string' ? c.workspacePath : '',
        });
      }
    }
  } catch {}
  return hints;
}

function writeBindingsFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const body = JSON.stringify({ version: 1, projects: data.projects, updatedAt: Date.now() }, null, 2);
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx);
      flags[key] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    if (key === 'json' || key === 'help') {
      flags[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    flags[key] = next;
    i++;
  }
  return { command: positional[0] || 'list', flags };
}

function printHelp() {
  console.log(`Usage:
  node scripts/antifan-project-binding.mjs list [--project <projectId>] [--config-dir <dir>] [--json]
  node scripts/antifan-project-binding.mjs show --project <projectId> [--config-dir <dir>] [--json]
  node scripts/antifan-project-binding.mjs set --project <projectId> --shop <haravan|sapo|shopify|non-shop>:<domain> [options]
  node scripts/antifan-project-binding.mjs remove --project <projectId> --shop <shopId> [--config-dir <dir>] [--json]

Options for set:
  --env <dev|staging|production>      Optional; omitted => effective 'production' (writes require approval)
  --workspace <workspaceId>           Optional workspace-... ID
  --domains <d1,d2,...>               Comma-separated storefrontDomains
  --admin-origins <u1,u2,...>         Comma-separated adminOrigins
  --live-theme <themeId>              Live production theme ID
  --draft-themes <t1,t2,...>          Comma-separated draft theme IDs
  --sheets <id1,id2,...>              Comma-separated allowed Google Sheet IDs
  --external-domains <d1,d2,...>      Comma-separated allowedExternalDomains
  --write-policy <read-only|dev-write|prod-approval-required>
  --config-dir <dir>                  Override config dir (default: ANTIFAN_CONFIG_DIR or ANTIFAN_DATA_ROOT/config)
  --json                              Output machine-readable JSON`);
}

function main() {
  const { command, flags } = parseArgs(process.argv);
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }
  const configDir = resolveConfigDir(flags['config-dir']);
  const bindingsPath = path.join(configDir, BINDINGS_FILE);
  const store = readBindingsFile(bindingsPath);

  if (command === 'list') {
    const hints = readCapsuleHints(configDir);
    if (flags.project) {
      if (!PROJECT_ID_RE.test(String(flags.project))) {
        throw new Error(`Invalid projectId: ${flags.project}`);
      }
      const list = (store.projects[flags.project] || []).map((b) => ({
        ...b,
        effectiveEnvironment: effectiveEnvironment(b),
      }));
      if (flags.json) {
        console.log(JSON.stringify({ configDir, filePath: bindingsPath, projectId: flags.project, bindings: list }, null, 2));
        return;
      }
      console.log(`Project ${flags.project} (${hints.get(flags.project)?.name || 'unknown'}) — ${list.length} binding(s) [${bindingsPath}]:`);
      for (const b of list) {
        console.log(`  - ${b.shopId} (platform=${b.platform}, env=${b.environment ?? 'unset'} -> effective=${b.effectiveEnvironment})`);
      }
      return;
    }

    const out = {};
    for (const [projectId, list] of Object.entries(store.projects)) {
      out[projectId] = (Array.isArray(list) ? list : []).map((b) => ({
        ...b,
        effectiveEnvironment: effectiveEnvironment(b),
      }));
    }
    if (flags.json) {
      console.log(JSON.stringify({ configDir, filePath: bindingsPath, projects: out }, null, 2));
      return;
    }
    const ids = Object.keys(out);
    console.log(`Shop bindings (${ids.length} project(s)) [${bindingsPath}]:`);
    for (const projectId of ids) {
      const hint = hints.get(projectId);
      console.log(`  ${projectId}${hint?.name ? ` (${hint.name})` : ''}:`);
      for (const b of out[projectId]) {
        console.log(`    - ${b.shopId} (env=${b.environment ?? 'unset'} -> effective=${b.effectiveEnvironment})`);
      }
    }
    return;
  }

  if (command === 'show') {
    const projectId = String(flags.project || '').trim();
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`--project <project-...> is required and must be a valid project ID (got '${projectId}')`);
    }
    const list = (store.projects[projectId] || []).map((b) => ({
      ...b,
      effectiveEnvironment: effectiveEnvironment(b),
    }));
    if (flags.json) {
      console.log(JSON.stringify({ configDir, filePath: bindingsPath, projectId, bindings: list }, null, 2));
      return;
    }
    console.log(`Project ${projectId} (${list.length} binding(s)):`);
    console.log(JSON.stringify(list, null, 2));
    return;
  }

  if (command === 'set') {
    const projectId = String(flags.project || '').trim();
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`--project <project-...> is required and must be a valid project ID (got '${projectId}')`);
    }
    const shopRaw = String(flags.shop || '').trim().toLowerCase();
    const shopMatch = SHOP_ID_RE.exec(shopRaw);
    if (!shopMatch) {
      throw new Error(`--shop must match <haravan|sapo|shopify|non-shop>:<domain-or-slug> (got '${flags.shop || ''}')`);
    }
    const platform = shopMatch[1];
    const shopId = `${platform}:${shopMatch[2]}`;

    let environment;
    if (flags.env !== undefined) {
      const envNorm = String(flags.env).trim().toLowerCase();
      if (!ENVIRONMENTS.has(envNorm)) {
        throw new Error(`--env must be one of dev|staging|production (got '${flags.env}')`);
      }
      environment = envNorm;
    }

    let workspaceId;
    if (flags.workspace !== undefined) {
      const ws = String(flags.workspace).trim();
      if (!WORKSPACE_ID_RE.test(ws)) {
        throw new Error(`--workspace must be a valid workspace-... ID (got '${flags.workspace}')`);
      }
      workspaceId = ws;
    }

    let liveThemeId;
    if (flags['live-theme'] !== undefined) {
      const tid = String(flags['live-theme']).trim();
      if (!THEME_ID_RE.test(tid)) {
        throw new Error(`--live-theme must match /^[0-9A-Za-z_-]{1,64}$/ (got '${flags['live-theme']}')`);
      }
      liveThemeId = tid;
    }

    let draftThemeIds;
    if (flags['draft-themes'] !== undefined) {
      draftThemeIds = parseCsvList(String(flags['draft-themes']), false);
      if (draftThemeIds) {
        for (const tid of draftThemeIds) {
          if (!THEME_ID_RE.test(tid)) {
            throw new Error(`Invalid draft theme id '${tid}'`);
          }
        }
      }
    }

    let writePolicy;
    if (flags['write-policy'] !== undefined) {
      const wp = String(flags['write-policy']).trim();
      if (!WRITE_POLICIES.has(wp)) {
        throw new Error(`--write-policy must be one of read-only|dev-write|prod-approval-required (got '${flags['write-policy']}')`);
      }
      writePolicy = wp;
    }

    const storefrontDomains = parseCsvList(flags.domains, true);
    const adminOrigins = parseCsvList(flags['admin-origins'], false);
    const allowedSheetIds = parseCsvList(flags.sheets, false);
    const allowedExternalDomains = parseCsvList(flags['external-domains'], true);

    const binding = {
      shopId,
      platform,
      ...(environment ? { environment } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(storefrontDomains ? { storefrontDomains } : {}),
      ...(adminOrigins ? { adminOrigins } : {}),
      ...(liveThemeId ? { liveThemeId } : {}),
      ...(draftThemeIds ? { draftThemeIds } : {}),
      ...(allowedSheetIds ? { allowedSheetIds } : {}),
      ...(allowedExternalDomains ? { allowedExternalDomains } : {}),
      ...(writePolicy ? { writePolicy } : {}),
      updatedAt: Date.now(),
      updatedBy: 'owner',
    };

    const existing = Array.isArray(store.projects[projectId]) ? store.projects[projectId] : [];
    store.projects[projectId] = [...existing.filter((b) => b?.shopId !== shopId), binding];
    writeBindingsFile(bindingsPath, store);

    const effEnv = effectiveEnvironment(binding);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, filePath: bindingsPath, projectId, binding, effectiveEnvironment: effEnv }, null, 2));
      return;
    }
    console.log(`Saved binding for ${projectId}: ${shopId} -> ${bindingsPath}`);
    console.log(`  platform=${platform} environment=${binding.environment ?? 'unset'} effectiveEnvironment=${effEnv}`);
    if (!binding.environment) {
      console.log('  NOTE: environment omitted; treated as production (writes require owner approval).');
    }
    return;
  }

  if (command === 'remove') {
    const projectId = String(flags.project || '').trim();
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`--project <project-...> is required (got '${projectId}')`);
    }
    const shopRaw = String(flags.shop || '').trim().toLowerCase();
    const shopMatch = SHOP_ID_RE.exec(shopRaw);
    if (!shopMatch) {
      throw new Error(`--shop <shopId> is required (got '${flags.shop || ''}')`);
    }
    const shopId = `${shopMatch[1]}:${shopMatch[2]}`;
    const existing = Array.isArray(store.projects[projectId]) ? store.projects[projectId] : [];
    const next = existing.filter((b) => b?.shopId !== shopId);
    const removed = next.length !== existing.length;
    if (next.length === 0) delete store.projects[projectId];
    else store.projects[projectId] = next;
    writeBindingsFile(bindingsPath, store);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, removed, filePath: bindingsPath, projectId, shopId }, null, 2));
      return;
    }
    console.log(removed ? `Removed ${shopId} from ${projectId}` : `Binding ${shopId} not present on ${projectId}`);
    return;
  }

  throw new Error(`Unknown command '${command}'. Use --help for usage.`);
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
