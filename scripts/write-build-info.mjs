#!/usr/bin/env node
// Stamps the compiled build so the running window can show which build it is: the version label in the
// Terminal Manager header reads `.compiled/build-info.json`, which only `npm run compile` writes.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function gitShortHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 }).trim();
  } catch {
    return null;
  }
}

const info = {
  version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
  builtAt: new Date().toISOString(),
  commit: gitShortHead(),
};
const target = path.join(root, '.compiled', 'build-info.json');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
console.log(`[build-info] ${info.version}${info.commit ? ` (${info.commit})` : ''} built ${info.builtAt}`);
