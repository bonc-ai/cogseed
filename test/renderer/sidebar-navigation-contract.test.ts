import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_RAIL_ITEMS } from '../../src/renderer-next/src/navigation';

const root = path.join(__dirname, '../..');

const zh = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/zh.json'), 'utf8')) as Record<string, string>;
const en = JSON.parse(fs.readFileSync(path.join(root, 'src/renderer/locales/en.json'), 'utf8')) as Record<string, string>;

describe('shared route metadata', () => {
  it('keeps stable route ids and translation keys for account-menu navigation', () => {
    const routes = new Map(APP_RAIL_ITEMS.map(item => [item.id, item.labelKey]));
    expect(routes.size).toBe(APP_RAIL_ITEMS.length);
    expect(Object.fromEntries(routes)).toMatchObject({
      'task-nav-btn': 'rail.task',
      'contacts-btn': 'sidebar.contacts',
      'workspace-btn': 'sidebar.workspace',
      'kb-btn': 'sidebar.kb',
      'recall-btn': 'sidebar.recall',
      'auto-btn': 'sidebar.auto',
      'connectors-btn': 'rendererNext.nav.connections',
      'run-center-btn': 'rendererNext.runCenter.title',
    });
    for (const item of APP_RAIL_ITEMS) {
      expect(zh[item.labelKey]).toBeTruthy();
      expect(en[item.labelKey]).toBeTruthy();
    }
  });

  it('keeps the shared contacts badge and labels', () => {
    expect(APP_RAIL_ITEMS.find(item => item.module === 'contacts')?.badgeId).toBe('contacts-nav-badge');
    expect(zh['sidebar.contacts']).toBe('通讯录');
    expect(en['sidebar.contacts']).toBe('Contacts');
  });

  it('keeps shared resource labels in both languages', () => {
    expect(zh['sidebar.recall']).toBe('认知资产');
    expect(zh['rendererNext.nav.connections']).toBe('连接与技能');
    expect(en['sidebar.recall']).toBe('Cognition Assets');
    expect(en['rendererNext.nav.connections']).toBe('Connections');
  });

});
