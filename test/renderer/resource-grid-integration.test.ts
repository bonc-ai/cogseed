import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const rendererRoot = resolve(__dirname, '../../src/renderer');
const read = (file: string) => readFileSync(resolve(rendererRoot, file), 'utf8');

describe('shared resource grid integration', () => {
  it('uses the shared grid in every requested real page', () => {
    const index = read('index.html');
    expect(index).toContain('class="agents-grid ui-resource-grid"');
    expect(index).toContain('class="skills-grid ui-resource-grid"');
    expect(index.match(/class="connectors-grid ui-resource-grid"/g)).toHaveLength(2);

    const workspace = read('modules/workspace.js');
    expect(workspace).toContain('ws-space-grid ui-resource-grid');
    // S5 FR-003：「角色模板」分组退场，内置场景与平台模板共用同一个场景网格。
    expect(workspace.match(/ws-template-grid[^"`]*ui-resource-grid/g)).toHaveLength(1);
    expect(read('modules/auto.js')).toContain('auto-tpl-grid ui-resource-grid');
    expect(read('modules/agents.js')).toContain('agents-source-section-grid ui-resource-grid');
    expect(read('modules/skills.js').match(/skills-source-section-grid ui-resource-grid/g)).toHaveLength(3);
  });

  it('keeps the responsive layout contract in shared production CSS', () => {
    const css = read('ui-components.css');

    const rule = css.slice(css.indexOf('.ui-resource-grid {'), css.indexOf('.ui-resource-card {'));
    expect(rule).toContain('repeat(auto-fill');
    expect(rule).toContain('var(--card-width-min)');
    expect(rule).toContain('var(--card-grid-gap)');
    expect(rule).toContain('max-width: var(--card-grid-width-max)');
    expect(rule).toContain('align-items: stretch');
    expect(rule).toContain('.ui-resource-grid[class] > *');
    expect(rule).toContain('max-width: none');
    expect(css).toMatch(/\.ui-resource-card--standard\s*{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*padding:\s*var\(--space-4\);/s);
    expect(css).toContain('.ui-resource-card__actions');

  });
});
