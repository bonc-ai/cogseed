import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const rendererRoot = path.resolve(__dirname, '../../src/renderer');
const rendererNextRoot = path.resolve(__dirname, '../../src/renderer-next/src');
const cognitionRoot = path.join(rendererRoot, 'modules/cognition-assets');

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

  it('does not reference the removed asset library controller', () => {
    const hits = files(cognitionRoot).filter(file => fs.readFileSync(file, 'utf8').includes('NS.library'));
    expect(hits.map(file => path.relative(cognitionRoot, file))).toEqual([]);
  });

  it('uses the canonical cognition read channels for versions and usage', () => {
    const core = fs.readFileSync(path.join(cognitionRoot, 'core.js'), 'utf8');
    expect(core).toContain('cognition.assets.versions.list');
    expect(core).toContain('cognition.assets.usage.list');
  });
});