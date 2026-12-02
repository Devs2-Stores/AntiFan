#!/usr/bin/env node
/**
 * AntiFan Local Automation Runner — CLI entrypoint.
 * Delegates to the compiled TypeScript implementation in `.compiled/src/main/automation/cli.js`.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const compiledCliPath = path.join(repoRoot, '.compiled', 'src', 'main', 'automation', 'cli.js');

if (!fs.existsSync(compiledCliPath)) {
  process.stderr.write(
    `AntiFan automation CLI is not compiled yet (missing ${compiledCliPath}).\n` +
      'Run `npx tsc -p ./` (or `npm run compile`) in the AntiFan repo first.\n',
  );
  process.exit(2);
}

const { runCli } = require(compiledCliPath);

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exitCode = 1;
  });
