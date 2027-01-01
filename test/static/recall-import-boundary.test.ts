import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const MAIN_ROOT = path.join(ROOT, 'src/main');
const RECALL_DIR = path.join(MAIN_ROOT, 'features/recall');
const KSTAR_DIR = path.join(MAIN_ROOT, 'features/kstar');

const IMPORT_RE = /(?:from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\))/g;

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) out.push(full);
  }
  return out;
}

const RETIRED_LEGACY_KSTAR_FILES = [
  'commander-context.ts',
  'control-service.ts',
  'episode-builder.ts',
  'episode-store.ts',
  'evolution-card.ts',
  'evolution-evaluate.ts',
  'evolution-ontology-md.ts',
  'evolution-ontology.ts',
  'evolution-skill.ts',
  'failure-service.ts',
  'formation-adapter.ts',
  'formation-consumer.ts',
  'formation-receiver.ts',
  'formation-recovery.ts',
  'formation-submission-store.ts',
  'host-tool-escalation.ts',
  'improvement-outcome.ts',
  'knowledge-audit.ts',
  'lifecycle-adapter.ts',
  'nightly-extraction.ts',
  'projection-decision-service.ts',
  'requirement-closure.ts',
  'requirement-store.ts',
  'review-reaction.ts',
  'review-service.ts',
  'skip-audit.ts',
  'task-aggregate.ts',
  'task-closure.ts',
  'task-owned-review.ts',
  'trace.ts',
] as const;

describe('recall directory retirement and single-rail BOT KSTAR boundary', () => {
  it('keeps src/main/features/recall/ completely retired (0 files) with zero imports across src/main', () => {
    expect(fs.existsSync(RECALL_DIR), 'src/main/features/recall/ must not exist').toBe(false);

    const offenders: string[] = [];
    for (const file of walkSourceFiles(MAIN_ROOT)) {
      const content = fs.readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      IMPORT_RE.lastIndex = 0;
      while ((match = IMPORT_RE.exec(content))) {
        const spec = match[1] || match[2] || match[3];
        if (/(?:^|\/)recall(?:\/|$)/.test(spec)) {
          offenders.push(`${path.relative(ROOT, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps all retired legacy KSTAR 4-table writers deleted and unreferenced across src/main', () => {
    for (const rel of RETIRED_LEGACY_KSTAR_FILES) {
      expect(fs.existsSync(path.join(KSTAR_DIR, rel)), `retired kstar file still exists: ${rel}`).toBe(false);
    }

    const retiredStems = RETIRED_LEGACY_KSTAR_FILES.map((name) => name.replace(/\.ts$/, ''));
    const offenders: string[] = [];
    for (const file of walkSourceFiles(MAIN_ROOT)) {
      const content = fs.readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      IMPORT_RE.lastIndex = 0;
      while ((match = IMPORT_RE.exec(content))) {
        const spec = match[1] || match[2] || match[3];
        for (const stem of retiredStems) {
          if (new RegExp(`(?:^|/)kstar/${stem}(?:\\.ts)?$`).test(spec)
            || (file.startsWith(KSTAR_DIR + path.sep) && new RegExp(`^\\./${stem}(?:\\.ts)?$`).test(spec))) {
            offenders.push(`${path.relative(ROOT, file)} -> ${spec}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps BOT-native KSTAR core writers bound strictly to BotTaskKstarEnvelope', () => {
    const botNativeWriters = [
      'src/main/features/kstar/bot-kstar-harness.ts',
      'src/main/features/kstar/bot-kstar-review.ts',
      'src/main/features/kstar/evolution-ontology-observation.ts',
      'src/main/features/kstar/evolution-skill-observation.ts',
      'src/main/features/kstar/observability-metrics.ts',
      'src/main/features/kstar/nightly-evolution.ts',
    ];
    const forbiddenLegacyStores = ['episode-store', 'requirement-store', 'review-service', 'evolution-card'];
    const offenders: string[] = [];
    for (const rel of botNativeWriters) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const legacy of forbiddenLegacyStores) {
        if (new RegExp(`['"]\\./${legacy}(?:\\.ts)?['"]`).test(content)) {
          offenders.push(`${rel} imports ./${legacy}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
