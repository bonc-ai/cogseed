import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const rendererRoot = path.resolve(__dirname, '../../src/renderer');
const rendererNextRoot = path.resolve(__dirname, '../../src/renderer-next/src');

function files(dir: string, exts = ['.js']): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(dir, entry.name);
    return entry.isDirectory() ? files(target, exts) : exts.some(ext => entry.name.endsWith(ext)) ? [target] : [];
  });
}

describe('cognition renderer channels', () => {
  it('does not call retired asset IPC channels', () => {
    const forbidden = ['recall.assets.', 'recall.timeline.', 'recall.proofs.', 'recall.catalog.'];
    const hits = files(rendererRoot).flatMap(file => {
      const text = fs.readFileSync(file, 'utf8');
      return forbidden.filter(token => text.includes(token)).map(token => `${path.relative(rendererRoot, file)}: ${token}`);
    });
    expect(hits).toEqual([]);
  });

  it('keeps renderer-next free of retired 6-table and graph IPC channels', () => {
    const forbidden = [
      'cognition.ontology.snapshot',
      'cognition.ontology.command.commit',
      'cognition.ontology.graph.snapshot',
      'cognition.ontology.graph.generate',
    ];
    const hits = files(rendererNextRoot, ['.ts', '.tsx']).flatMap(file => {
      const text = fs.readFileSync(file, 'utf8');
      return forbidden.filter(token => text.includes(token)).map(token => `${path.relative(rendererNextRoot, file)}: ${token}`);
    });
    expect(hits).toEqual([]);
  });

  it('keeps the retired vanilla-JS cognition/recall frontend files physically deleted', () => {
    const retiredPaths = [
      'cognition-assets.css',
      'recall-local.css',
      'modules/cognition-activity.css',
      'modules/cognition-assets',
      'modules/cognition',
      'modules/personal-ontology.js',
      'modules/recall-projection-card.js',
      'modules/cognition-ontology.js',
      'modules/cognition-ontology.css',
      'modules/cognition-ontology-document.js',
      'modules/cognition-ontology-document.css',
      'modules/cognition-ontology-editor.js',
      'modules/cognition-ontology-graph.js',
      'modules/cognition-ontology-graph.css',
      'modules/cognition-ontology-selection.js',
    ];
    const remaining = retiredPaths.filter(rel => fs.existsSync(path.join(rendererRoot, rel)));
    expect(remaining).toEqual([]);
  });
});