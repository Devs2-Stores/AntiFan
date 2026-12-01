import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BUNDLE_BYTES = 1024 * 1024;
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgRoot, '..', '..');
const entry = path.join(pkgRoot, 'src', 'worker.ts');
const outFile = path.join(pkgRoot, 'worker.mjs');
const checkOnly = process.argv.includes('--check');

const forbidElectronPlugin = {
  name: 'forbid-electron',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, (args) => ({
      errors: [{ text: `Forbidden electron import in plugin worker: ${args.importer}` }],
    }));
  },
};

const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  legalComments: 'none',
  logLevel: 'silent',
  absWorkingDir: repoRoot,
  external: ['bufferutil', 'utf-8-validate', 'electron'],
  plugins: [forbidElectronPlugin],
  banner: {
    js: 'import { createRequire as __antifanCreateRequire } from "node:module"; const require = __antifanCreateRequire(import.meta.url);',
  },
});

const bundledText = result.outputFiles?.[0]?.text ?? '';
if (!bundledText) {
  throw new Error('esbuild produced empty output');
}

const byteLength = Buffer.byteLength(bundledText, 'utf8');
if (byteLength >= MAX_BUNDLE_BYTES) {
  throw new Error(
    `worker.mjs size (${byteLength} bytes) must be strictly less than 1 MiB (${MAX_BUNDLE_BYTES} bytes)`,
  );
}

if (checkOnly) {
  const normalizeEol = (text) => text.replace(/\r\n/g, '\n');
  const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  if (normalizeEol(existing) !== normalizeEol(bundledText)) {
    console.error('worker.mjs is out of date with src/worker.ts');
    process.exit(1);
  }
  console.log(`worker.mjs is up to date (${byteLength} bytes)`);
} else {
  fs.writeFileSync(outFile, bundledText, 'utf8');
  console.log(`Built ${outFile} (${byteLength} bytes)`);
}
