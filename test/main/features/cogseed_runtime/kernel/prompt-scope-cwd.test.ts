/** Office uses lexical cwd resolution; scope proof must retain that identity
 * alongside canonical authority, including across durable checkpoint reuse. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildPromptCheckpoint, checkpointMatches, promptScopeHash, sourceDigest } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { canonicalizePath } from '../../../../../src/main/util/path-sandbox';
import type { RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';

let root: string, real: string, alias: string, req: RuntimeKernelRequest;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'f1-scope-cwd-')));
  real = path.join(root, 'real'); fs.mkdirSync(real);
  alias = path.join(root, 'alias'); fs.symlinkSync(real, alias, 'junction');
  req = { userId: 'fixture', requestId: 'req-original', runtimeSessionId: 'mruntime-fixture', task: '', context: [], attachments: [],
    workingDir: alias, readOnlyRoots: [root], writableRoots: [],
    toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' },
    capabilities: [], executionKind: 'cogseed-native', allowedSkillIds: [], skillVersionPins: [] };
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('lexical cwd scope identity', () => {
  it('invalidates durable checkpoint reuse across physically equal but lexically different cwd', () => {
    const next = { ...req, requestId: 'req-next', workingDir: real };
    expect(canonicalizePath(req.workingDir!)).toBe(canonicalizePath(next.workingDir));
    const records = [{ record: 0, role: 'tool' as const, text: 'original receipt' }];
    const checkpoint = buildPromptCheckpoint({ scopeHash: promptScopeHash(req), records });
    expect(checkpointMatches(checkpoint, { scopeHash: promptScopeHash(next), sourceDigest: sourceDigest(records) })).toBe(false);
    expect(checkpointMatches(checkpoint, { scopeHash: promptScopeHash({ ...req, requestId: 'req-next' }), sourceDigest: sourceDigest(records) })).toBe(true);
  });

  it('retains canonical cwd and roots authority as well as lexical cwd identity', () => {
    const before = promptScopeHash(req);
    fs.unlinkSync(alias);
    const other = path.join(root, 'other'); fs.mkdirSync(other); fs.symlinkSync(other, alias, 'junction');
    expect(promptScopeHash(req)).not.toBe(before); // Same lexical cwd, new physical directory.
    expect(promptScopeHash({ ...req, readOnlyRoots: [] })).not.toBe(promptScopeHash(req));
  });

  it('normalizes equivalent cwd spelling and keeps canonical root aliases equivalent', () => {
    expect(promptScopeHash({ ...req, workingDir: alias + path.sep + '.' })).toBe(promptScopeHash(req));
    expect(promptScopeHash({ ...req, readOnlyRoots: [alias] })).toBe(promptScopeHash({ ...req, readOnlyRoots: [real] }));
  });
});
