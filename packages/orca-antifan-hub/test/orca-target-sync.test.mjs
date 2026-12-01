import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import {
  ORCA_TARGET_PATTERN,
  PROJECT_PREFERENCES_FILE,
  WORKSPACE_CAPSULES_FILE,
  clearProjectOrcaTarget,
  getProjectOrcaTarget,
  isValidOrcaTarget,
  isValidProjectId,
  readProjectPreferencesDocument,
  resolveAntiFanProjectForWorkspace,
  setProjectOrcaTarget,
  writeJsonAtomic,
} from '../worker.mjs';

const TEMP_DIRS = [];

function makeTempDataRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-antifan-sync-'));
  TEMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  return dir;
}

after(() => {
  for (const dir of TEMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const P_PARENT = 'project-00000000-0000-4000-8000-000000000001';
const P_CHILD = 'project-00000000-0000-4000-8000-000000000002';
const P_OTHER = 'project-00000000-0000-4000-8000-000000000003';

test('validates ORCA_TARGET_PATTERN and project IDs', () => {
  assert.equal(isValidOrcaTarget('orca_session_id:21449c1e-8c21-4e97-a570-2bccc0db6f95'), true);
  assert.equal(isValidOrcaTarget('  term_1234.ab  '), true);
  assert.equal(isValidOrcaTarget(''), false);
  assert.equal(isValidOrcaTarget('   '), false);
  assert.equal(isValidOrcaTarget('--flag'), false);
  assert.equal(isValidOrcaTarget('has space'), false);
  assert.equal(isValidOrcaTarget('bad/slash'), false);
  assert.equal(isValidOrcaTarget('a'.repeat(129)), false);
  assert.equal(ORCA_TARGET_PATTERN.test('a'.repeat(128)), true);

  assert.equal(isValidProjectId(P_PARENT), true);
  assert.equal(isValidProjectId('workspace-00000000-0000-4000-8000-000000000001'), false);
  assert.equal(isValidProjectId('not-an-id'), false);
});

test('resolveAntiFanProjectForWorkspace performs longest-prefix match and ignores incomplete capsules', () => {
  const dataRoot = makeTempDataRoot();
  const baseWork = makeTempDataRoot();
  const parentRepo = path.join(baseWork, 'themes');
  const childRepo = path.join(parentRepo, 'sartor-storefront');
  const nestedSubdir = path.join(childRepo, 'sections');
  fs.mkdirSync(nestedSubdir, { recursive: true });

  fs.writeFileSync(
    path.join(dataRoot, 'config', WORKSPACE_CAPSULES_FILE),
    JSON.stringify({
      activeCapsuleId: 'cap-parent',
      capsules: [
        {
          id: 'cap-incomplete-no-ws',
          name: 'Broken Capsule',
          workspacePath: childRepo,
          projectId: P_OTHER,
          updatedAt: 9999,
        },
        {
          id: 'cap-incomplete-no-proj',
          name: 'Legacy Capsule',
          workspacePath: childRepo,
          workspaceId: 'ws-legacy',
          updatedAt: 9999,
        },
        {
          id: 'cap-parent',
          name: 'Themes Root',
          workspacePath: parentRepo,
          projectId: P_PARENT,
          workspaceId: 'ws-parent',
          updatedAt: 100,
        },
        {
          id: 'cap-child',
          name: 'Sartor Storefront',
          workspacePath: childRepo,
          projectId: P_CHILD,
          workspaceId: 'ws-child',
          updatedAt: 200,
        },
      ],
    }),
    'utf8',
  );

  const matchChild = resolveAntiFanProjectForWorkspace(dataRoot, nestedSubdir);
  assert.ok(matchChild);
  assert.equal(matchChild.projectId, P_CHILD);
  assert.equal(matchChild.workspaceId, 'ws-child');
  assert.equal(matchChild.capsuleId, 'cap-child');
  assert.equal(matchChild.matchedVia, 'prefix');

  const matchParent = resolveAntiFanProjectForWorkspace(dataRoot, path.join(parentRepo, 'other'));
  assert.ok(matchParent);
  assert.equal(matchParent.projectId, P_PARENT);

  assert.equal(resolveAntiFanProjectForWorkspace(dataRoot, os.tmpdir()), null);
});

test('resolveAntiFanProjectForWorkspace resolves git worktrees back to the main repository capsule', () => {
  const dataRoot = makeTempDataRoot();
  const sandbox = makeTempDataRoot();
  const mainRepo = path.join(sandbox, 'main-theme');
  const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'feat-hub');
  const worktreeDir = path.join(sandbox, 'wt-feat-hub');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(worktreeDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

  fs.writeFileSync(
    path.join(dataRoot, 'config', WORKSPACE_CAPSULES_FILE),
    JSON.stringify([
      {
        id: 'cap-main',
        name: 'Main Theme',
        workspacePath: mainRepo,
        projectId: P_PARENT,
        workspaceId: 'ws-main',
        updatedAt: 500,
      },
    ]),
    'utf8',
  );

  const match = resolveAntiFanProjectForWorkspace(dataRoot, worktreeDir);
  assert.ok(match);
  assert.equal(match.projectId, P_PARENT);
  assert.equal(match.matchedVia, 'worktree');
});

test('setProjectOrcaTarget and clearProjectOrcaTarget atomically update while preserving other fields', () => {
  const dataRoot = makeTempDataRoot();
  const prefsPath = path.join(dataRoot, 'config', PROJECT_PREFERENCES_FILE);

  fs.writeFileSync(
    prefsPath,
    JSON.stringify({
      version: 1,
      projects: {
        [P_PARENT]: {
          color: '#112233',
          starred: true,
          capsuleBrief: { siteName: 'Demo', themeId: '1001' },
        },
        [P_OTHER]: {
          color: '#abcdef',
          orcaTarget: 'term_existing',
        },
      },
    }),
    'utf8',
  );

  const badTarget = setProjectOrcaTarget(dataRoot, P_PARENT, 'invalid target');
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.code, 'INVALID_ORCA_TARGET');

  const badId = setProjectOrcaTarget(dataRoot, 'bad-project-id', 'term_1');
  assert.equal(badId.ok, false);
  assert.equal(badId.code, 'INVALID_PROJECT_ID');

  const bound = setProjectOrcaTarget(
    dataRoot,
    P_PARENT,
    '  orca_session_id:21449c1e-8c21-4e97-a570-2bccc0db6f95  ',
  );
  assert.equal(bound.ok, true);
  assert.equal(
    getProjectOrcaTarget(dataRoot, P_PARENT),
    'orca_session_id:21449c1e-8c21-4e97-a570-2bccc0db6f95',
  );

  const docAfterBind = readProjectPreferencesDocument(dataRoot);
  assert.deepEqual(docAfterBind.projects[P_PARENT], {
    color: '#112233',
    starred: true,
    capsuleBrief: { siteName: 'Demo', themeId: '1001' },
    orcaTarget: 'orca_session_id:21449c1e-8c21-4e97-a570-2bccc0db6f95',
  });
  assert.deepEqual(docAfterBind.projects[P_OTHER], {
    color: '#abcdef',
    orcaTarget: 'term_existing',
  });

  // Set a target on a project with no other fields, then clear it -> key is removed cleanly
  assert.equal(setProjectOrcaTarget(dataRoot, P_CHILD, 'term_only').ok, true);
  assert.equal(clearProjectOrcaTarget(dataRoot, P_CHILD).ok, true);
  assert.equal(readProjectPreferencesDocument(dataRoot).projects[P_CHILD], undefined);

  // Clear P_PARENT -> keeps color, starred, capsuleBrief intact
  assert.equal(clearProjectOrcaTarget(dataRoot, P_PARENT).ok, true);
  assert.deepEqual(readProjectPreferencesDocument(dataRoot).projects[P_PARENT], {
    color: '#112233',
    starred: true,
    capsuleBrief: { siteName: 'Demo', themeId: '1001' },
  });

  const leftoverTmp = fs
    .readdirSync(path.join(dataRoot, 'config'))
    .filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftoverTmp, []);
});

test('writeJsonAtomic retries transient EPERM/EBUSY renames on Windows and cleans up temp files on exhaustion', () => {
  const dir = makeTempDataRoot();
  const targetPath = path.join(dir, 'config', 'retry-test.json');
  const delays = [];
  let attempts = 0;

  writeJsonAtomic(
    targetPath,
    { ok: true, count: 42 },
    {
      renameSync(from, to) {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('EPERM: locked');
          err.code = 'EPERM';
          throw err;
        }
        if (attempts === 2) {
          const err = new Error('EBUSY: busy');
          err.code = 'EBUSY';
          throw err;
        }
        fs.renameSync(from, to);
      },
      sleepSync(ms) {
        delays.push(ms);
      },
    },
  );

  assert.equal(attempts, 3);
  assert.deepEqual(delays, [20, 40]);
  assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, 'utf8')), { ok: true, count: 42 });
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'config')).filter((name) => name.includes('.tmp-')),
    [],
  );

  let exhaustedAttempts = 0;
  assert.throws(
    () =>
      writeJsonAtomic(
        targetPath,
        { ok: false },
        {
          renameSync() {
            exhaustedAttempts += 1;
            const err = new Error('EPERM: permanently locked');
            err.code = 'EPERM';
            throw err;
          },
          sleepSync() {},
        },
      ),
    (err) => err?.code === 'EPERM',
  );
  assert.equal(exhaustedAttempts, 3);
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'config')).filter((name) => name.includes('.tmp-')),
    [],
  );
});
