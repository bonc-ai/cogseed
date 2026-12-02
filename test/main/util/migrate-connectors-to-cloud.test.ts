import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * `migrate-connectors-to-cloud` 的契约测试。
 *
 * 2026-10-09 迁移审计 P2-9：`_oauthUserId()` 恒返回 null，写入路径不可达 → 升级后
 * `local/config/connectors.json` 永不搬迁，而 registry 只读 `cloud/config/connectors.json`，
 * 老用户的连接器静默消失。迁移的 owner 与 registry 同源（`registry.ts::_secretOwner` 就是
 * 调用方传进来的 uid，`paths.ts::userConnectorsConfigFile(uid)` 也只按这个 uid 读），所以
 * 没有任何账号可等——本套件锁定：
 *   1. 信封形状的旧文件在**无任何账号**时也搬迁（成功路径，原先完全不可达）；
 *   2. registry 读不懂的形状不发布、不删原文、不打标（否则会把唯一副本变成"权威但空"）；
 *   3. 推迟路径（读失败 / 整文件加密 / 形状不符）都**不打标**，下次启动重试。
 */

let tmpDir: string;
let prevWs: string | undefined;

const UID = 'u1';
const STAMP = '.migrate-connectors-to-cloud.done';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-connectors-cloud-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function load() {
  const p = await import('../../../src/main/paths');
  const m = await import('../../../src/main/util/migrate-connectors-to-cloud');
  return { p, ...m };
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};

describe('migrateConnectorsToCloud', () => {
  it('rejects an invalid uid without touching the disk', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    expect(migrateConnectorsToCloud('')).toBe(false);
    expect(migrateConnectorsToCloud('../evil')).toBe(false);
    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), STAMP))).toBe(false);
  });

  it('short-circuits on the completion stamp', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    const cloudDir = p.userCloudConfigDir(UID);
    write(path.join(cloudDir, STAMP), '');
    write(path.join(p.userLocalConfigDir(UID), 'connectors.json'), '{"connectors":[]}');

    expect(migrateConnectorsToCloud(UID)).toBe(false);
    // 本地文件仍在（迁移被标记挡下，不做任何搬动）
    expect(fs.existsSync(path.join(p.userLocalConfigDir(UID), 'connectors.json'))).toBe(true);
  });

  it('drops the stamp when the cloud file already exists', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    const cloudDir = p.userCloudConfigDir(UID);
    write(path.join(cloudDir, 'connectors.json'), '{"connectors":[{"id":"c1"}]}');
    write(path.join(p.userLocalConfigDir(UID), 'connectors.json'), '{"connectors":[]}');

    expect(migrateConnectorsToCloud(UID)).toBe(false);

    // 云端既有文件不被覆盖，本地旧文件不被删除（留给用户重新连接）
    expect(JSON.parse(fs.readFileSync(path.join(cloudDir, 'connectors.json'), 'utf8')).connectors).toHaveLength(1);
    expect(fs.existsSync(path.join(p.userLocalConfigDir(UID), 'connectors.json'))).toBe(true);
    expect(fs.existsSync(path.join(cloudDir, STAMP))).toBe(true);
  });

  it('stamps when there is nothing to migrate', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    expect(migrateConnectorsToCloud(UID)).toBe(false);
    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), STAMP))).toBe(true);
  });

  // 有信封形状的旧文件 + 无账号 → 必须搬迁。这正是 P2-9：原实现因为等一个恒为 null 的
  // OAuth user_id 而永远推迟，用户升级后连接器只剩一个没人读的 local 文件。
  it('migrates a registry-shaped legacy file with no account bound', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    const localFile = path.join(p.userLocalConfigDir(UID), 'connectors.json');
    const cloudFile = path.join(p.userCloudConfigDir(UID), 'connectors.json');
    const legacy = JSON.stringify({
      version: 2,
      connections: { 'github-personal': { id: 'github-personal', display_name: 'GitHub' } },
      oauth_hints: {},
      _deleted_at: {},
    });
    write(localFile, legacy);

    expect(migrateConnectorsToCloud(UID)).toBe(true);

    // 原样搬迁（字节不变），原文删除，打标 —— cloud 文件从此是权威。
    expect(fs.readFileSync(cloudFile, 'utf8')).toBe(legacy);
    expect(fs.existsSync(localFile)).toBe(false);
    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), STAMP))).toBe(true);
  });

  // registry._readSync 只认 `{ connections: {…} }`；别的形状会被它读成空 registry。
  // 原样搬过去 + 删原文 = 把用户唯一一份连接器数据变成"权威但空"。
  it('does not publish a payload the registry would read as empty', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    const localFile = path.join(p.userLocalConfigDir(UID), 'connectors.json');
    write(localFile, '{"connectors":[{"id":"legacy"}]}');

    expect(migrateConnectorsToCloud(UID)).toBe(false);

    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), 'connectors.json'))).toBe(false);
    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), STAMP))).toBe(false);
    expect(fs.readFileSync(localFile, 'utf8')).toBe('{"connectors":[{"id":"legacy"}]}');
  });

  it('leaves a legacy whole-file encrypted payload alone so the next launch retries', async () => {
    const { p, migrateConnectorsToCloud } = await load();
    const vault = await import('../../../src/main/util/crypto-vault');
    const localFile = path.join(p.userLocalConfigDir(UID), 'connectors.json');
    const encrypted = vault.encrypt(UID, '{"version":2,"connections":{}}');
    write(localFile, encrypted);

    expect(migrateConnectorsToCloud(UID)).toBe(false);

    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), 'connectors.json'))).toBe(false);
    expect(fs.existsSync(path.join(p.userCloudConfigDir(UID), STAMP))).toBe(false);
    expect(fs.readFileSync(localFile, 'utf8')).toBe(encrypted);
  });
});
