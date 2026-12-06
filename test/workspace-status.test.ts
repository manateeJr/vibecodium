import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COMMAND_NAMES, type WorkspaceStatusResult } from '../src/contracts/commands.js';
import type { CommandHandler, SubsystemContext } from '../src/contracts/subsystem.js';
import { createWorkspaceSubsystem } from '../src/workspace/index.js';

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vibecodium-workspace-status-'));
}

const GIT_DIR_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
] as const;

function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const variable of GIT_DIR_ENV_VARS) delete env[variable];
  return env;
}

function git(cwd: string, args: readonly string[]): string {
  // GIT_DIR overrides -C/cwd for repo discovery; under the pre-push hook it
  // points at the real repo, so scrub it or this helper mutates it (#123).
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: scrubbedGitEnv(),
  }).trim();
}

function statusHandler(): CommandHandler {
  const commands = new Map<string, CommandHandler>();
  createWorkspaceSubsystem().register({
    registerCommand(name: string, handler: CommandHandler) {
      commands.set(name, handler);
    },
  } as unknown as SubsystemContext);
  const handler = commands.get(COMMAND_NAMES.workspaceStatus);
  assert.ok(handler);
  return handler;
}

test('workspace.status reports branch and dirty transitions', async () => {
  const repository = temporaryDirectory();
  try {
    git(repository, ['init', '-q']);
    git(repository, ['config', 'user.email', 'test@example.com']);
    git(repository, ['config', 'user.name', 'Vibecodium Test']);
    fs.writeFileSync(path.join(repository, 'tracked.txt'), 'clean\n');
    git(repository, ['add', 'tracked.txt']);
    git(repository, ['commit', '-qm', 'initial']);
    git(repository, ['branch', '-M', 'main']);

    const status = statusHandler();
    assert.deepEqual(await status({ path: repository }), {
      branch: 'main',
      dirty: false,
    } satisfies WorkspaceStatusResult);

    fs.appendFileSync(path.join(repository, 'tracked.txt'), 'dirty\n');
    assert.deepEqual(await status({ path: repository }), {
      branch: 'main',
      dirty: true,
    } satisfies WorkspaceStatusResult);
  } finally {
    fs.rmSync(repository, { recursive: true, force: true });
  }
});

test('workspace.status falls back for a non-git path', async () => {
  const directory = temporaryDirectory();
  try {
    const status = statusHandler();
    assert.deepEqual(await status({ path: directory }), {
      branch: '(no git)',
      dirty: false,
    } satisfies WorkspaceStatusResult);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the git helper ignores a polluted GIT_DIR pointing at a sentinel repo', async () => {
  // Regression test for #123: with GIT_DIR exported (as the pre-push hook
  // does), the helper must still operate on its tmp dir, never the sentinel.
  const sentinel = temporaryDirectory();
  const repository = temporaryDirectory();
  const previousGitDir = process.env.GIT_DIR;
  const previousWorkTree = process.env.GIT_WORK_TREE;
  try {
    git(sentinel, ['init', '-q']);
    git(sentinel, ['config', 'user.email', 'sentinel@example.com']);
    git(sentinel, ['config', 'user.name', 'Sentinel']);
    fs.writeFileSync(path.join(sentinel, 'sentinel.txt'), 'sentinel\n');
    git(sentinel, ['add', 'sentinel.txt']);
    git(sentinel, ['commit', '-qm', 'sentinel']);
    git(sentinel, ['branch', '-M', 'sentinel-branch']);
    const sentinelHead = git(sentinel, ['rev-parse', 'HEAD']);

    process.env.GIT_DIR = path.join(sentinel, '.git');
    process.env.GIT_WORK_TREE = sentinel;
    git(repository, ['init', '-q']);
    git(repository, ['config', 'user.email', 'test@example.com']);
    git(repository, ['config', 'user.name', 'Vibecodium Test']);
    fs.writeFileSync(path.join(repository, 'tracked.txt'), 'clean\n');
    git(repository, ['add', 'tracked.txt']);
    git(repository, ['commit', '-qm', 'initial']);
    git(repository, ['branch', '-M', 'main']);

    assert.equal(git(sentinel, ['rev-parse', 'HEAD']), sentinelHead);
    assert.equal(git(sentinel, ['branch', '--show-current']), 'sentinel-branch');
    assert.equal(git(sentinel, ['config', 'user.email']), 'sentinel@example.com');
    assert.equal(git(repository, ['branch', '--show-current']), 'main');
    assert.equal(git(repository, ['rev-list', '--count', 'HEAD']), '1');
  } finally {
    if (previousGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGitDir;
    if (previousWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = previousWorkTree;
    fs.rmSync(sentinel, { recursive: true, force: true });
    fs.rmSync(repository, { recursive: true, force: true });
  }
});
