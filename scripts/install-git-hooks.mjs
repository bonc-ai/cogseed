#!/usr/bin/env node
// Prepare may also run from an unpacked source archive, without Git or hooks.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

const root = git('rev-parse', '--show-toplevel');
if (!root || !existsSync(resolve(root, '.githooks/pre-push'))) process.exit(0);
const current = git('config', '--get', 'core.hooksPath');
const hooks = resolve(root, git('rev-parse', '--git-path', 'hooks'));
if (current && resolve(root, current) !== resolve(root, '.githooks')) {
  throw new Error('Custom core.hooksPath detected. Integrate .githooks/pre-push into the current hook chain first.');
}
if (!current && existsSync(hooks) && readdirSync(hooks).some(name => !name.endsWith('.sample') && !name.startsWith('.'))) {
  throw new Error('Existing Git hooks detected. Refusing to shadow them with .githooks.');
}
// Never store an absolute path into a sibling checkout in the shared config.
const isolated = git('config', '--bool', 'extensions.worktreeConfig') === 'true';
if (!isolated && git('rev-parse', '--git-dir') !== git('rev-parse', '--git-common-dir')) {
  throw new Error('Linked checkout needs extensions.worktreeConfig before installing a worktree-only hook.');
}
if (git('config', isolated ? '--worktree' : '--local', 'core.hooksPath', '.githooks') === null) {
  throw new Error('Cannot install pre-push hook.');
}
if (process.env.npm_execpath) {
  if (git('config', '--local', 'cogseed.npmExecPath', process.env.npm_execpath) === null) {
    throw new Error('Cannot record the npm path used by the gate.');
  }
}
console.log('[install-git-hooks] core.hooksPath -> .githooks');
