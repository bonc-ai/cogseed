import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  KNOWLEDGE_INJECTION_HOME_WHITELIST,
  KNOWLEDGE_INJECTION_SOURCES,
} from '../../../src/main/features/knowledge/injection-sources';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const LEGACY_MARKERS = [
  'listAbilityAssets',
  'loadAssetProfileEntriesWithAvailability',
  'formatMemoryForSystemPrompt',
  'formatRoleProfileForSystemPrompt',
  'metacognition.readContent',
];

const PROMPT_ASSEMBLY_FILES = [
  'src/main/model/core-agent/runner.ts',
  'src/main/features/recall/context-projection.ts',
  'src/main/features/recall/prompt-injection.ts',
  'src/main/features/recall/profile-block.ts',
  'src/main/features/memory.ts',
  'src/main/features/kstar/forecast-commit.ts',
  'src/main/features/personal_ontology_contract.ts',
  'src/main/features/spaces.ts',
  'src/main/features/reflection-orchestrator.ts',
  'src/main/features/metacognition.ts',
  'src/main/model/core-agent/skill-registry.ts',
];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    // Registry modules are written POSIX-style; report walked paths the same way
    // so the containment check means the same thing on Windows.
    else if (entry.name.endsWith('.ts')) out.push(rel.split(path.sep).join('/'));
  }
  return out;
}

describe('knowledge injection source registry', () => {
  it('only ontology and skill may be whitelisted as knowledge homes', () => {
    for (const source of KNOWLEDGE_INJECTION_SOURCES) {
      if (source.status === 'allowed') {
        expect(KNOWLEDGE_INJECTION_HOME_WHITELIST).toContain(source.home);
      }
    }
  });

  it('every registered legacy path still exists and names its migration phase', () => {
    for (const source of KNOWLEDGE_INJECTION_SOURCES.filter((row) => row.status === 'legacy')) {
      expect(source.migration).not.toBe('keep');
      for (const file of source.modules) {
        const text = read(file);
        expect(text.length).toBeGreaterThan(0);
        if (source.markers.some((marker) => text.includes(marker))) continue;
        throw new Error(`registry marker missing: ${source.id} in ${file}; update the registry`);
      }
    }
  });

  it('prompt assembly files do not introduce unregistered legacy sources', () => {
    const registeredFiles = new Set(KNOWLEDGE_INJECTION_SOURCES.flatMap((source) => source.modules));
    for (const file of PROMPT_ASSEMBLY_FILES) {
      const text = read(file);
      const hits = LEGACY_MARKERS.filter((marker) => text.includes(marker));
      if (hits.length) expect(registeredFiles).toContain(file);
    }
  });

  it('prompt assembly does not read old recall collections', () => {
    for (const file of PROMPT_ASSEMBLY_FILES) {
      const text = read(file);
      for (const collection of ['candidates', 'views']) {
        expect(text).not.toMatch(new RegExp(`['"]${collection}['"]`));
      }
    }
  });

  it('metacognition has no automatic main-chat prompt caller', () => {
    const roots = ['src/main', 'src/core-agent/src'];
    const callers = roots.flatMap((root) => walk(root))
      .filter((file) => !file.endsWith('metacognition.ts'))
      .filter((file) => read(file).includes('metacognition.formatForSystemPrompt'));
    expect(callers).toEqual([]);
  });

  it('narrow legacy entrypoints only live in registered modules', () => {
    const files = walk('src/main').filter((file) => file !== 'src/main/features/knowledge/injection-sources.ts');
    const registered = new Set(KNOWLEDGE_INJECTION_SOURCES.flatMap((source) => source.modules));
    for (const marker of [
      'loadAssetProfileEntriesWithAvailability',
      'formatRoleProfileForSystemPrompt',
      'formatMemoryForSystemPrompt',
      'metacognition.formatForSystemPrompt',
    ]) {
      for (const file of files.filter((candidate) => read(candidate).includes(marker))) {
        expect(registered).toContain(file);
      }
    }
  });
});
