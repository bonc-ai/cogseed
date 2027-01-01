import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { createElement } from '../../src/renderer-next/node_modules/react';
import {
  KnowledgeLibraryProfileCard, PROFILE_MENU_ITEMS,
} from '../../src/renderer-next/src/components/KnowledgeLibraryProfileCard.tsx';

type T = (key: string, fallback?: string) => string;
const t: T = (_key, fallback) => fallback ?? _key;

function card(props: Partial<Parameters<typeof KnowledgeLibraryProfileCard>[0]> = {}) {
  return renderToStaticMarkup(createElement(KnowledgeLibraryProfileCard, {
    t, title: '研究资料', ownerLabel: '我', description: '', categoryLabel: '个人知识库',
    membersLabel: '成员 · —', shareVisible: true, disabled: false,
    onEditProfile: () => {}, onAction: () => {}, ...props,
  }));
}

describe('knowledge library profile card', () => {
  it('shows cover, owner and category without an empty description prompt', () => {
    const markup = card({ cover: 'data:image/png;base64,Zml4dHVyZQ==' });
    expect(markup).toContain('data-kb-profile-card');
    expect(markup).toContain('data-kb-profile-cover');
    expect(markup).toContain('研究资料');
    expect(markup).toContain('我');
    expect(markup).not.toContain('快来填写描述吧~');
    expect(markup).toContain('个人知识库');
    expect(markup).toContain('成员 · —');
    expect(markup).toContain('data-kb-profile-members');
    expect(markup).toContain('kb-owner-avatar" aria-hidden="true">研');
    expect(markup).not.toContain('data-kb-profile-owner"><svg');
  });

  it('keeps share actions and leaves AI dock entry to the shell rail', () => {
    const markup = card();
    expect(markup).toContain('分享知识库（待开发）');
    expect(markup).not.toContain('data-kb-profile-assistant');
    expect(markup).toContain('更多操作');
  });

  it('keeps legacy menu actions for personal libraries', () => {
    const markup = card({ shareVisible: false });
    expect(markup).toContain('更多操作');
  });

  it('defines the full more menu in legacy order with a dangerous delete', () => {
    expect(PROFILE_MENU_ITEMS.map(item => item.action)).toEqual(['refresh', 'rename', 'delete']);
    expect(PROFILE_MENU_ITEMS.map(item => item.danger)).toEqual([false, false, true]);
    expect(readFileSync('src/renderer-next/src/components/KnowledgeLibraryProfileCard.tsx', 'utf8'))
      .toMatch(/data-kb-profile-menu(?!-)/);
  });

  it('hides write operations and share for external sources', () => {
    const markup = card({ shareVisible: false, editable: false });
    expect(markup).not.toContain('分享知识库');
    expect(markup).not.toContain('编辑知识库信息');
    expect(readFileSync('src/renderer-next/src/components/KnowledgeLibraryProfileCard.tsx', 'utf8'))
      .toMatch(/const actions = shareVisible \|\| editable \? PROFILE_MENU_ITEMS : \[\];/);
  });

  it('guards menu keyboard activation against IME composition and restores trigger focus', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeLibraryProfileCard.tsx', 'utf8');
    expect(source).toContain('event.nativeEvent.isComposing || event.keyCode === 229');
    expect(source).toContain('keyboard.isComposing || keyboard.keyCode === 229');
    expect(source).toContain('trigger.current?.focus({ preventScroll: true })');
    expect(source).toMatch(/keyboard\.key === 'Escape'/);
  });
});
