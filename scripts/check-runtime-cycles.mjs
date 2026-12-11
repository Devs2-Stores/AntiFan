#!/usr/bin/env node
/**
 * Runtime DAG-cycle gate for src/main and packages/site-clone/src.
 *
 * Parses TypeScript ASTs via the TypeScript compiler API so type-only imports
 * (`import type ...`, `import { type X } ...`, `export type ...`,
 * `export { type X } ...`) are excluded with 100% syntactic accuracy.
 *
 * Builds the directed runtime module dependency graph and runs Tarjan's
 * Strongly Connected Components (SCC) algorithm. Exits with code 1 if any SCC
 * has size >= 2 (or if a self-import exists).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SCAN_ROOTS = [
  path.join(ROOT, 'src', 'main'),
  path.join(ROOT, 'packages', 'site-clone', 'src'),
];

function toRelPosix(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.compiled' || entry.name === 'dist') {
        continue;
      }
      walkTsFiles(full, out);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.mts') || entry.name.endsWith('.cts')) &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.d.mts') &&
      !entry.name.endsWith('.d.cts')
    ) {
      out.push(path.resolve(full));
    }
  }
  return out;
}

function resolveRelativeTsTarget(fromAbs, specifier, fileSet) {
  if (!specifier.startsWith('.')) return null;
  const fromDir = path.dirname(fromAbs);
  const rawTarget = path.resolve(fromDir, specifier);

  const candidates = [];
  if (rawTarget.endsWith('.js')) {
    const base = rawTarget.slice(0, -3);
    candidates.push(`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'));
  } else if (rawTarget.endsWith('.mjs')) {
    const base = rawTarget.slice(0, -4);
    candidates.push(`${base}.mts`, `${base}.ts`);
  } else if (rawTarget.endsWith('.cjs')) {
    const base = rawTarget.slice(0, -4);
    candidates.push(`${base}.cts`, `${base}.ts`);
  } else if (rawTarget.endsWith('.ts') || rawTarget.endsWith('.mts') || rawTarget.endsWith('.cts')) {
    candidates.push(rawTarget);
  } else {
    candidates.push(
      `${rawTarget}.ts`,
      `${rawTarget}.mts`,
      `${rawTarget}.cts`,
      path.join(rawTarget, 'index.ts'),
      path.join(rawTarget, 'index.mts'),
    );
  }

  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (fileSet.has(normalized)) return normalized;
  }
  return null;
}

function extractRuntimeSpecifiers(filePath, sourceText) {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );

  const specifiers = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const clause = stmt.importClause;
      if (!clause) {
        // Side-effect import: `import './foo.js'`
        specifiers.push(stmt.moduleSpecifier.text);
        continue;
      }
      if (clause.isTypeOnly) continue;

      const hasDefault = Boolean(clause.name);
      const bindings = clause.namedBindings;
      if (!hasDefault && bindings && ts.isNamedImports(bindings)) {
        const hasRuntimeNamed = bindings.elements.some((el) => !el.isTypeOnly);
        if (!hasRuntimeNamed) continue;
      }
      specifiers.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        const hasRuntimeNamed = clause.elements.some((el) => !el.isTypeOnly);
        if (!hasRuntimeNamed) continue;
      }
      specifiers.push(stmt.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (
        ts.isExternalModuleReference(stmt.moduleReference) &&
        ts.isStringLiteral(stmt.moduleReference.expression)
      ) {
        specifiers.push(stmt.moduleReference.expression.text);
      }
    }
  }

  if (sourceText.includes('require(') || sourceText.includes('require (')) {
    function visitForRequire(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        specifiers.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visitForRequire);
    }
    visitForRequire(sourceFile);
  }

  return specifiers;
}

function findStronglyConnectedComponents(nodes, adjacency) {
  let index = 0;
  const indices = new Map();
  const lowlinks = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlinks.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = adjacency.get(v) ?? [];
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlinks.set(v, Math.min(lowlinks.get(v), lowlinks.get(w)));
      } else if (onStack.has(w)) {
        lowlinks.set(v, Math.min(lowlinks.get(v), indices.get(w)));
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      sccs.push(component);
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}

async function main() {
  const startedAt = performance.now();
  const scanRoots = DEFAULT_SCAN_ROOTS;

  const files = [];
  for (const dir of scanRoots) {
    walkTsFiles(dir, files);
  }
  files.sort((a, b) => toRelPosix(a).localeCompare(toRelPosix(b)));

  const fileSet = new Set(files);
  const contents = new Array(files.length);
  const READ_CONCURRENCY = 32;
  let nextIdx = 0;
  const reader = async () => {
    while (nextIdx < files.length) {
      const idx = nextIdx++;
      contents[idx] = await fs.promises.readFile(files[idx], 'utf8');
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, reader),
  );

  const adjacency = new Map();
  let edgeCount = 0;

  for (let i = 0; i < files.length; i++) {
    const absPath = files[i];
    const content = contents[i];
    const specifiers = extractRuntimeSpecifiers(absPath, content);
    const targets = new Set();
    for (const spec of specifiers) {
      const target = resolveRelativeTsTarget(absPath, spec, fileSet);
      if (target) targets.add(target);
    }
    const sortedTargets = Array.from(targets).sort((a, b) =>
      toRelPosix(a).localeCompare(toRelPosix(b)),
    );
    adjacency.set(absPath, sortedTargets);
    edgeCount += sortedTargets.length;
  }

  const sccs = findStronglyConnectedComponents(files, adjacency);
  const cycles = [];

  for (const comp of sccs) {
    if (comp.length >= 2) {
      comp.sort((a, b) => toRelPosix(a).localeCompare(toRelPosix(b)));
      cycles.push(comp);
    } else if (comp.length === 1) {
      const only = comp[0];
      if ((adjacency.get(only) ?? []).includes(only)) {
        cycles.push(comp);
      }
    }
  }

  cycles.sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    return toRelPosix(a[0]).localeCompare(toRelPosix(b[0]));
  });

  const elapsedMs = Math.round(performance.now() - startedAt);

  if (cycles.length === 0) {
    console.log(
      `[check-runtime-cycles] OK: 0 runtime cycles across ${files.length} files (${edgeCount} runtime edges) in ${elapsedMs} ms`,
    );
    return 0;
  }

  console.error(
    `[check-runtime-cycles] FAIL: found ${cycles.length} runtime cycle SCC(s) across ${files.length} files (${edgeCount} runtime edges) in ${elapsedMs} ms:\n`,
  );

  cycles.forEach((comp, idx) => {
    const compSet = new Set(comp);
    console.error(`  Cycle #${idx + 1} (SCC size=${comp.length}):`);
    for (const node of comp) {
      const internalTargets = (adjacency.get(node) ?? [])
        .filter((t) => compSet.has(t))
        .map(toRelPosix);
      console.error(`    - ${toRelPosix(node)}`);
      for (const target of internalTargets) {
        console.error(`        -> ${target}`);
      }
    }
    console.error('');
  });

  return 1;
}

process.exitCode = await main();
