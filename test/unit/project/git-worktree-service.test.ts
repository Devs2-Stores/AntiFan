import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseGitWorktreePorcelain,
  listGitWorktrees,
  createGitWorktree,
  removeGitWorktree,
} from '../../../src/main/project/git-worktree-service';

describe('git-worktree-service: git worktree parser & manager', () => {
  it('parseGitWorktreePorcelain parses main, branch, detached, bare, locked, and prunable entries', () => {
    const sample = [
      'worktree /workspace/demo-repo',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /workspace/demo-repo-feat-groups',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/feat/folder-groups',
      'locked reason: active worker',
      '',
      'worktree /workspace/demo-repo-detached',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
      'worktree /workspace/demo-repo.bare',
      'bare',
    ].join('\r\n');

    const entries = parseGitWorktreePorcelain(sample);
    assert.equal(entries.length, 4);

    assert.equal(entries[0]?.path, path.resolve('/workspace/demo-repo'));
    assert.equal(entries[0]?.branch, 'main');
    assert.equal(entries[0]?.head, '1111111111111111111111111111111111111111');
    assert.equal(entries[0]?.isMain, true);
    assert.equal(entries[0]?.isBare, false);
    assert.equal(entries[0]?.isDetached, false);

    assert.equal(entries[1]?.branch, 'feat/folder-groups');
    assert.equal(entries[1]?.isMain, false);
    assert.equal(entries[1]?.isLocked, true);

    assert.equal(entries[2]?.branch, null);
    assert.equal(entries[2]?.isDetached, true);
    assert.equal(entries[2]?.isPrunable, true);

    assert.equal(entries[3]?.isBare, true);
    assert.equal(entries[3]?.branch, null);
  });

  it('lists, creates, blocks dirty remove without force, and removes worktrees in a real git repo', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-real-'));
    const repoDir = path.join(tmpDir, 'repo');
    const wtDir = path.join(tmpDir, 'repo-feat');
    fs.mkdirSync(repoDir, { recursive: true });
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@antifan.local'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'AntiFan Test'], { cwd: repoDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

      // Invalid branch names (option injection) are rejected before invoking git.
      const bad = await createGitWorktree(repoDir, '--evil-flag');
      assert.equal(bad.ok, false);
      assert.equal(bad.code, 'INVALID_ARGUMENT');

      // Create feature worktree.
      const created = await createGitWorktree(repoDir, 'feat/test-wt', wtDir);
      assert.equal(created.ok, true, created.error);
      assert.equal(created.branch, 'feat/test-wt');
      assert.equal(created.createdBranch, true);

      // List shows both main (clean) and feature (clean).
      const listClean = await listGitWorktrees(repoDir);
      assert.equal(listClean.length, 2);
      assert.equal(listClean[0]?.isMain, true);
      assert.equal(listClean[0]?.isDirty, false);
      const feat = listClean.find((w) => w.branch === 'feat/test-wt');
      assert.ok(feat);
      assert.equal(feat.isDirty, false);

      // Cannot remove main worktree.
      const removeMain = await removeGitWorktree(repoDir, repoDir);
      assert.equal(removeMain.ok, false);
      assert.equal(removeMain.code, 'CANNOT_REMOVE_MAIN');

      // Make feature worktree dirty -> remove without force MUST refuse!
      fs.writeFileSync(path.join(wtDir, 'uncommitted.txt'), 'wip', 'utf8');
      const listDirty = await listGitWorktrees(repoDir);
      assert.equal(listDirty.find((w) => w.branch === 'feat/test-wt')?.isDirty, true);

      const refused = await removeGitWorktree(repoDir, wtDir);
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'DIRTY_WORKTREE');
      assert.equal(refused.isDirty, true);
      assert.equal(fs.existsSync(path.join(wtDir, 'uncommitted.txt')), true);

      // Force removal succeeds cleanly.
      const forced = await removeGitWorktree(repoDir, wtDir, { force: true });
      assert.equal(forced.ok, true, forced.error);
      const afterRemove = await listGitWorktrees(repoDir);
      assert.equal(afterRemove.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
