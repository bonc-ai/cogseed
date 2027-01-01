import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = join(__dirname, '../../src');
const translations = (language: string): Record<string, string> =>
  JSON.parse(readFileSync(join(root, 'renderer/locales', language + '.json'), 'utf8'));
const variables = (text: string) => [...new Set(text.match(/\{\w+\}/g))].sort();

it('keeps Japanese and Portuguese translations and variables for literal calls and dynamic task states', () => {
  const folder = join(root, 'renderer-next/src');
  const english = translations('en');
  const keys = new Set<string>();
  for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(join(folder, file), 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const fn = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        const key = node.arguments[0];
        // Local aliases without a global translation (e.g. graph labels) belong to their own adapters.
        if (ts.isIdentifier(fn) && fn.text === 't' && key && ts.isStringLiteralLike(key)
          && Object.hasOwn(english, key.text)) keys.add(key.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(keys.has('action_approval.approve_once')).toBe(true);
  // State names are selected from task and connector receipts at runtime.
  const families = [
    'run_center.status_', 'run_center.actor_', 'run_center.activity_', 'run_center.delivery_',
    'run_center.source_', 'run_center.time_', 'run_center.conflict_type_', 'run_center.conflict_status_',
    'run_center.review_decision_', 'run_center.error_help_', 'run_center.agent_health_', 'run_center.agent_filter_',
    'rendererNext.runCenter.column.', 'rendererNext.p3394.transport.', 'rendererNext.contacts.sendReason.',
    'rendererNext.connections.connectorStatus.', 'rendererNext.connections.security.',
    'composer.continue_reason.', 'composer.form_reason.', 'personal_bot.routine_phase.', 'personal_bot.routine_reason.',
  ];
  for (const key of Object.keys(english)) {
    if (families.some(prefix => key.startsWith(prefix))) keys.add(key);
  }
  for (const locale of ['ja', 'pt']) {
    const table = translations(locale);
    const invalid = [...keys].filter(key => !table[key]?.trim()
      || variables(table[key]).join() !== variables(english[key]).join());
    expect(invalid, locale).toEqual([]);
  }
});
