import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// 0.7.11 写门在 BOT 宿主的薄适配：读命令策略、判断 when/role、签发一次性批准文件。
// 规则数据来自已安装包 manifest（与 kit 测试同源契约），这里验证宿主不会误判。

let tmpRoot: string;
let previousRoot: string | undefined;
const USER = 'gate-user';
const PACKAGE = 'eduseed-course-client';

const POLICY = {
  version: 1,
  confirm: 'required',
  write_commands: [
    { name: 'submit-project', when: 'always', role: 'student' },
    { name: 'publish-challenge', when: 'always', role: 'teacher' },
    { name: 'submit-review', when: 'always', role: 'both' },
    { name: 'class-add-members', when: 'apply', role: 'teacher' },
  ],
};

function installedDir(): string {
  return path.join(tmpRoot, USER, 'local', 'packages', PACKAGE);
}

function writeInstalled(manifest: unknown, registry: unknown = {
  version: 1,
  packages: [{ name: PACKAGE, kind: 'skill', skill_roots: ['skills'], enabled: true }],
}): void {
  const packagesRoot = path.join(tmpRoot, USER, 'local', 'packages');
  fs.mkdirSync(path.join(installedDir(), 'skills'), { recursive: true });
  fs.writeFileSync(path.join(packagesRoot, '_registry.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(installedDir(), 'manifest.json'), JSON.stringify(manifest));
}

async function loadGate(): Promise<typeof import('../../../src/main/features/eduseed_write_gate')> {
  vi.resetModules();
  return import('../../../src/main/features/eduseed_write_gate');
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eduseed-write-gate-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpRoot;
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('EduSeed host write gate', () => {
  it('reads command_policy from the installed package manifest', async () => {
    writeInstalled({ manifest_version: '1.0', version: '0.7.11', command_policy: POLICY });
    const gate = await loadGate();
    const policy = gate.readEduSeedCommandPolicy(USER);
    expect(policy?.version).toBe(1);
    expect(policy?.write_commands).toEqual(POLICY.write_commands);
    expect(gate.findEduSeedWritePolicy(policy, 'submit-project')).toMatchObject({ when: 'always', role: 'student' });
    expect(gate.findEduSeedWritePolicy(policy, 'list-challenges')).toBeUndefined();
  });

  it('returns null when the installed manifest lacks command_policy (fail-closed caller)', async () => {
    writeInstalled({ manifest_version: '1.0', version: '0.7.10' });
    const gate = await loadGate();
    expect(gate.readEduSeedCommandPolicy(USER)).toBeNull();
  });

  it('treats when=apply as needing approval only for mode=apply', async () => {
    writeInstalled({ version: '0.7.11', command_policy: POLICY });
    const gate = await loadGate();
    const policy = gate.readEduSeedCommandPolicy(USER);
    const entry = gate.findEduSeedWritePolicy(policy, 'class-add-members');
    expect(entry).toMatchObject({ when: 'apply', role: 'teacher' });
    expect(gate.eduSeedWriteNeedsApproval(entry!, { mode: 'preview' })).toBe(false);
    expect(gate.eduSeedWriteNeedsApproval(entry!, { mode: 'apply' })).toBe(true);
    expect(gate.eduSeedWriteNeedsApproval(entry!, {})).toBe(false);
    const always = gate.findEduSeedWritePolicy(policy, 'submit-project');
    expect(gate.eduSeedWriteNeedsApproval(always!, {})).toBe(true);
  });

  it('enforces the policy role (student/teacher/both)', async () => {
    writeInstalled({ version: '0.7.11', command_policy: POLICY });
    const gate = await loadGate();
    const policy = gate.readEduSeedCommandPolicy(USER);
    expect(gate.eduSeedWriteRoleAllowed(gate.findEduSeedWritePolicy(policy, 'submit-project')!, 'student')).toBe(true);
    expect(gate.eduSeedWriteRoleAllowed(gate.findEduSeedWritePolicy(policy, 'submit-project')!, 'teacher')).toBe(false);
    expect(gate.eduSeedWriteRoleAllowed(gate.findEduSeedWritePolicy(policy, 'submit-review')!, 'teacher')).toBe(true);
    expect(gate.eduSeedWriteRoleAllowed(gate.findEduSeedWritePolicy(policy, 'publish-challenge')!, 'student')).toBe(false);
  });

  it('issues a 0600 single-use approval file bound to command and exact args', async () => {
    writeInstalled({ version: '0.7.11', command_policy: POLICY });
    const gate = await loadGate();
    const args = { challengeId: 'C1', aarText: '已完成', isPublic: false, nested: { b: 2, a: 1 } };
    const issued = gate.issueEduSeedWriteApproval(USER, {
      command: 'submit-project', args, approvalId: 'approval-1', ttlMs: 30_000,
    });
    expect(fs.existsSync(issued.file)).toBe(true);
    const record = JSON.parse(fs.readFileSync(issued.file, 'utf8'));
    expect(record).toMatchObject({ version: 1, command: 'submit-project', args, approvalId: 'approval-1' });
    expect(Date.parse(record.expiresAt)).toBeGreaterThan(Date.now());
    if (process.platform !== 'win32') {
      expect(fs.statSync(issued.file).mode & 0o777).toBe(0o600);
    }
    gate.removeEduSeedWriteApproval(issued.file);
    expect(fs.existsSync(issued.file)).toBe(false);
    // 清理是幂等的（runtime 已消费时也要安全）。
    expect(() => gate.removeEduSeedWriteApproval(issued.file)).not.toThrow();
  });

  it('ignores malformed policy entries but keeps valid ones', async () => {
    writeInstalled({
      version: '0.7.11',
      command_policy: {
        version: 1, confirm: 'required',
        write_commands: [
          { name: 'submit-project', when: 'always', role: 'student' },
          { name: 'weird-role', when: 'always', role: 'root' },
          { name: 'publish-challenge', when: 'sometimes' },
        ],
      },
    });
    const gate = await loadGate();
    const policy = gate.readEduSeedCommandPolicy(USER);
    expect(policy?.write_commands).toEqual([
      { name: 'submit-project', when: 'always', role: 'student' },
      { name: 'weird-role', when: 'always' },
      { name: 'publish-challenge', when: 'always' },
    ]);
  });
});
