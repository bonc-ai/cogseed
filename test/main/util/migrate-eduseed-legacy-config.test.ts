import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * EduSeed's manual API-key connection is retired. The one-shot migration must
 * remove the old credential/config fields without touching OAuth grants, the
 * EduSeed BOT record, chat history, or unrelated fields in the same file.
 */

let tmpDir: string;
let prevWs: string | undefined;
const UID = 'u1';
const PKG = 'eduseed-course-client';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-eduseed-legacy-'));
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
  const m = await import('../../../src/main/util/migrate-eduseed-legacy-config');
  return { p, ...m };
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};

describe('migrateEduSeedLegacyConfig', () => {
  it('removes the legacy key, editable platform URL and identity overrides, and leaves OAuth/BOT data untouched', async () => {
    const { p, migrateEduSeedLegacyConfig } = await load();
    const secrets = path.join(p.userPackageSecretsDir(UID), `${PKG}.json`);
    write(secrets, JSON.stringify({
      api_key: 'legacy-secret', server_url: 'https://old.example.test/edu',
      student_id: 'S-1', role: 'student', cohort: 'C-1', course_id: 'K-1',
    }));
    const oauth = path.join(p.userPackageSecretsDir(UID), `${PKG}.oauth.json`);
    write(oauth, JSON.stringify({ v: 1, oauth_enc: 'opaque-ciphertext' }));
    const botConfig = path.join(p.userLocalConfigDir(UID), 'eduseed-bot.json');
    write(botConfig, JSON.stringify({ version: 1, entries: [{ id: 'bot-1' }] }));

    const stats = migrateEduSeedLegacyConfig(UID);

    expect(stats).toMatchObject({ removedFields: 6, filesChanged: 1, warnings: 0 });
    expect(fs.existsSync(secrets)).toBe(false);
    expect(fs.readFileSync(oauth, 'utf8')).toContain('opaque-ciphertext');
    expect(fs.readFileSync(botConfig, 'utf8')).toContain('bot-1');
    // Running again is a harmless no-op.
    expect(migrateEduSeedLegacyConfig(UID)).toMatchObject({ removedFields: 0, filesChanged: 0, warnings: 0 });
  });

  it('keeps unrelated fields in the secrets file while removing only legacy credentials', async () => {
    const { p, migrateEduSeedLegacyConfig } = await load();
    const secrets = path.join(p.userPackageSecretsDir(UID), `${PKG}.json`);
    write(secrets, JSON.stringify({ api_key: 'legacy-secret', future_setting: 'keep-me' }));

    const stats = migrateEduSeedLegacyConfig(UID);

    expect(stats).toMatchObject({ removedFields: 1, filesChanged: 1, warnings: 0 });
    const remaining = JSON.parse(fs.readFileSync(secrets, 'utf8'));
    expect(remaining).toEqual({ future_setting: 'keep-me' });
  });

  it('deletes a materialized legacy runtime credential and tolerates missing files', async () => {
    const { p, migrateEduSeedLegacyConfig } = await load();
    const runtime = path.join(p.userPackageSecretsDir(UID), `${PKG}.runtime.json`);
    write(runtime, JSON.stringify({ api_key: 'old-materialized-key' }));

    expect(migrateEduSeedLegacyConfig(UID)).toMatchObject({ filesChanged: 1, warnings: 0 });
    expect(fs.existsSync(runtime)).toBe(false);
    expect(migrateEduSeedLegacyConfig(UID)).toMatchObject({ removedFields: 0, filesChanged: 0, warnings: 0 });
  });

  it('does not remove a corrupt config file that cannot be parsed', async () => {
    const { p, migrateEduSeedLegacyConfig } = await load();
    const secrets = path.join(p.userPackageSecretsDir(UID), `${PKG}.json`);
    write(secrets, '{not-json');

    const stats = migrateEduSeedLegacyConfig(UID);

    expect(stats).toMatchObject({ removedFields: 0, filesChanged: 0, warnings: 1 });
    expect(fs.readFileSync(secrets, 'utf8')).toBe('{not-json');
  });
});
