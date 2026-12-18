import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(__dirname, '../..');

function read(rel: string) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function newChatScenarioOrder(html: string) {
  const row = html.match(/<div class="new-chat-scenarios" id="new-chat-scenarios">([\s\S]*?)<\/div>/);
  expect(row?.[1]).toBeTruthy();
  return [...row![1].matchAll(/data-scenario="([^"]+)"/g)].map((m) => m[1]);
}

function newChatScenarioRow(html: string) {
  const row = html.match(/<div class="new-chat-scenarios" id="new-chat-scenarios">([\s\S]*?)<\/div>/);
  expect(row?.[1]).toBeTruthy();
  return row![1];
}

describe('new chat home surface', () => {
  it('keeps the external agent entry while filtering voice input', () => {
    const html = read('src/renderer/index.html');

    expect(html).toContain('id="new-chat-external-agent-btn"');
    expect(html).toContain('data-i18n="new_chat.external_agent_entry"');
    expect(html).toContain('id="model-guard-slot"');
    // 首页不再有语音入口（外部 Agent 入口保留）。
    expect(html).not.toContain('id="new-chat-mic-btn"');
    // 注意：聊天输入框的语音转写（STT）mic 图标属于另一个表面，不在此断言范围。
  });

  it('uses the synced homepage shortcut set and order', () => {
    const html = read('src/renderer/index.html');

    expect(newChatScenarioOrder(html)).toEqual([
      'space_builder',
      'data',
      'ui_design',
      'seo_geo',
      'office',
      'rnd',
    ]);
    const scenarioRow = newChatScenarioRow(html);
    expect(scenarioRow).toContain('id="new-chat-secondary-actions"');
    expect(scenarioRow.indexOf('id="new-chat-secondary-actions"'))
      .toBeLessThan(scenarioRow.indexOf('data-scenario="space_builder"'));
    expect(html).not.toContain('data-scenario="goal"');
    expect(html).not.toContain('data-scenario="ecommerce"');
    expect(html).not.toContain('data-scenario="creation"');
  });

  it('keeps goal mode available as a shared secondary action', () => {
    const conversation = read('src/renderer/modules/conversation.js');

    expect(conversation).toContain("label: t('new_chat.quick.goal')");
    expect(conversation).toContain("className: 'new-chat-goal-mode-btn'");
    expect(conversation).toContain("void _applyEmptyStateScenario('goal')");
    expect(conversation).toContain("window.addEventListener('i18n-change', _renderEmptyStateSecondaryActions)");
  });

  it('exposes Library-aware picker copy and accessible skill chip removal', () => {
    const html = read('src/renderer/index.html');

    expect(html).toContain('placeholder="Type @ to choose agents, skills, connectors, Library files."');
    expect(html).toContain('data-i18n-title="chat.recipient_picker_title_with_library"');
    expect(html).toContain('data-i18n-aria-label="chat.chip_remove_title"');
    expect(html).toContain('data-ui-icon="x"');
    expect(html).toMatch(/id="chat-skill-chip"[\s\S]*?<button type="button" class="chip-close"[\s\S]*?data-i18n-aria-label="chat\.chip_remove_title"/);
    expect(html).not.toMatch(/id="chat-skill-chip"[\s\S]*?<span class="chip-close"/);
  });

  it('keeps only the visible rich composer in the keyboard and accessibility trees', () => {
    const conversation = read('src/renderer/modules/conversation.js');

    expect(conversation).toContain("textarea.setAttribute('aria-hidden', 'true')");
    expect(conversation).toContain('textarea.tabIndex = -1');
    expect(conversation).toContain("editor.setAttribute('aria-label', textarea.getAttribute('aria-label') || placeholder)");
  });
});
