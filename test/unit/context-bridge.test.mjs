// context-bridge.test.mjs — behavioral tests for .omp/hooks/pre/antifan-core-bridge.ts
//
// Asserts observable behavior only: messages returned, blocks issued, events
// recorded. No wiring/source-text assertions. The hook is exercised through a
// mock pi (ExtensionAPI-shaped) plus the REAL scripts/antifan-core.cjs CLI
// against a throwaway SUPER_CORE_DB.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_PATH = path.join(REPO, '.omp', 'hooks', 'pre', 'antifan-core-bridge.ts');
// The OMP runtime (Bun) loads .ts hooks as ESM. Node's type-stripping honors the
// repo's "type": "commonjs" and would treat this .ts as CJS, so the test imports
// an .mts copy — same source bytes, forced ESM.
const HOOK_MTS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hook-')), 'antifan-core-bridge.mts');
fs.copyFileSync(HOOK_PATH, HOOK_MTS);
const { default: bridgeHook } = await import(pathToFileURL(HOOK_MTS).href);

// The suite asserts Core pack seeding, which the anti-direct policy suppresses by
// design (anti-direct-policy.test.mjs owns that behavior). The ambient process that
// runs the suite may itself be an anti-direct session, and the policy travels in the
// environment: without this reset the whole suite skips its packs and reports failure
// for a policy it never asked for. A test that wants the policy sets it explicitly.
for (const k of ['ANTIFAN_ANTI_DIRECT', 'ANTIFAN_ANTI_DIRECT_ORIGIN']) delete process.env[k];


// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const ENV_KEYS = [
	'ANTIFAN_CORE_PLATFORM',
	'SUPER_CORE_DB',
	'ANTIFAN_CORE_CLI',
	'ANTIFAN_CORE_BRIDGE_LOG',
	'ANTIFAN_CORE_TIMEOUT_MS',
	'ANTIFAN_PROJECT_ROOT',
	'ANTIFAN_CORE_PACK_LIMIT',
	'ANTIFAN_CORE_BRIDGE_GATE',
	'ANTIFAN_ANTI_DIRECT',
	'ANTIFAN_ANTI_DIRECT_ORIGIN',
	'ANTIFAN_CORE_MIN_SCORE',
	'ANTIFAN_CORE_EXCLUDE_DIRS',
	'ANTIFAN_CORE_MIN_COVERAGE',
	'ANTIFAN_CORE_INJECT_KINDS',
	'ANTIFAN_CORE_MIN_INJECT_CLAIMS',
	'ANTIFAN_CORE_PACK_COOLDOWN_MS',
];

// The hook's 4 s default deadline keeps a live session fast; a test that spawns the real Core CLI
// on a loaded machine can pass it and read as "core unavailable". Tests that exercise the deadline
// set ANTIFAN_CORE_TIMEOUT_MS themselves; every other test gets the hook's 30 s ceiling.
const TEST_CORE_TIMEOUT_MS = '30000';

async function withEnv(overrides, fn) {
	const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
	const effective = { ANTIFAN_CORE_TIMEOUT_MS: TEST_CORE_TIMEOUT_MS, ...overrides };
	for (const [k, v] of Object.entries(effective)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

function makePi() {
	const handlers = new Map();
	const sent = [];
	const entries = [];
	const logs = [];
	const pi = {
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		sendMessage: (m) => sent.push(m),
		appendEntry: (customType, data) => entries.push({ customType, data }),
		logger: {
			info: (m) => logs.push(['info', m]),
			warn: (m) => logs.push(['warn', m]),
			error: (m) => logs.push(['error', m]),
		},
	};
	// Mimics ExtensionRunner.emitBeforeAgentStart: collects result.message.
	const emitBeforeAgentStart = async (prompt, ctx = {}) => {
		const messages = [];
		for (const h of handlers.get('before_agent_start') ?? []) {
			const r = await h({ type: 'before_agent_start', prompt }, ctx);
			if (r?.message) messages.push(r.message);
		}
		return messages;
	};
	const emit = async (event, payload = {}, ctx = {}) => {
		const results = [];
		for (const h of handlers.get(event) ?? []) {
			results.push(await h({ type: event, ...payload }, ctx));
		}
		return results;
	};
	return { pi, handlers, sent, entries, logs, emit, emitBeforeAgentStart };
}

function tmpDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeStubCli(dir, body) {
	const p = path.join(dir, 'stub-cli.cjs');
	fs.writeFileSync(p, body, 'utf8');
	return p;
}

const EXIT2_STUB = `console.error(JSON.stringify({available:false,reason:'super-core unavailable: stub exit 2'})); process.exit(2);`;
const SLEEP_STUB = `setTimeout(() => {}, 60000);`;

function readJsonl(file) {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// R2 — discovery trap: factories directly under .omp/hooks/ are NOT discovered
// ---------------------------------------------------------------------------

test('hook discovery scans only pre/ and post/ subdirectories', () => {
	const root = tmpDir('hook-discovery-');
	fs.mkdirSync(path.join(root, '.omp', 'hooks', 'pre'), { recursive: true });
	fs.mkdirSync(path.join(root, '.omp', 'hooks', 'post'), { recursive: true });
	fs.writeFileSync(path.join(root, '.omp', 'hooks', 'misplaced.ts'), 'export default function(){}');
	fs.writeFileSync(path.join(root, '.omp', 'hooks', 'pre', 'found.ts'), 'export default function(){}');
	fs.writeFileSync(path.join(root, '.omp', 'hooks', 'post', 'found.js'), 'export default function(){}');
	fs.writeFileSync(path.join(root, '.omp', 'hooks', 'pre', 'not-a-hook.txt'), 'x');

	// Replica of the native scan: <root>/.omp/hooks/{pre,post}/*.{ts,js}, files only.
	const discovered = [];
	for (const type of ['pre', 'post']) {
		const dir = path.join(root, '.omp', 'hooks', type);
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith('.') || !entry.isFile()) continue;
			if (!/\.(ts|js)$/.test(entry.name)) continue;
			discovered.push(path.join(dir, entry.name));
		}
	}

	assert.equal(discovered.length, 2);
	assert.ok(discovered.some((p) => p.endsWith(path.join('pre', 'found.ts'))));
	assert.ok(discovered.some((p) => p.endsWith(path.join('post', 'found.js'))));
	assert.ok(!discovered.some((p) => p.includes('misplaced')), 'direct child of hooks/ must not be discovered');
});

test('bridge hook is placed inside .omp/hooks/pre/ where discovery scans', () => {
	assert.ok(fs.existsSync(HOOK_PATH), 'hook file must exist at .omp/hooks/pre/antifan-core-bridge.ts');
	assert.equal(typeof bridgeHook, 'function', 'hook module must default-export a factory');
});

// ---------------------------------------------------------------------------
// CLI discovery: `help` is the surface an agent reads instead of this file.
// ---------------------------------------------------------------------------

test('antifan-core help prints every dispatched command and an unknown command prints the same list', () => {
	const cli = path.join(REPO, 'scripts', 'antifan-core.cjs');
	const help = spawnSync(process.execPath, [cli, 'help'], { cwd: REPO, encoding: 'utf8' });
	assert.equal(help.status, 0, help.stderr);
	for (const name of ['help', 'pack', 'health', 'outcome', 'task-runs', 'pack-v2']) {
		assert.match(help.stdout, new RegExp(`^ {2}${name} {2,}\\S`, 'm'), `${name} is listed with its arg shape`);
	}
	const listed = [...help.stdout.matchAll(/^ {2}([a-z0-9-]+) {2,}/gm)].map((m) => m[1]).filter((name) => name !== 'help');
	const dispatched = [...fs.readFileSync(cli, 'utf8').matchAll(/case '([a-z0-9-]+)'/g)].map((m) => m[1]);
	assert.deepEqual(listed.sort(), [...new Set(dispatched)].sort(), 'the published list and the dispatch switch cannot drift');

	const unknown = spawnSync(process.execPath, [cli, 'no-such-command'], { cwd: REPO, encoding: 'utf8' });
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /unknown command: no-such-command/);
	assert.match(unknown.stdout, /^ {2}pack {2,}/m, 'the command list still prints');
});

// ---------------------------------------------------------------------------
// R3/R7 — Core available: exactly one pack message with identity + scope
// ---------------------------------------------------------------------------

test('core available: before_agent_start returns one pack message with identity', async () => {
	const dir = tmpDir('core-bridge-ok-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const messages = await h.emitBeforeAgentStart('audit the haravan theme sections', ctx);
		assert.equal(messages.length, 1, 'exactly one message seeded');
		const msg = messages[0];
		assert.equal(msg.customType, 'antifan-core-bridge');
		assert.equal(msg.details.kind, 'core-context-pack');
		assert.match(msg.details.packId, /^pack-/);
		assert.equal(msg.details.projectRoot, REPO, 'project identity resolves to repo root, not blind cwd');
		assert.equal(msg.details.permissionScope, 'eligible-content-only');
		assert.ok(typeof msg.details.taskHash === 'string' && msg.details.taskHash.length > 0);
		assert.ok(msg.content.includes(msg.details.packId), 'pack id visible in message content');
		assert.equal(h.sent.length, 0, 'pack is returned, not sent out-of-band');

		// Identical prompt: no second spawn, no second message.
		const again = await h.emitBeforeAgentStart('audit the haravan theme sections', ctx);
		assert.equal(again.length, 0, 'identical prompt does not re-seed');

		const seeded = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SEEDED');
		assert.equal(seeded.length, 1);
		assert.equal(seeded[0].data.packId, msg.details.packId);
	});
});

test('a 100K-char prompt reaches the CLI through stdin and returns a pack, not a spawn failure', async () => {
	const dir = tmpDir('core-bridge-long-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const prompt = `audit the haravan theme sections ${'lorem ipsum dolor sit amet '.repeat(4000)}`;
		assert.ok(prompt.length > 100_000);
		const messages = await h.emitBeforeAgentStart(prompt, { cwd: REPO });
		assert.equal(messages.length, 1, 'exactly one message seeded');
		assert.equal(messages[0].details.kind, 'core-context-pack', `got ${messages[0].details.event ?? ''} ${messages[0].details.reason ?? ''}`);
		assert.ok(!h.entries.some((e) => e.data?.event === 'BRIDGE_CONTEXT_FAILED'), 'no BRIDGE_CONTEXT_FAILED');
	});
});

test('pack diagnostics surface store debt in the banner and shutdown telemetry', async () => {
	const dir = tmpDir('core-bridge-diag-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		// Seed real pending debt through the real CLI — diagnostics must read the
		// same store the pack was built from, not a fixture row.
		const seeded = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'antifan-core.cjs'), 'outcome', JSON.stringify({ task: 'haravan settings fix', outcome: 'worked', platform: 'haravan' })], {
			cwd: REPO,
			env: { ...process.env, SUPER_CORE_DB: db },
			encoding: 'utf8',
		});
		assert.equal(seeded.status, 0, seeded.stderr);

		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('audit the haravan theme sections', { cwd: REPO });
		assert.equal(messages.length, 1);
		const msg = messages[0];
		assert.ok(msg.content.includes('[Core Health:'), 'unhealthy store surfaces a banner');
		assert.ok(msg.content.includes('PENDING candidate'), 'banner names the adjudication debt');
		assert.ok(msg.content.includes('core.adjudicate'), 'banner names the human-authority path');
		const body = JSON.parse(msg.content.slice(msg.content.indexOf('\n{') + 1));
		assert.equal(body.diagnostics.pendingCount, 1);
		assert.equal(body.diagnostics.healthy, false);

		// Shutdown telemetry carries the surfaced candidate IDs for triage.
		await h.emit('session_shutdown');
		const shutdown = h.entries.find((e) => e.data?.event === 'BRIDGE_SESSION_SHUTDOWN');
		assert.ok(shutdown, 'shutdown event recorded');
		assert.equal(shutdown.data.pendingCandidates.length, 1, 'surfaced candidate ID lands in the triage trail');
	});
});

test('healthy store stays silent: pack carries diagnostics but no banner', async () => {
	const dir = tmpDir('core-bridge-healthy-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('audit the haravan theme sections', { cwd: REPO });
		assert.equal(messages.length, 1);
		const msg = messages[0];
		assert.ok(!msg.content.includes('[Core Health:'), 'healthy store renders no hygiene banner');
		const body = JSON.parse(msg.content.slice(msg.content.indexOf('\n{') + 1));
		assert.equal(body.diagnostics.healthy, true, 'diagnostics still ride the pack');
	});
});

test('project root resolves by walking up from a subdirectory cwd', async () => {
	const dir = tmpDir('core-bridge-subdir-');
	await withEnv({ SUPER_CORE_DB: path.join(dir, 'core.db'), ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('task from nested dir', { cwd: path.join(REPO, 'scripts') });
		assert.equal(messages.length, 1);
		assert.equal(messages[0].details.projectRoot, REPO);
	});
});

// ---------------------------------------------------------------------------
// R7 — the pack is scoped to the caller's own project
// ---------------------------------------------------------------------------

/**
 * The store ranks the caller's own project first, and the bridge must pass its
 * resolved project root so that ranking can act: an unscoped pack leads with
 * whichever claim carries the strongest evidence store-wide, which is how a task
 * in this repo receives answers about a different codebase.
 */
test('core available: the pack leads with the caller project claims', async () => {
	const dir = tmpDir('core-bridge-scope-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	const reports = path.join(dir, 'reports');
	// The caller project unit is the last two components of this checkout (apps\AntiFan in the main
	// tree, <workspace>\<worktree> in a linked worktree), so the store resolves the caller's cwd to it
	// wherever the checkout lives.
	const callerRel = path.join(path.basename(path.dirname(REPO)), path.basename(REPO));
	const ledger = (entryId, relPath) => ({
		entryId,
		relPath,
		path: `E:\\Work\\${relPath}`,
		size: 1,
		mtime: '2026-01-01T00:00:00Z',
		sha256: entryId,
		disposition: 'ANALYZED_WITH_CLAIMS',
		observedAt: '2026-01-01T00:00:00Z',
	});
	const writeUnit = (unitId, ledgerLine, claims) => {
		const ud = path.join(reports, 'units', unitId);
		fs.mkdirSync(ud, { recursive: true });
		fs.writeFileSync(path.join(ud, 'content-ledger.jsonl'), `${JSON.stringify(ledgerLine)}\n`);
		fs.writeFileSync(path.join(ud, 'claims.jsonl'), `${claims.map((c) => JSON.stringify(c)).join('\n')}\n`);
	};
	fs.mkdirSync(reports, { recursive: true });
	fs.writeFileSync(
		path.join(reports, 'project-register.json'),
		JSON.stringify({
			runId: 'bridge-scope',
			units: [
				{ unitId: 'u-anti', rootId: 'work-root', relPath: callerRel, kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: ['manifest:package.json'] },
				{ unitId: 'u-har', rootId: 'work-root', relPath: 'themes\\har', kind: 'package', disposition: 'ELIGIBLE', parentId: null, markers: ['theme-project'] },
			],
		}),
	);
	fs.writeFileSync(path.join(reports, 'skills-register.json'), JSON.stringify({ skills: [] }));
	writeUnit('u-anti', ledger('e-anti', `${callerRel}\\src\\main\\browser\\native-tab-host.ts`), [
		{
			claimId: 'c-anti',
			unitId: 'u-anti',
			statement: 'canvas fill override keeps the tab background opaque',
			kind: 'CODE',
			status: 'OBSERVED',
			extractorVersion: 't',
			evidenceRefs: [{ entryId: 'e-anti', revision: 'e-anti', path: `${callerRel}\\src\\main\\browser\\native-tab-host.ts`, anchor: 'fill' }],
		},
	]);
	// Same terms as the in-scope claim, stronger evidence and state, other project.
	writeUnit('u-har', ledger('e-har', 'themes\\har\\assets\\core.css'), [
		{
			claimId: 'c-har',
			unitId: 'u-har',
			statement: 'canvas fill override for the unrelated theme grid',
			kind: 'CODE',
			status: 'PROMOTED',
			extractorVersion: 't',
			evidenceRefs: [
				{ entryId: 'e-har', revision: 'e-har', path: 'themes\\har\\assets\\core.css', anchor: 'a' },
				{ entryId: 'e-har', revision: 'e-har', path: 'themes\\har\\assets\\core.css', anchor: 'b' },
				{ entryId: 'e-har', revision: 'e-har', path: 'themes\\har\\assets\\core.css', anchor: 'c' },
			],
		},
	]);
	const cli = path.join(REPO, 'scripts', 'antifan-core.cjs');
	const imported = spawnSync(process.execPath, [cli, 'import', reports], {
		env: { ...process.env, SUPER_CORE_DB: db, ANTIFAN_PROJECT_ROOT: undefined },
		encoding: 'utf8',
	});
	assert.equal(imported.status, 0, `fixture import must succeed: ${imported.stderr}`);

	// This test is about ranking order, not injection policy: its fixture has two claims of
	// kind CODE, which the default allow-list and minimum would not inject.
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined, ANTIFAN_CORE_INJECT_KINDS: '*', ANTIFAN_CORE_MIN_INJECT_CLAIMS: '1' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('canvas fill override', { cwd: REPO });
		assert.equal(messages.length, 1, 'exactly one pack message');
		const content = messages[0].content;
		const inScope = content.indexOf('keeps the tab background opaque');
		const otherProject = content.indexOf('unrelated theme grid');
		assert.ok(inScope >= 0, 'the in-scope claim is in the pack');
		assert.ok(otherProject >= 0, 'the other-project claim is still visible, not filtered away');
		assert.ok(
			inScope < otherProject,
			'the caller project claim leads the pack even though the other project claim carries stronger evidence',
		);
		assert.equal(messages[0].details.claimCount, 2);
	});
});

// ---------------------------------------------------------------------------
// R5 — fail-open: exit-2 CLI, missing CLI, and timeout all continue the session
// ---------------------------------------------------------------------------

test('core unavailable (CLI exit 2): session continues, exactly one BRIDGE_CONTEXT_FAILED', async () => {
	const dir = tmpDir('core-bridge-down-');
	const stub = writeStubCli(dir, EXIT2_STUB);
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ ANTIFAN_CORE_CLI: stub, ANTIFAN_CORE_BRIDGE_LOG: log, SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const first = await h.emitBeforeAgentStart('first prompt', ctx);
		assert.equal(first.length, 1, 'failure label delivered inline once');
		assert.equal(first[0].details.event, 'BRIDGE_CONTEXT_FAILED');
		assert.match(first[0].content, /BRIDGE_CONTEXT_FAILED/);
		assert.match(first[0].content, /stub exit 2/);

		// Later prompts: session continues silently — no second event, no throw.
		const second = await h.emitBeforeAgentStart('second prompt', ctx);
		assert.equal(second.length, 0, 'no duplicate failure message');

		const failed = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_FAILED');
		assert.equal(failed.length, 1, 'exactly one BRIDGE_CONTEXT_FAILED session entry');
		const fileEvents = readJsonl(log).filter((r) => r.event === 'BRIDGE_CONTEXT_FAILED');
		assert.equal(fileEvents.length, 1, 'exactly one BRIDGE_CONTEXT_FAILED in JSONL evidence');
	});
});

test('core unavailable (CLI missing): fail-open with one event', async () => {
	const dir = tmpDir('core-bridge-missing-');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ ANTIFAN_CORE_CLI: path.join(dir, 'no-such-cli.cjs'), ANTIFAN_CORE_BRIDGE_LOG: log, SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('prompt', { cwd: REPO });
		assert.equal(messages.length, 1);
		assert.equal(messages[0].details.event, 'BRIDGE_CONTEXT_FAILED');
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_FAILED').length, 1);
	});
});

test('core timeout: hard spawn timeout fires and session continues', async () => {
	const dir = tmpDir('core-bridge-timeout-');
	const stub = writeStubCli(dir, SLEEP_STUB);
	const log = path.join(dir, 'events.jsonl');
	await withEnv(
		{ ANTIFAN_CORE_CLI: stub, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_TIMEOUT_MS: '300', SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined },
		async () => {
			const h = makePi();
			bridgeHook(h.pi);
			const started = Date.now();
			const messages = await h.emitBeforeAgentStart('prompt', { cwd: REPO });
			const elapsed = Date.now() - started;
			assert.ok(elapsed < 5000, `handler must not wait forever (took ${elapsed}ms)`);
			assert.equal(messages.length, 1);
			assert.equal(messages[0].details.event, 'BRIDGE_CONTEXT_FAILED');
			assert.match(messages[0].details.reason, /timeout/i);
		},
	);
});

/** A CLI that appends every invocation's command and JSON args to `calls`, then answers `reply`. */
function recordingStub(dir, reply) {
	const calls = path.join(dir, 'calls.jsonl');
	const stub = writeStubCli(
		dir,
		`const raw = process.argv[3] === '-' ? require('node:fs').readFileSync(0, 'utf8') : process.argv[3];\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cmd: process.argv[2], args: JSON.parse(raw || '{}') }) + '\\n');\n${reply}`,
	);
	return { stub, calls: () => readJsonl(calls) };
}

const EMPTY_PACK_STUB = `console.log(JSON.stringify({ packId: 'pack-empty', claims: [], conflicts: [], unknowns: [], release: null, diagnostics: null }));`;

test('after a failed pack call the next prompts do not call Core again until the cooldown ends', async () => {
	const dir = tmpDir('core-bridge-cooldown-');
	const rec = recordingStub(dir, EXIT2_STUB);
	await withEnv({ ANTIFAN_CORE_CLI: rec.stub, ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined, ANTIFAN_CORE_PACK_COOLDOWN_MS: '600000' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		const first = await h.emitBeforeAgentStart('first prompt', ctx);
		assert.equal(first.length, 1, 'the one failure label');
		assert.equal(rec.calls().filter((c) => c.cmd === 'pack').length, 1);

		const second = await h.emitBeforeAgentStart('second prompt', ctx);
		const third = await h.emitBeforeAgentStart('third prompt', ctx);
		assert.equal(second.length + third.length, 0, 'fail open: no message, no throw');
		assert.equal(rec.calls().filter((c) => c.cmd === 'pack').length, 1, 'the cooldown spared Core the repeat calls');
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_FAILED').length, 1);
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED').length, 2, 'each skipped prompt is on the record');

		// A new session starts clean.
		await h.emit('session_start');
		await h.emitBeforeAgentStart('fourth prompt', ctx);
		assert.equal(rec.calls().filter((c) => c.cmd === 'pack').length, 2);
	});
});

test('a short cooldown lets the next prompt retry and a recovered Core is used', async () => {
	const dir = tmpDir('core-bridge-cooldown-short-');
	const flag = path.join(dir, 'up');
	const calls = path.join(dir, 'calls.jsonl');
	const stub = writeStubCli(
		dir,
		`const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(calls)}, process.argv[2] + '\\n');\n` +
			`if (!fs.existsSync(${JSON.stringify(flag)})) { console.error(JSON.stringify({available:false,reason:'down'})); process.exit(2); }\n${EMPTY_PACK_STUB}`,
	);
	await withEnv({ ANTIFAN_CORE_CLI: stub, ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined, ANTIFAN_CORE_PACK_COOLDOWN_MS: '1' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		assert.equal((await h.emitBeforeAgentStart('first prompt', ctx)).length, 1);
		fs.writeFileSync(flag, '');
		await new Promise((resolve) => setTimeout(resolve, 20));
		const second = await h.emitBeforeAgentStart('second prompt', ctx);
		assert.equal(second.length, 1);
		assert.equal(second[0].details.kind, 'core-context-pack');
	});
});

test('the pack request carries the score floor and the excluded source directories', async () => {
	const dir = tmpDir('core-bridge-pack-args-');
	const rec = recordingStub(dir, EMPTY_PACK_STUB);
	const base = { ANTIFAN_CORE_CLI: rec.stub, ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined };
	const packArgs = () => rec.calls().filter((c) => c.cmd === 'pack').at(-1).args;

	await withEnv({ ...base, ANTIFAN_CORE_MIN_SCORE: undefined, ANTIFAN_CORE_EXCLUDE_DIRS: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		await h.emitBeforeAgentStart('default args prompt', { cwd: REPO });
		assert.equal(packArgs().minScore, 0.35, 'the default floor is the measured 0.35, not 0');
		assert.equal(packArgs().limit, 45, 'Core is asked for three times the injected size so the filters do not starve the pack');
		assert.deepEqual(packArgs().excludeSourceDirs, ['scratch', 'plans']);
	});
	await withEnv({ ...base, ANTIFAN_CORE_MIN_SCORE: '0.3', ANTIFAN_CORE_EXCLUDE_DIRS: 'scratch, drafts' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		await h.emitBeforeAgentStart('env args prompt', { cwd: REPO });
		assert.equal(packArgs().minScore, 0.3);
		assert.deepEqual(packArgs().excludeSourceDirs, ['scratch', 'drafts']);
	});
	await withEnv({ ...base, ANTIFAN_CORE_MIN_SCORE: 'not-a-number', ANTIFAN_CORE_EXCLUDE_DIRS: '' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		await h.emitBeforeAgentStart('invalid env prompt', { cwd: REPO });
		assert.equal(packArgs().minScore, 0.35, 'an unparseable floor falls back to the default, not to no floor');
		assert.deepEqual(packArgs().excludeSourceDirs, [], 'an empty list turns the exclusion off');
	});
});

test('an empty pack is a pack, not a BRIDGE_CONTEXT_FAILED', async () => {
	const dir = tmpDir('core-bridge-empty-pack-');
	const rec = recordingStub(dir, EMPTY_PACK_STUB);
	await withEnv({ ANTIFAN_CORE_CLI: rec.stub, ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined, ANTIFAN_CORE_MIN_SCORE: '1' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('a prompt with no strong claims', { cwd: REPO });
		assert.equal(messages.length, 1);
		assert.equal(messages[0].details.kind, 'core-context-pack');
		assert.equal(messages[0].details.claimCount, 0);
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_FAILED').length, 0);
		// Same task again: the empty pack is kept, Core is not asked twice.
		await h.emitBeforeAgentStart('a prompt with no strong claims', { cwd: REPO });
		assert.equal(rec.calls().filter((c) => c.cmd === 'pack').length, 1);
	});
});

// ---------------------------------------------------------------------------
// Relevance filtering of the injected pack
// ---------------------------------------------------------------------------

/** A stub CLI whose `pack` answers the given claims (each gets a claimId when none is set). */
function packStub(dir, claims, extra = {}) {
	const withIds = claims.map((c, i) => ({ claimId: `c${i}`, confidence: 0.8, contextPlatform: null, ...c }));
	return recordingStub(
		dir,
		`console.log(JSON.stringify(${JSON.stringify({ packId: 'pack-filter', claims: withIds, conflicts: [], unknowns: [], release: null, diagnostics: null, ...extra })}));`,
	);
}

const FILTER_ENV = (rec, dir) => ({
	ANTIFAN_CORE_CLI: rec.stub,
	ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'),
	SUPER_CORE_DB: undefined,
	ANTIFAN_PROJECT_ROOT: undefined,
	ANTIFAN_CORE_MIN_SCORE: undefined,
	ANTIFAN_CORE_MIN_COVERAGE: undefined,
	ANTIFAN_CORE_INJECT_KINDS: undefined,
	ANTIFAN_CORE_MIN_INJECT_CLAIMS: undefined,
});

const rule = (statement, score, coverage = 2, kind = 'RULE') => ({ kind, statement, score, coverage });
const injectedClaims = (message) => JSON.parse(message.content.slice(message.content.indexOf('{'))).claims;
const eventsOf = (h, name) => h.entries.filter((e) => e.data?.event === name).map((e) => e.data);

test('a pack whose claims all sit under the score floor injects nothing and records why', async () => {
	const dir = tmpDir('core-bridge-floor-');
	const rec = packStub(dir, [rule('weak one', 0.2), rule('weak two', 0.25), rule('weak three', 0.3), rule('weak four', 0.1)]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('a prompt that matches only weak claims', { cwd: REPO });
		assert.equal(messages.length, 0, 'no pack message');
		assert.equal(eventsOf(h, 'BRIDGE_CONTEXT_SEEDED').length, 0);
		const skipped = eventsOf(h, 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 1);
		assert.match(skipped[0].reason, /^below relevance floor/);
		assert.equal(skipped[0].claimCount, 0);
		assert.equal(skipped[0].candidateCount, 4);
		assert.equal(skipped[0].topScore, null, 'no survivor, so no surviving top score');
		assert.equal(skipped[0].topCandidateScore, 0.3);
		assert.deepEqual(skipped[0].dropped, { kind: 0, score: 4, coverage: 0, duplicate: 0 });
		// Same prompt again: the verdict is kept, Core is not asked twice, no second event.
		await h.emitBeforeAgentStart('a prompt that matches only weak claims', { cwd: REPO });
		assert.equal(rec.calls().filter((c) => c.cmd === 'pack').length, 1);
		assert.equal(eventsOf(h, 'BRIDGE_CONTEXT_SKIPPED').length, 1);
	});
});

test('an unrelated prompt gets no haravan-tagged or low-coverage generic claims', async () => {
	const dir = tmpDir('core-bridge-offtopic-');
	const rec = packStub(dir, [
		{ ...rule('fix_patterns library procedure', 0.48, 3), contextPlatform: 'haravan' },
		{ ...rule('workspaceRoot must be confined', 0.46, 3), contextPlatform: 'haravan' },
		{ ...rule('obscura panic best practice', 0.51, 2), contextPlatform: 'haravan' },
		rule('skill antifan-theme domain procedure', 0.47, 2),
		rule('another generic skill rule', 0.52, 2),
		rule('third generic rule', 0.5, 2),
	]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('Audit luôn giúp tôi toàn bộ các skill tôi hiện có, trừ các skill ak', { cwd: REPO });
		assert.equal(messages.length, 0, 'nothing injected');
		const skipped = eventsOf(h, 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 1);
		assert.equal(skipped[0].claimCount, 0);
	});
	// The same claims are kept when the prompt names the platform and is short.
	const dir2 = tmpDir('core-bridge-ontopic-');
	const rec2 = packStub(dir2, [
		{ ...rule('fix_patterns library procedure', 0.48, 2), contextPlatform: 'haravan' },
		{ ...rule('workspaceRoot must be confined', 0.46, 2), contextPlatform: 'haravan' },
		{ ...rule('obscura panic best practice', 0.51, 2), contextPlatform: 'haravan' },
	]);
	await withEnv(FILTER_ENV(rec2, dir2), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('fix haravan settings schema', { cwd: REPO });
		assert.equal(messages.length, 1);
		assert.equal(injectedClaims(messages[0]).length, 3);
	});
});

// The live pack that slipped through: every claim tagged haravan, coverage 1, generic
// commit-subject fixes, in a repo (AntiFan) that is not a theme workspace.
const liveHaravanPack = () => [
	{ ...rule('fix: fix(canary): stop the aggregate report claiming a live session provenance', 0.45, 2, 'BUGFIX'), contextPlatform: 'haravan' },
	{ ...rule('fix pattern: fix(guard): completely open forbidden tool lists', 0.44, 2, 'FIX_PATTERN'), contextPlatform: 'haravan' },
	{ ...rule('principle: check regression paths before committing', 0.53, 1, 'PRINCIPLE'), contextPlatform: 'haravan' },
	{ ...rule('Gate 2 - choose the workflow before acting', 0.53, 1), contextPlatform: 'haravan' },
	{ ...rule('fix: fix(verification): aggregate top-level cardinality', 0.42, 1, 'BUGFIX'), contextPlatform: 'haravan' },
	{ ...rule('fix pattern: fix(verification): aggregate top-level cardinality', 0.42, 1, 'FIX_PATTERN'), contextPlatform: 'haravan' },
	rule('4. Execution Workflow: read any referenced evidence diagnostics', 0.57, 1),
	rule('4. Execution Workflow: can the defect be fixed in allowedFiles', 0.55, 1),
];

test('short fix prompts in the AntiFan repo inject no haravan-tagged or commit-subject claims, even with ANTIFAN_CORE_PLATFORM=haravan', async () => {
	for (const prompt of ['Vậy fix đi', 'Các lỗi fix xong hết chưa?']) {
		const dir = tmpDir('core-bridge-livepack-');
		const rec = packStub(dir, liveHaravanPack());
		await withEnv({ ...FILTER_ENV(rec, dir), ANTIFAN_CORE_PLATFORM: 'haravan' }, async () => {
			const h = makePi();
			bridgeHook(h.pi);
			const messages = await h.emitBeforeAgentStart(prompt, { cwd: REPO });
			assert.equal(messages.length, 0, `nothing injected for ${JSON.stringify(prompt)}`);
			const skipped = eventsOf(h, 'BRIDGE_CONTEXT_SKIPPED');
			assert.equal(skipped.length, 1);
			assert.ok(skipped[0].claimCount <= 2, 'only the two generic untagged rules may survive');
			assert.ok(skipped[0].dropped.platform >= 2, 'haravan-tagged claims that clear the coverage floor are dropped by the platform gate');
		});
	}
});

test('a theme workspace that declares haravan still gets haravan claims, and a prompt naming haravan injects them in the AntiFan repo', async () => {
	const themeDir = tmpDir('core-bridge-theme-');
	fs.mkdirSync(path.join(themeDir, 'config'), { recursive: true });
	fs.writeFileSync(path.join(themeDir, 'config', 'settings_schema.json'), '[]');
	const claims = [
		{ ...rule('settings schema rule one', 0.5, 1), contextPlatform: 'haravan' },
		{ ...rule('settings schema rule two', 0.5, 1), contextPlatform: 'haravan' },
		{ ...rule('settings schema rule three', 0.5, 1), contextPlatform: 'haravan' },
	];
	const dir = tmpDir('core-bridge-themecwd-');
	const rec = packStub(dir, claims);
	await withEnv({ ...FILTER_ENV(rec, dir), ANTIFAN_CORE_PLATFORM: 'haravan', ANTIFAN_PROJECT_ROOT: themeDir }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('Vậy fix đi', { cwd: themeDir });
		assert.equal(messages.length, 1);
		assert.equal(injectedClaims(messages[0]).length, 3);
	});
	const dir2 = tmpDir('core-bridge-haravan-prompt-');
	const rec2 = packStub(dir2, claims);
	await withEnv(FILTER_ENV(rec2, dir2), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('fix haravan', { cwd: REPO });
		assert.equal(messages.length, 1);
		assert.equal(injectedClaims(messages[0]).length, 3);
	});
});

test('only allow-listed kinds are injected; PURPOSE and TOOLING claims are dropped', async () => {
	const dir = tmpDir('core-bridge-kinds-');
	const rec = packStub(dir, [
		rule('readme intro of the project', 0.6, 2, 'PURPOSE'),
		rule('never rewrite the lock file by hand', 0.55),
		rule('scripts: build, test, lint', 0.58, 2, 'TOOLING'),
		rule('prefer the repo helper over a new one', 0.5, 2, 'PRINCIPLE'),
		rule('retry once after a stale read', 0.45, 1, 'WORKAROUND'),
		rule('unit classified as archetype', 0.52, 2, 'ARCHETYPE'),
	]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('kinds prompt', { cwd: REPO });
		assert.equal(messages.length, 1);
		const claims = injectedClaims(messages[0]);
		assert.deepEqual(claims.map((c) => c.kind), ['RULE', 'PRINCIPLE', 'WORKAROUND']);
		assert.equal(messages[0].details.claimCount, 3);
		const seeded = eventsOf(h, 'BRIDGE_CONTEXT_SEEDED');
		assert.equal(seeded.length, 1);
		assert.deepEqual(seeded[0].dropped, { kind: 3, score: 0, coverage: 0, duplicate: 0 });
		assert.deepEqual(seeded[0].kinds, { RULE: 1, PRINCIPLE: 1, WORKAROUND: 1 });
		assert.equal(seeded[0].candidateCount, 6);
	});
});

test('statements equal after normalisation render once and the higher score is kept', async () => {
	const dir = tmpDir('core-bridge-dedupe-');
	const rec = packStub(dir, [
		{ ...rule('**Never** push to `main` directly.', 0.5), claimId: 'low' },
		rule('another independent rule', 0.48),
		{ ...rule('- "never push to main directly"', 0.62), claimId: 'high' },
		rule('a third independent rule', 0.47),
	]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('dedupe prompt', { cwd: REPO });
		const claims = injectedClaims(messages[0]);
		assert.equal(claims.length, 3);
		const same = claims.filter((c) => /never.*push/i.test(c.statement));
		assert.equal(same.length, 1, 'the two spellings render once');
		assert.equal(same[0].claimId, 'high');
		assert.equal(same[0].score, 0.62);
		assert.equal(claims[0].claimId, 'high', 'the survivor keeps the position of the first copy');
		assert.equal(eventsOf(h, 'BRIDGE_CONTEXT_SEEDED')[0].dropped.duplicate, 1);
	});
});

test('fewer than three surviving claims inject nothing, three or more inject', async () => {
	const dir = tmpDir('core-bridge-thin-');
	const rec = packStub(dir, [rule('first strong rule', 0.6), rule('second strong rule', 0.55), rule('a feature note', 0.7, 2, 'FEATURE')]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('thin pack prompt', { cwd: REPO });
		assert.equal(messages.length, 0, 'two survivors of three is below the minimum');
		const skipped = eventsOf(h, 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 1);
		assert.equal(skipped[0].claimCount, 2);
		assert.equal(skipped[0].topScore, 0.6);
		assert.equal(skipped[0].dropped.kind, 1);
	});
	await withEnv({ ...FILTER_ENV(rec, dir), ANTIFAN_CORE_MIN_INJECT_CLAIMS: '2' }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('thin pack prompt, lower minimum', { cwd: REPO });
		assert.equal(messages.length, 1, 'the minimum is overridable');
		assert.equal(injectedClaims(messages[0]).length, 2);
	});
});

test('after a thin-pack skip the compaction note does not claim an injected pack', async () => {
	const dir = tmpDir('core-bridge-skip-compact-');
	const rec = packStub(dir, [rule('only one strong rule', 0.6)]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		const messages = await h.emitBeforeAgentStart('skip then compact', ctx);
		assert.equal(messages.length, 0);
		const results = await h.emit('session.compacting', { sessionId: 's1', messages: [] }, ctx);
		const result = results.find(Boolean);
		assert.equal(result.preserveData.packId, null, 'no injected pack identity is preserved');
		assert.equal(result.preserveData.coreRelease, null);
		assert.doesNotMatch(result.context.join('\n'), /was injected at agent start/);
		assert.match(result.context.join('\n'), /skipped/);
		// The same prompt does not ask Core again.
		await h.emitBeforeAgentStart('skip then compact', ctx);
		assert.equal(rec.calls().filter((c) => c.cmd === 'pack').length, 1);
	});
});

test('the seeded event and each rendered claim carry the score, coverage and the dropped counts', async () => {
	const dir = tmpDir('core-bridge-event-');
	const rec = packStub(dir, [
		rule('strong rule alpha', 0.614),
		rule('rule beta', 0.5, 3),
		rule('rule gamma', 0.4, 1, 'PRINCIPLE'),
		rule('floor victim', 0.2),
		rule('coverage victim', 0.6, 0),
		rule('kind victim', 0.6, 2, 'DECISION'),
	]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('event prompt', { cwd: REPO });
		const claims = injectedClaims(messages[0]);
		assert.deepEqual(claims.map((c) => [c.score, c.coverage]), [[0.61, 2], [0.5, 3], [0.4, 1]]);
		const seeded = eventsOf(h, 'BRIDGE_CONTEXT_SEEDED')[0];
		assert.equal(seeded.claimCount, 3);
		assert.equal(seeded.candidateCount, 6);
		assert.equal(seeded.topScore, 0.61);
		assert.deepEqual(seeded.kinds, { RULE: 2, PRINCIPLE: 1 });
		assert.deepEqual(seeded.dropped, { kind: 1, score: 1, coverage: 1, duplicate: 0 });
		const fileSeeded = readJsonl(path.join(dir, 'events.jsonl')).find((r) => r.event === 'BRIDGE_CONTEXT_SEEDED');
		assert.equal(fileSeeded.topScore, 0.61, 'the log file carries the same measurement');
	});
});

test('environment overrides change the floor, the coverage floor and the kind list', async () => {
	const dir = tmpDir('core-bridge-overrides-');
	const claims = [
		rule('rule one', 0.45, 1),
		rule('rule two', 0.5, 2),
		rule('decision note', 0.5, 2, 'DECISION'),
		rule('rule three', 0.3, 2),
		rule('rule four', 0.55, 1),
	];
	const rec = packStub(dir, claims);
	const run = async (overrides, prompt) => {
		let result;
		await withEnv({ ...FILTER_ENV(rec, dir), ...overrides }, async () => {
			const h = makePi();
			bridgeHook(h.pi);
			const messages = await h.emitBeforeAgentStart(prompt, { cwd: REPO });
			result = { messages, h };
		});
		return result;
	};

	const base = await run({}, 'override base');
	assert.deepEqual(injectedClaims(base.messages[0]).map((c) => c.statement), ['rule one', 'rule two', 'rule four'], 'default: 0.3 under the floor, DECISION not allowed');

	const noFloor = await run({ ANTIFAN_CORE_MIN_SCORE: '0' }, 'override no floor');
	assert.equal(injectedClaims(noFloor.messages[0]).length, 4, 'MIN_SCORE=0 keeps the weak rule');

	const highFloor = await run({ ANTIFAN_CORE_MIN_SCORE: '0.5' }, 'override high floor');
	assert.equal(highFloor.messages.length, 0, 'two claims reach 0.5, below the minimum');
	assert.equal(eventsOf(highFloor.h, 'BRIDGE_CONTEXT_SKIPPED')[0].dropped.score, 2);

	const coverage = await run({ ANTIFAN_CORE_MIN_COVERAGE: '2' }, 'override coverage');
	assert.equal(coverage.messages.length, 0, 'only one rule matches two terms and clears the floor');
	assert.equal(eventsOf(coverage.h, 'BRIDGE_CONTEXT_SKIPPED')[0].dropped.coverage, 2);

	const kinds = await run({ ANTIFAN_CORE_INJECT_KINDS: 'decision, rule' }, 'override kinds');
	assert.equal(injectedClaims(kinds.messages[0]).length, 4, 'a listed kind (any case) is injected');

	const every = await run({ ANTIFAN_CORE_INJECT_KINDS: '' }, 'override all kinds');
	assert.equal(injectedClaims(every.messages[0]).some((c) => c.kind === 'DECISION'), true, 'an empty list injects every kind');

	const always = await run({ ANTIFAN_CORE_MIN_SCORE: '0.9', ANTIFAN_CORE_MIN_INJECT_CLAIMS: '0' }, 'override always inject');
	assert.equal(always.messages.length, 1, 'a minimum of 0 injects even an empty survivor list');
	assert.equal(injectedClaims(always.messages[0]).length, 0);
});

test('a claim without score or coverage is not judged on them', async () => {
	const dir = tmpDir('core-bridge-unscored-');
	const rec = packStub(dir, [{ kind: 'RULE', statement: 'unscored one' }, { kind: 'RULE', statement: 'unscored two' }, { kind: 'RULE', statement: 'unscored three' }]);
	await withEnv(FILTER_ENV(rec, dir), async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('unscored prompt', { cwd: REPO });
		assert.equal(messages.length, 1);
		const claims = injectedClaims(messages[0]);
		assert.equal(claims.length, 3);
		assert.equal(claims[0].score, null);
		assert.equal(eventsOf(h, 'BRIDGE_CONTEXT_SEEDED')[0].topScore, null);
	});
});

// ---------------------------------------------------------------------------
// R4 — pack identity survives compaction
// ---------------------------------------------------------------------------

test('session.compacting preserves packId, coreRelease, taskHash', async () => {
	const dir = tmpDir('core-bridge-compact-');
	await withEnv({ SUPER_CORE_DB: path.join(dir, 'core.db'), ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		const messages = await h.emitBeforeAgentStart('compaction survival task', ctx);
		const packId = messages[0].details.packId;
		const taskHash = messages[0].details.taskHash;

		const results = await h.emit('session.compacting', { sessionId: 's1', messages: [] }, ctx);
		const preserve = results.map((r) => r?.preserveData).find(Boolean);
		assert.ok(preserve, 'preserveData returned');
		assert.equal(preserve.packId, packId, 'packId invariant across compaction');
		assert.equal(preserve.taskHash, taskHash);
		assert.ok('coreRelease' in preserve, 'coreRelease key present even when null');
		assert.equal(preserve.permissionScope, 'eligible-content-only');
	});
});

test('session.compacting records unavailable state when no pack was seeded', async () => {
	const dir = tmpDir('core-bridge-compact-down-');
	const stub = writeStubCli(dir, EXIT2_STUB);
	await withEnv({ ANTIFAN_CORE_CLI: stub, ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		await h.emitBeforeAgentStart('prompt', { cwd: REPO });
		const results = await h.emit('session.compacting', { sessionId: 's1', messages: [] }, { cwd: REPO });
		const preserve = results.map((r) => r?.preserveData).find(Boolean);
		assert.equal(preserve.packId, null);
		assert.equal(preserve.coreStatus, 'unavailable');
		assert.ok(preserve.unavailableReason);
	});
});

// ---------------------------------------------------------------------------
// R3 — context budget: stale/duplicate pack injections are stripped
// ---------------------------------------------------------------------------

function packMessage(packId, kind = 'core-context-pack') {
	return {
		role: 'custom',
		customType: 'antifan-core-bridge',
		content: `pack ${packId}`,
		display: true,
		details: { kind, packId },
		timestamp: 1,
	};
}

test('context handler drops stale and duplicate pack messages, keeps current once', async () => {
	const dir = tmpDir('core-bridge-budget-');
	await withEnv({ SUPER_CORE_DB: path.join(dir, 'core.db'), ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		const messages = await h.emitBeforeAgentStart('budget task', ctx);
		const currentId = messages[0].details.packId;

		const conversation = [
			packMessage('pack-stale-old'),
			{ role: 'user', content: 'hello', timestamp: 1 },
			packMessage(currentId),
			packMessage(currentId), // duplicate of current
			{ role: 'custom', customType: 'antifan-core-bridge', content: 'failure label', display: true, details: { kind: 'bridge_context_failed' }, timestamp: 2 },
		];
		const results = await h.emit('context', { messages: conversation }, ctx);
		const out = results.map((r) => r?.messages).find(Boolean);
		assert.ok(out, 'context handler returns filtered messages');

		const bridgeMsgs = out.filter((m) => m.customType === 'antifan-core-bridge');
		const packs = bridgeMsgs.filter((m) => m.details?.kind === 'core-context-pack');
		assert.equal(packs.length, 1, 'exactly one pack message survives');
		assert.equal(packs[0].details.packId, currentId);
		assert.ok(bridgeMsgs.some((m) => m.details?.kind === 'bridge_context_failed'), 'failure label is not stripped');
		assert.equal(out.length, 3);
	});
});

test('context handler drops all pack messages when core is unavailable', async () => {
	const dir = tmpDir('core-bridge-budget-down-');
	const stub = writeStubCli(dir, EXIT2_STUB);
	await withEnv({ ANTIFAN_CORE_CLI: stub, ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		await h.emitBeforeAgentStart('prompt', ctx);
		const results = await h.emit('context', { messages: [packMessage('pack-any'), { role: 'user', content: 'x', timestamp: 1 }] }, ctx);
		const out = results.map((r) => r?.messages).find(Boolean);
		assert.equal(out.length, 1, 'stale pack dropped when no current pack exists');
		assert.equal(out[0].role, 'user');
	});
});

// ---------------------------------------------------------------------------
// R6 — policy by action kind
// ---------------------------------------------------------------------------

test('receipt-required actions are refused when core is unavailable; advisory continues', async () => {
	const dir = tmpDir('core-bridge-policy-');
	const stub = writeStubCli(dir, EXIT2_STUB);
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ ANTIFAN_CORE_CLI: stub, ANTIFAN_CORE_BRIDGE_LOG: log, SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		await h.emitBeforeAgentStart('policy task', ctx); // establishes unavailable

		// Receipt-required tool name → blocked.
		const [receipt] = await h.emit('tool_call', { toolName: 'core.receipt', input: { task: 't', recommendation: 'r' } }, ctx);
		assert.equal(receipt.block, true);
		assert.match(receipt.reason, /REFUSED_CORE_UNAVAILABLE/);

		// Receipt-required via bash CLI → blocked.
		const [cli] = await h.emit('tool_call', { toolName: 'bash', input: { command: "node scripts/antifan-core.cjs receipt '{\"task\":\"t\",\"recommendation\":\"r\"}'" } }, ctx);
		assert.equal(cli.block, true);
		assert.match(cli.reason, /REFUSED_CORE_UNAVAILABLE/);

		// Receipt-required via xd:// device write → blocked.
		const [xd] = await h.emit('tool_call', { toolName: 'write', input: { path: 'xd://mcp__antifan_browser_core_receipt', content: '{}' } }, ctx);
		assert.equal(xd.block, true);

		// Versioned receipt action. The token contains a digit, so a canonicaliser
		// that stops at `[a-z_]` truncates it to `core.receipt.v` — a key no input
		// can produce — and lets the call through. All three name forms must block.
		const [receiptV2] = await h.emit('tool_call', { toolName: 'core.receipt_v2', input: { packId: 'p' } }, ctx);
		assert.equal(receiptV2.block, true, 'core.receipt_v2 is receipt-required');
		assert.match(receiptV2.reason, /REFUSED_CORE_UNAVAILABLE/);
		const [receiptV2Mounted] = await h.emit('tool_call', { toolName: 'mcp__antifan_browser_core_receipt_v2', input: { packId: 'p' } }, ctx);
		assert.equal(receiptV2Mounted.block, true, 'the MCP-mounted spelling blocks too');
		const [receiptV2Xd] = await h.emit('tool_call', { toolName: 'write', input: { path: 'xd://mcp__antifan_browser_core_receipt_v2', content: '{}' } }, ctx);
		assert.equal(receiptV2Xd.block, true, 'the xd:// spelling blocks too');

		// Advisory surfaces → not blocked.
		const [advisoryTool] = await h.emit('tool_call', { toolName: 'core.query', input: { text: 'x' } }, ctx);
		assert.equal(advisoryTool, undefined);
		const [read] = await h.emit('tool_call', { toolName: 'read', input: { path: 'x' } }, ctx);
		assert.equal(read, undefined);
		const [advisoryCli] = await h.emit('tool_call', { toolName: 'bash', input: { command: "node scripts/antifan-core.cjs query '{\"text\":\"x\"}'" } }, ctx);
		assert.equal(advisoryCli, undefined);

		// Still exactly one failure event for the whole session.
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_FAILED').length, 1);
		const refused = h.entries.filter((e) => e.data?.event === 'BRIDGE_ACTION_REFUSED');
		assert.ok(refused.length >= 3, 'each refusal is recorded');
	});
});

test('receipt-required actions pass through when core is available', async () => {
	const dir = tmpDir('core-bridge-policy-ok-');
	await withEnv({ SUPER_CORE_DB: path.join(dir, 'core.db'), ANTIFAN_CORE_BRIDGE_LOG: path.join(dir, 'events.jsonl'), ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		await h.emitBeforeAgentStart('policy task available', ctx);
		const [receipt] = await h.emit('tool_call', { toolName: 'core.receipt', input: { task: 't', recommendation: 'r' } }, ctx);
		assert.equal(receipt, undefined, 'available core does not block receipt-required calls');
	});
});

// ---------------------------------------------------------------------------
// R7 — foreign project isolation: no project root → fail-open, no injection
// ---------------------------------------------------------------------------

test('foreign project cwd resolves no project root and fails open', async () => {
	const dir = tmpDir('core-bridge-foreign-');
	const foreign = tmpDir('foreign-project-');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const messages = await h.emitBeforeAgentStart('task', { cwd: foreign });
		assert.equal(messages.length, 1);
		assert.equal(messages[0].details.event, 'BRIDGE_CONTEXT_FAILED');
		assert.equal(messages[0].details.projectRoot, null, 'no pack identity for a foreign project');
	});
});

// ---------------------------------------------------------------------------
// R7 (lifecycle) — turn_end / agent_end / session_shutdown bindings
// ---------------------------------------------------------------------------

test('turn_end records exactly one row per completed turn, zero duplicates on re-entry', async () => {
	const dir = tmpDir('core-bridge-turn-');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const message = { role: 'assistant', id: 'msg-1', timestamp: 1 };

		await h.emit('turn_end', { message, toolResults: [] });
		await h.emit('turn_end', { message, toolResults: [] }); // re-entered same turn
		const rows = () => readJsonl(log).filter((r) => r.event === 'BRIDGE_TURN_END');
		assert.equal(rows().length, 1, 'a re-entered turn must not add a duplicate row');
		assert.equal(rows()[0].turn, 1);
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_TURN_END').length, 1);

		await h.emit('turn_end', { message: { role: 'assistant', id: 'msg-2', timestamp: 2 }, toolResults: [] });
		assert.equal(rows().length, 2, 'a new turn records a second row');
		assert.equal(rows()[1].turn, 2, 'the turn counter is monotonic');
	});
});

test('agent_end records one row for the settling event and skips mid-run events', async () => {
	const dir = tmpDir('core-bridge-agent-end-');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, SUPER_CORE_DB: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const rows = () => readJsonl(log).filter((r) => r.event === 'BRIDGE_AGENT_END');

		await h.emit('agent_end', { messages: [{ role: 'assistant', id: 'm1' }], willContinue: true });
		assert.equal(rows().length, 0, 'a mid-run agent_end (willContinue) is not a completion');

		await h.emit('agent_end', { messages: [{ role: 'assistant', id: 'm1' }] });
		assert.equal(rows().length, 1, 'the settling event records one row');

		await h.emit('agent_end', { messages: [{ role: 'assistant', id: 'm1' }] }); // re-entered
		assert.equal(rows().length, 1, 'a re-entered settle event adds no duplicate');
	});
});

test('session_shutdown records one row and releases the pack identity', async () => {
	const dir = tmpDir('core-bridge-shutdown-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };
		const messages = await h.emitBeforeAgentStart('shutdown task', ctx);
		assert.equal(messages.length, 1, 'pack seeded');
		assert.match(messages[0].details.packId, /^pack-/);

		await h.emit('session_shutdown', {});
		await h.emit('session_shutdown', {});
		const rows = () => readJsonl(log).filter((r) => r.event === 'BRIDGE_SESSION_SHUTDOWN');
		assert.equal(rows().length, 1, 'shutdown is recorded once per session');
		assert.equal(rows()[0].packId, messages[0].details.packId, 'the row names the pack that was live');

		// Released identity is observable through compaction, which reports the
		// pack line only while a pack is live.
		const [compaction] = await h.emit('session.compacting', {});
		assert.ok(
			compaction.context[0].includes('AntiFan Core unavailable'),
			`shutdown must release the pack identity, got: ${compaction.context[0]}`,
		);
	});
});

test('a transient outage does not refuse receipt actions after Core recovers', async () => {
	const dir = tmpDir('core-bridge-recovery-');
	// Distinct files: writeStubCli() reuses one filename, so a second call would
	// overwrite the outage stub and the session would never see Core go down.
	const failing = path.join(dir, 'stub-cli-down.cjs');
	const healthy = path.join(dir, 'stub-cli-up.cjs');
	fs.writeFileSync(failing, EXIT2_STUB, 'utf8');
	fs.writeFileSync(healthy, "process.stdout.write(JSON.stringify({ status: 'ok' }));", 'utf8');
	const log = path.join(dir, 'events.jsonl');
	await withEnv(
		{
			ANTIFAN_CORE_CLI: failing,
			ANTIFAN_CORE_BRIDGE_LOG: log,
			// Expire the unavailable verdict immediately so the next call re-probes,
			// instead of waiting out the production cooldown.
			ANTIFAN_CORE_STATUS_RETRY_MS: '1',
			SUPER_CORE_DB: undefined,
			ANTIFAN_PROJECT_ROOT: undefined,
		},
		async () => {
			const h = makePi();
			bridgeHook(h.pi);
			const ctx = { cwd: REPO };
			await h.emitBeforeAgentStart('recovery task', ctx);

			const [duringOutage] = await h.emit('tool_call', { toolName: 'core.receipt', input: { task: 't' } }, ctx);
			assert.equal(duringOutage.block, true, 'a receipt action is refused while Core is down');

			process.env.ANTIFAN_CORE_CLI = healthy;
			await new Promise((resolve) => setTimeout(resolve, 25));

			const [afterRecovery] = await h.emit('tool_call', { toolName: 'core.receipt', input: { task: 't' } }, ctx);
			assert.equal(afterRecovery, undefined, 'a recovered Core is no longer refused');
		},
	);
});

// ---------------------------------------------------------------------------
// Storefront decoupling P0: intent gating (clone vs storefront-edit)
// ---------------------------------------------------------------------------

test('storefront-edit prompt returns zero messages and records BRIDGE_CONTEXT_SKIPPED once', async () => {
	const dir = tmpDir('core-bridge-storefront-edit-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const prompt = 'ẩn nút Book Now bằng display none';
		const messages = await h.emitBeforeAgentStart(prompt, ctx);
		assert.equal(messages.length, 0, 'storefront-edit prompt returns zero messages');

		const skipped = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 1, 'records exactly one BRIDGE_CONTEXT_SKIPPED session entry');
		assert.equal(skipped[0].data?.intent, 'storefront-edit');

		// An identical re-prompt adds no second skip event
		const again = await h.emitBeforeAgentStart(prompt, ctx);
		assert.equal(again.length, 0, 'identical re-prompt returns zero messages');
		const skippedAgain = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skippedAgain.length, 1, 'identical re-prompt adds no second skip event');

		const fileEvents = readJsonl(log).filter((r) => r.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(fileEvents.length, 1, 'file log matches session entry');
	});
});

test('clone intent still seeds exactly one core-context-pack message', async () => {
	const dir = tmpDir('core-bridge-clone-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const prompt = 'clone website https://example.com vào theme hiện có';
		const messages = await h.emitBeforeAgentStart(prompt, ctx);
		assert.equal(messages.length, 1, 'clone intent seeds exactly one message');
		const msg = messages[0];
		assert.equal(msg.customType, 'antifan-core-bridge');
		assert.equal(msg.details.kind, 'core-context-pack');
		assert.match(msg.details.packId, /^pack-/);

		const seeded = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SEEDED');
		assert.equal(seeded.length, 1, 'BRIDGE_CONTEXT_SEEDED recorded');
	});
});

test('with ANTIFAN_CORE_BRIDGE_GATE=off, storefront-edit prompt seeds a pack', async () => {
	const dir = tmpDir('core-bridge-gate-off-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv(
		{
			SUPER_CORE_DB: db,
			ANTIFAN_CORE_BRIDGE_LOG: log,
			ANTIFAN_CORE_CLI: undefined,
			ANTIFAN_PROJECT_ROOT: undefined,
			ANTIFAN_CORE_BRIDGE_GATE: 'off',
		},
		async () => {
			const h = makePi();
			bridgeHook(h.pi);
			const ctx = { cwd: REPO };

			const prompt = 'ẩn nút Book Now bằng display none';
			const messages = await h.emitBeforeAgentStart(prompt, ctx);
			assert.equal(messages.length, 1, 'seeds a pack when gate is off');
			const msg = messages[0];
			assert.equal(msg.customType, 'antifan-core-bridge');
			assert.equal(msg.details.kind, 'core-context-pack');
			assert.match(msg.details.packId, /^pack-/);

			const seeded = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SEEDED');
			assert.equal(seeded.length, 1, 'BRIDGE_CONTEXT_SEEDED recorded');
		},
	);
});

test('general prompt seeds pack, subsequent storefront-edit clears pack and context strips earlier pack', async () => {
	const dir = tmpDir('core-bridge-seq-strip-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		// 1. General prompt seeds a pack
		const generalMessages = await h.emitBeforeAgentStart('general prompt to analyze system', ctx);
		assert.equal(generalMessages.length, 1, 'general prompt seeds exactly one pack message');
		assert.equal(generalMessages[0].details.kind, 'core-context-pack');
		assert.match(generalMessages[0].details.packId, /^pack-/);
		const firstPackId = generalMessages[0].details.packId;

		// 2. Storefront-edit prompt in the same session returns zero messages
		const editMessages = await h.emitBeforeAgentStart('ẩn nút Book Now bằng display none', ctx);
		assert.equal(editMessages.length, 0, 'storefront-edit prompt returns zero messages');

		// 3. context handler strips earlier pack message from conversation (reuse packMessage('pack-stale-old'))
		const results = await h.emit(
			'context',
			{ messages: [packMessage('pack-stale-old'), { role: 'user', content: 'x', timestamp: 1 }] },
			ctx,
		);
		const out = results.map((r) => r?.messages).find(Boolean);
		assert.ok(out, 'context handler returns filtered messages');
		assert.equal(out.length, 1, 'must leave only the user message');
		assert.equal(out[0].role, 'user');
		assert.equal(out[0].content, 'x');

		// Also verify that the earlier pack message from turn 1 is stripped
		const resultsFirst = await h.emit(
			'context',
			{ messages: [packMessage(firstPackId), { role: 'user', content: 'y', timestamp: 2 }] },
			ctx,
		);
		const outFirst = resultsFirst.map((r) => r?.messages).find(Boolean);
		assert.ok(outFirst, 'context handler strips previously active pack as well');
		assert.equal(outFirst.length, 1);
		assert.equal(outFirst[0].role, 'user');
		assert.equal(outFirst[0].content, 'y');
	});
});

test('storefront-edit: "xóa nút mua ngay trên mobile" returns zero messages and records BRIDGE_CONTEXT_SKIPPED', async () => {
	const dir = tmpDir('core-bridge-storefront-edit-xoa-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const prompt = 'xóa nút mua ngay trên mobile';
		const messages = await h.emitBeforeAgentStart(prompt, ctx);
		assert.equal(messages.length, 0, 'storefront-edit prompt returns zero messages');

		const skipped = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 1, 'records exactly one BRIDGE_CONTEXT_SKIPPED session entry');
		assert.equal(skipped[0].data?.intent, 'storefront-edit');

		const fileEvents = readJsonl(log).filter((r) => r.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(fileEvents.length, 1, 'file log matches session entry');
	});
});

test('storefront-edit: "delete cart button from header" returns zero messages and records BRIDGE_CONTEXT_SKIPPED', async () => {
	const dir = tmpDir('core-bridge-storefront-edit-delete-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const prompt = 'delete cart button from header';
		const messages = await h.emitBeforeAgentStart(prompt, ctx);
		assert.equal(messages.length, 0, 'storefront-edit prompt returns zero messages');

		const skipped = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 1, 'records exactly one BRIDGE_CONTEXT_SKIPPED session entry');
		assert.equal(skipped[0].data?.intent, 'storefront-edit');

		const fileEvents = readJsonl(log).filter((r) => r.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(fileEvents.length, 1, 'file log matches session entry');
	});
});

test('clone wins over storefront-edit: "chỉnh banner cho giống mẫu tham khảo" seeds core-context-pack', async () => {
	const dir = tmpDir('core-bridge-clone-wins-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const prompt = 'chỉnh banner cho giống mẫu tham khảo';
		const messages = await h.emitBeforeAgentStart(prompt, ctx);
		assert.equal(messages.length, 1, 'clone intent wins and seeds exactly one message');
		const msg = messages[0];
		assert.equal(msg.customType, 'antifan-core-bridge');
		assert.equal(msg.details.kind, 'core-context-pack');
		assert.match(msg.details.packId, /^pack-/);

		const skipped = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED');
		assert.equal(skipped.length, 0, 'not skipped');

		const seeded = h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SEEDED');
		assert.equal(seeded.length, 1, 'BRIDGE_CONTEXT_SEEDED recorded');
	});
});

test('clone wins over storefront-edit: "chỉnh theo web đối thủ" seeds core-context-pack', async () => {
	const dir = tmpDir('core-bridge-clone-web-doi-thu-');
	const db = path.join(dir, 'core.db');
	const log = path.join(dir, 'events.jsonl');
	await withEnv({ SUPER_CORE_DB: db, ANTIFAN_CORE_BRIDGE_LOG: log, ANTIFAN_CORE_CLI: undefined, ANTIFAN_PROJECT_ROOT: undefined }, async () => {
		const h = makePi();
		bridgeHook(h.pi);
		const ctx = { cwd: REPO };

		const messages = await h.emitBeforeAgentStart('chỉnh header theo web đối thủ', ctx);
		assert.equal(messages.length, 1, 'reference phrasing seeds exactly one message');
		assert.equal(messages[0].details.kind, 'core-context-pack');
		assert.match(messages[0].details.packId, /^pack-/);
		assert.equal(h.entries.filter((e) => e.data?.event === 'BRIDGE_CONTEXT_SKIPPED').length, 0, 'not skipped');
	});
});
