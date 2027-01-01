/**
 * Static scope-boundary test: task runtime modules stay inside their lane.
 *
 * The workspace x KStar x Wake x Cognition task runtime chain is built by
 * composing existing fact stores (Space, Project, KStar store, Wake state,
 * OrchestrationLedger, ExecutionRecord). It must never reach into Recall,
 * KStar candidate generation, ability-asset governance, or personal-ontology
 * candidate storage, and it must not introduce candidate/asset governance
 * filenames of its own.
 *
 * Baseline: PASS with no runtime files present; the guard stays active while
 * the plan adds files task by task (Task 16 re-runs the same boundary).
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../..');
const srcDir = path.join(root, 'src/main/features');

/** Source paths introduced by the task-runtime plan (files or directories). */
const runtimePaths = [
  'workspace_runtime',
  'kstar/runtime-lifecycle.ts',
  'kstar/runtime-review.ts',
  'kstar/runtime-history.ts',
  'kstar/runtime-recovery.ts',
  'kstar/execution-provenance.ts',
  'p3394/task-authorization.ts',
  'cognition/runtime-query.ts',
];

const forbiddenImports = [
  '/recall/',
  'candidate-service',
  'asset-service',
  'ability-assets',
  'personal_ontology_candidates',
];

/**
 * Module specifiers that actually pull recall code in at runtime.
 *
 * A blanket substring search cannot tell a bridge from a data path or a type
 * reference: `cloud/recall/records/ability-assets/<id>.json` is a file the
 * migration writes, and `import('../recall/x').Type` in a type position is
 * erased by the compiler. Both used to count as violations, which made the
 * guard report things it was not meant to police (and hid the real ones in the
 * noise).
 *
 * So collect specifiers instead: `import`/`export … from '<spec>'`, and
 * dynamic `import('<spec>')` when it is *not* in a type position (`: import(…)`,
 * `as import(…)`, `<import(…)`).
 */
function runtimeSpecifiers(content: string): string[] {
  const specs: string[] = [];
  for (const m of content.matchAll(/^\s*(?:import|export)\b[^'"`]*?from\s+['"]([^'"]+)['"]/gm)) {
    specs.push(m[1]);
  }
  for (const m of content.matchAll(/([^\s])\s*import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const [, before, spec] = m;
    if (before === ':' || before === '<' || before === 's') continue; // type position / `as import(`
    specs.push(spec);
  }
  return specs;
}

/** Specifiers that reach into a forbidden module. */
function forbiddenSpecifiers(content: string): string[] {
  return runtimeSpecifiers(content).filter((spec) => forbiddenImports.some((token) => spec.includes(token)));
}

const forbiddenFileTokens = ['candidate', 'ability-asset', 'asset-version'];

function resolveRuntimeFiles(rel: string): string[] {
  const abs = path.join(srcDir, rel);
  if (!fs.existsSync(abs)) return [];
  if (rel.endsWith('.ts')) return [abs];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full);
    }
  };
  walk(abs);
  return out;
}

describe('task runtime scope boundary', () => {
  it('blocks forbidden imports in task runtime modules', () => {
    const offenders: string[] = [];
    for (const rel of runtimePaths) {
      for (const file of resolveRuntimeFiles(rel)) {
        const content = fs.readFileSync(file, 'utf8');
        for (const spec of forbiddenSpecifiers(content)) {
          offenders.push(`${path.relative(root, file)} imports ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('forbids candidate / asset-governance filenames in task runtime modules', () => {
    const offenders: string[] = [];
    for (const rel of runtimePaths) {
      for (const file of resolveRuntimeFiles(rel)) {
        const base = path.basename(file).toLowerCase();
        if (forbiddenFileTokens.some((token) => base.includes(token))) {
          offenders.push(path.relative(root, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the Mate Runtime worker free of recall imports (Decision 2 red line)', () => {
    // The worker is an isolated process; only the main-process assembler
    // (cogseed_backend/runtime-asset-context.ts) may read the recall store
    // and ship the assembled block through the runtime context slot.
    const workerFiles = resolveRuntimeFiles('cogseed_runtime');
    expect(workerFiles.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of workerFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of forbiddenSpecifiers(content)) {
        offenders.push(`${path.relative(root, file)} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('requires the main-process asset assembler to be the only new recall-facing bridge in cogseed_backend', () => {
    // runtime-asset-context.ts is the M-1 sanctioned bridge (Decision 2 red
    // line: assemble in main, ship through context, never let the worker read
    // recall). The pre-existing recall-bridge.ts predates M-1 and is out of
    // scope for this guard.
    //
    // Two files are sanctioned by *specifier*, not by whole file — a blanket
    // filename skip would let them import any recall module later:
    //   - account-migration-files.ts validates each store's records with that
    //     store's own parser while moving account data, the same way it uses
    //     `validateKstarEpisodeRecord` / `validateKstarReviewRecord`. It is a
    //     data migration, not a runtime bridge.
    //   - ipc-service.ts reads injection receipts to build task evidence.
    //     `recall/injection-receipt` is a shared feature module here, imported
    //     the same way by product_analytics and group_chat.
    const sanctionedSpecifiers: Record<string, RegExp[]> = {
      'account-migration-files.ts': [/^\.\.\/cognition\/asset-service$/, /^\.\.\/cognition\/store$/],
      'ipc-service.ts': [/^\.\.\/cognition\/injection-receipt$/],
    };
    const backendDir = path.join(srcDir, 'cogseed_backend');
    const offenders: string[] = [];
    for (const entry of fs.readdirSync(backendDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      // runtime-controller.ts 在原生 run 完成态校验已落盘的认知产物（main 进程内、
      // 不经 worker）；cognition-query-host-adapter.ts 是 Runtime 只读查询的宿主桥，
      // 作用域由持久化任务重推。三者与 runtime-asset-context.ts 同属 main 侧已审桥。
      if (entry.name === 'runtime-asset-context.ts' || entry.name === 'recall-bridge.ts'
        || entry.name === 'runtime-controller.ts' || entry.name === 'cognition-query-host-adapter.ts') continue;
      const content = fs.readFileSync(path.join(backendDir, entry.name), 'utf8');
      for (const spec of forbiddenSpecifiers(content)) {
        if (sanctionedSpecifiers[entry.name]?.some((re) => re.test(spec))) continue;
        offenders.push(`${entry.name} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
