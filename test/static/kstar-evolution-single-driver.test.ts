import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('KSTAR evolution single driver', () => {
  it('boots KSTAR nightly evolution instead of capture sweep or capture recovery', () => {
    const index = read('src/main/index.ts');
    expect(index).toContain("registerDeferred('kstar:nightly-evolution'");
    expect(index).not.toContain("registerDeferred('recall:nightly-sweep'");
    expect(index).not.toContain("registerDeferred('recall:capture-recovery'");
    expect(index).not.toContain('startNightlyCaptureSweepLoop');
  });

  it('manual run goes through the KSTAR nightly console channel and automatic confirmation is off', () => {
    const ipc = read('src/main/ipc/index.ts');
    expect(ipc).toContain("'kstar.nightly.run'");
    expect(ipc).toContain("startNightlyEvolution(ctx.userId, 'manual'");
    expect(ipc).toContain('createNightlyRunOptions(ctx.userId');
    expect(ipc).not.toContain('runManualCaptureSweep(ctx.userId)');
    expect(ipc).not.toContain("'recall.captures.sweep.run'");
    expect(read('src/main/features/cognition/capture-settings.ts'))
      .toContain('automatic ontology confirmation is retired');
  });

  it('drives single-rail BOT nightly evolution without retired capture or evolution-card loops', () => {
    const nightly = read('src/main/features/kstar/nightly-evolution.ts');
    expect(nightly).toContain('sweepOntologyObservations');
    expect(nightly).toContain('sweepSkillObservations');
    expect(nightly).toContain('runCognitionScan');
    expect(nightly).toContain('runBotEnvelopeReview');
    expect(fs.existsSync(path.join(ROOT, 'src/main/features/kstar/nightly-extraction.ts'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'src/main/features/recall/capture-service.ts'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'src/main/features/kstar/task-closure.ts'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'src/main/features/kstar/evolution-card.ts'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'src/main/features/kstar/requirement-closure.ts'))).toBe(false);
  });

  it('has no production import of deleted nightly scan or crystallization modules', () => {
    const files = sourceFiles(path.join(ROOT, 'src/main'));
    const offenders = files.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return /from ['"].*\/nightly-learning-scan['"]/.test(text)
        || /import\(['"].*\/nightly-learning-scan['"]\)/.test(text)
        || /from ['"].*\/crystallization['"]/.test(text)
        || /import\(['"].*\/crystallization['"]\)/.test(text);
    });
    expect(offenders).toEqual([]);
  });

  it('ships the ontology skill KSTAR reference with the host-driven contract', () => {
    const doc = read('resources/builtin/system/skills/personal-ontology-candidate-builder/references/kstar-evolution.md');
    expect(doc).toContain('宿主侧演进');
    expect(doc).toContain('pre-image');
    expect(doc).not.toContain('至少 3 条可信 KSTAR episode');
    expect(doc).not.toContain('EvolutionCampaign（回放/回归');
    expect(doc).not.toContain('auto_adopt=false（候选不自动生效）');
  });
});
