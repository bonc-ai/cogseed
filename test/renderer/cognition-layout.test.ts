import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

function ruleFor(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{`).exec(source);
  if (!match) return '';
  const open = source.indexOf('{', match.index);
  const close = source.indexOf('}', open);
  return open < 0 || close < 0 ? '' : source.slice(open + 1, close)
    .replace(/\s+/g, ' ')
    .replace(/\s*:\s*/g, ': ')
    .replace(/\s*;\s*/g, '; ')
    .trim();
}

describe('cognition page layout frame', () => {
  const shared = read('src/renderer/cognition-assets.css');
  const settings = read('src/renderer/modules/cognition-assets/settings.css');
  const prototype = read('src/renderer/modules/cognition-assets/prototype.css');
  const ontology = read('src/renderer/modules/cognition-ontology-document.css');
  const views = read('src/renderer/modules/cognition-assets/views.js');

  it('defines one shared page inset for all cognition pages', () => {
    const frame = ruleFor(shared, '#ca-root');
    expect(frame).toContain('--cognition-page-top: 18px;');
    expect(frame).toContain('--cognition-page-inline: 28px;');
    expect(frame).toContain('--cognition-page-bottom: 12px;');
  });

  it('keeps the skill page inside the same frame without a nested inset', () => {
    expect(views).toContain('class="ca-skill-page"');
    expect(ruleFor(shared, '#ca-root .ca-scroll.ca-layout-skill > .wrap')).toContain('padding: 0;');
    const skill = ruleFor(shared, '#ca-root .ca-skill-page');
    expect(skill).toContain('padding: var(--cognition-page-top) var(--cognition-page-inline) var(--cognition-page-bottom);');
  });

  it('removes the settings narrow column and applies the shared frame', () => {
    const shell = ruleFor(settings, '#ca-root #ca-scroll.ca-layout-settings .ca-settings-page .ca-settings-shell');
    expect(shell).toContain('max-width: none;');
    expect(shell).not.toContain('1120px');
    const page = ruleFor(prototype, '#ca-root #ca-scroll:is(.ca-layout-activity,.ca-layout-overview,.ca-layout-settings) .ca-settings-page');
    expect(page).toContain('padding: var(--cognition-page-top) var(--cognition-page-inline) var(--cognition-page-bottom);');
    expect(page).not.toContain('1900');
  });

  it('keeps the ontology directory full width and on the shared inset', () => {
    const scroll = ruleFor(ontology, '#ca-root .ontology-workspace.ont-prototype .ont-directory-compact .ont-library-scroll');
    expect(scroll).toContain('padding: var(--cognition-page-top) var(--cognition-page-inline) var(--cognition-page-bottom);');
    expect(scroll).toContain('max-width: none;');
    expect(scroll).not.toContain('1440px');
  });

  it('keeps the approval page on the same shared inset', () => {
    const page = ruleFor(prototype, '#ca-root #ca-scroll:is(.ca-layout-activity,.ca-layout-overview,.ca-layout-settings) :is(.ca-activity-page,.ca-library-page)');
    expect(page).toContain('padding: var(--cognition-page-top) var(--cognition-page-inline) var(--cognition-page-bottom);');
  });
});
