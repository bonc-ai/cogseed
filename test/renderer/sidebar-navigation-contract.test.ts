import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(__dirname, '../..');

const rail = fs.readFileSync(path.join(root, 'src/renderer/modules/ui-app-rail.js'), 'utf8');
const zh = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) as Record<string, string>;
const en = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/en.json'), 'utf8')) as Record<string, string>;

describe('shared navigation metadata', () => {
  it('keeps stable module ids and translation keys for the BOT navigation', () => {
    for (const [id, key] of [
      ['task-nav-btn', 'rail.task'],
      ['contacts-btn', 'sidebar.contacts'],
      ['workspace-btn', 'sidebar.workspace'],
      ['kb-btn', 'sidebar.kb'],
      ['recall-btn', 'sidebar.recall'],
      ['auto-btn', 'sidebar.auto'],
      ['connectors-btn', 'sidebar.connections'],
      ['run-center-btn', 'sidebar.run_center'],
    ]) {
      expect(rail).toMatch(new RegExp(`id: '${id}', icon: '[a-z-]+', labelKey: '${key}'`));
    }
  });

  it('keeps the shared contacts badge and labels', () => {
    expect(rail).toMatch(/module: 'contacts'[^\n]*badgeId: 'contacts-nav-badge'/);
    expect(zh['sidebar.contacts']).toBe('通讯录');
    expect(en['sidebar.contacts']).toBe('Contacts');
  });

  it('keeps shared resource labels in both languages', () => {
    expect(zh['sidebar.recall']).toBe('认知资产');
    expect(zh['sidebar.connections']).toBe('智能体 / 技能 / 连接');
    expect(en['sidebar.recall']).toBe('Cognition Assets');
    expect(en['sidebar.connections']).toBe('Agents / Skills / Connections');
  });

});
