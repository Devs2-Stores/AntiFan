// The only unattended executor. Read data, not instructions: no shell, model,
// network, arbitrary output path, overwrite, or writes into the source workspace.
import fs from 'node:fs';
import path from 'node:path';
import { digest, localBytes } from './autonomy-host.mjs';

function prepare(workspace, plan) {
  const { action, file, before, after, expected } = plan;
  const fields = { inspect: [], compare: ['expected'], verify: ['expected'], stage: ['before', 'after'] };
  if (!Object.hasOwn(fields, action) || typeof action !== 'string' ||
      Object.keys(plan).some(k => !['action', 'file', ...fields[action]].includes(k))) throw new Error('Unknown action or argument');
  if (typeof file !== 'string' || file.length > 512 || !/\.(?:[cm]?[jt]sx?|css|liquid|bwt|html|md|txt|json)$/i.test(file) ||
      file.split('/').some(part => !/^[\w-][\w. -]*$/.test(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) ||
      /(?:secret|credentials?|password|private[-_]key|token|auth[.])/i.test(file)) throw new Error('Unsafe input path');
  const root = fs.realpathSync.native(workspace);
  const source = path.join(root, file);
  if (fs.realpathSync.native(source) !== source || fs.lstatSync(source).nlink !== 1) throw new Error('Indirect input path');
  const input = localBytes(source);
  const inputDigest = digest(input);
  let output = input;
  if (action === 'stage') {
    if (typeof before !== 'string' || !before || typeof after !== 'string' || before === after ||
        before.length + after.length > 65_536) throw new Error('Expected a bounded literal change');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    const at = text.indexOf(before);
    if (at < 0 || at !== text.lastIndexOf(before)) throw new Error('Change must match exactly once');
    output = Buffer.from(text.slice(0, at) + after + text.slice(at + before.length));
    if (!output.length || output.length > 1_048_576) throw new Error('Invalid staged output size');
  } else if (action !== 'inspect' && (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))) {
    throw new Error('Expected SHA-256 required');
  }
  const resourceId = digest(source);
  const targetDigest = digest(JSON.stringify([resourceId, action, before, after, expected]));
  const outputDigest = output === input ? inputDigest : digest(output);
  return { target: { action, resourceId, targetDigest, inputDigest, outputDigest }, output };
}

// Offline planning: only the digests go in the signed shift, never file contents.
export function describeAction(workspace, plan) {
  return prepare(workspace, plan).target;
}

// Caller holds the case lock and has durably recorded intent. Never retry this
// operation on missing acknowledgement, even if the result file is missing.
export function performAction(workspace, plan, approved, jobDir, n, readOnly) {
  if (readOnly !== false && plan.action === 'stage') throw new Error('Read-only owner');
  const { target, output } = prepare(workspace, plan);
  if (Object.entries(target).some(([key, value]) => approved[key] !== value)) throw new Error('Approved input or operation changed');
  const staged = plan.action === 'stage';
  const productPath = staged ? `isolated-r${n}.txt` : plan.file;
  if (staged) {
    if (!Number.isSafeInteger(n) || n < 1 || fs.realpathSync.native(jobDir) !== path.resolve(jobDir)) throw new Error('Invalid staging path');
    const relative = path.relative(fs.realpathSync.native(workspace), jobDir);
    if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') throw new Error('Staging inside the workspace is forbidden');
    const file = path.join(jobDir, productPath);
    fs.writeFileSync(file, output, { flag: 'wx', mode: 0o600, flush: true });
    if (digest(localBytes(file)) !== target.outputDigest) throw new Error('Staged file did not round-trip');
  }
  return { productPath, actualDigest: target.outputDigest, bytes: output.length,
    matched: plan.expected === undefined || plan.expected === target.outputDigest };
}
