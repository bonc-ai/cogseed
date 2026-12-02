/** USER/shared-memory migration and owning-entry authority only.
 * Sources stay byte-for-byte intact. V2 pins original segment identity before
 * writes; canonical fact correction retains that root via supersedesId. A
 * completed ledger never imports new legacy bytes or recreates a missing root.
 * Lock order is memory transaction -> cognition transition -> document lock.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { safeId, nowIso, writeTextAtomicSync } from '../../storage';
import { userMemoryFile, userProfileFile, userProfileMemoryMigrationMarkerFile, userSharedMemoryMigrationMarkerFile } from '../../paths';
import { parseMemoryRecordsContent, type MemoryRecord } from '../memory-records';
import { withCognitionMemoryTransaction } from '../cognition-memory-transaction';
import { withCognitionTransition } from '../cognition_bridge';
import { appendMigrationJournalEntry, createMigrationMappingEntry, createMigrationPhaseEntry } from '../cogseed_backend/migration-journal';
import { commitOntologyCommand, readOntologyDocument } from './ontology/service';
import type { OntologyAction } from './ontology/commands';
import type { OntologyAssertion, OntologyDocument } from './ontology/model';

export type MigratedMemoryScope = 'memory' | 'user';
type MemoryFact = OntologyAssertion & { object: Extract<OntologyAssertion['object'], { kind: 'literal' }> };
interface Mapping { sourceId: string; targetId: string; sourceSha256: string }
interface Ledger {
  version: 2; uid: string; scope: MigratedMemoryScope; at: string;
  sourceSha256: string; entries: number; mappings: Mapping[];
  complete: boolean; failedItems: string[]; created: string[];
}
export interface MemoryMigrationReport {
  at: string; uid: string; dryRun: boolean; alreadyMigrated: boolean;
  entries: number; plannedRecords: string[]; created: string[]; errors: string[];
}
export const memoryScopeIds = (scope: MigratedMemoryScope) => scope === 'memory'
  ? { module: 'mod-shared-memory', type: 'type-shared-memory', entity: 'ent-shared-memory', definition: 'def-shared-memory-fact' }
  : { module: 'mod-personal', type: 'type-person', entity: 'ent-user', definition: 'def-personal-memory-note' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sourceFile = (userId: string, scope: MigratedMemoryScope) => scope === 'memory' ? userMemoryFile(userId) : userProfileFile(userId);
export const memoryMigrationMarker = (userId: string, scope: MigratedMemoryScope) => scope === 'memory'
  ? userSharedMemoryMigrationMarkerFile(userId) : userProfileMemoryMigrationMarkerFile(userId);
function assertUser(userId: string): void {
  if (!safeId(userId) || userId.length > 80) throw new Error('invalid memory user id');
}
/** Missing receipts cannot turn retained legacy bytes back into authority.
 * Journal existence alone is sufficient to refuse fallback; even losing both
 * files leaves archived canonical migration roots as durable evidence. */
export function hasMemoryMigrationEvidence(userId: string, scope: MigratedMemoryScope): boolean {
  assertUser(userId);
  const marker = memoryMigrationMarker(userId, scope);
  if (fs.existsSync(marker) || fs.existsSync(marker + '.journal.json')) return true;
  try {
    const prefixes = [`assert-migrated-${scope}-`, `assert-${scope === 'memory' ? 'shared' : 'user'}-memory-`];
    return Object.values(readOntologyDocument(userId).records).some(record => factInScope(record, scope)
      && prefixes.some(prefix => record.id.startsWith(prefix)));
  } catch { return true; } // unreadable canonical state never authorizes fallback
}
function writeLedger(userId: string, scope: MigratedMemoryScope, ledger: Ledger): void {
  const file = memoryMigrationMarker(userId, scope);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomicSync(file, JSON.stringify(ledger, null, 2) + '\n');
}
function readMarker(userId: string, scope: MigratedMemoryScope): unknown {
  try { return JSON.parse(fs.readFileSync(memoryMigrationMarker(userId, scope), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
function factInScope(record: unknown, scope: MigratedMemoryScope): record is MemoryFact {
  const row = record as OntologyAssertion | undefined;
  const ids = memoryScopeIds(scope);
  return !!row && row.kind === 'assertion' && row.moduleId === ids.module
    && row.subjectId === ids.entity && row.definitionId === ids.definition
    && row.object.kind === 'literal' && row.object.valueType === 'text';
}
function validateRoots(ledger: Ledger, doc: OntologyDocument, requireAll: boolean): void {
  for (const mapping of ledger.mappings) {
    const record = doc.records[mapping.targetId];
    if (!record && !requireAll) continue;
    if (!factInScope(record, ledger.scope) || hash(String(record.object.value).trim()) !== mapping.sourceSha256)
      throw new Error(`migration ownership unavailable: ${mapping.targetId}`);
    // V2 new imports carry an immutable source reference. Historical v1 roots
    // have their explicitly recognized text-hash identity instead.
    if (!mapping.sourceId.startsWith('v1:') && !record.source.refs?.some(ref => ref.kind === 'legacy' && ref.id === originRef(mapping.sourceId)))
      throw new Error(`migration ownership mismatch: ${mapping.targetId}`);
  }
}
const originRef = (sourceId: string) => 'memory-origin-' + hash(sourceId).slice(0, 32);
function validateLedger(raw: unknown, userId: string, scope: MigratedMemoryScope): Ledger {
  const row = raw as Ledger;
  if (!row || row.version !== 2 || row.uid !== userId || row.scope !== scope || !row.at
    || !/^[a-f0-9]{64}$/.test(row.sourceSha256) || !Number.isInteger(row.entries) || row.entries < 0
    || !Array.isArray(row.mappings) || row.entries !== row.mappings.length
    || typeof row.complete !== 'boolean' || !Array.isArray(row.failedItems) || !row.failedItems.every(x => typeof x === 'string')
    || !Array.isArray(row.created) || !row.created.every(x => typeof x === 'string')
    || row.mappings.some(m => !m || typeof m.sourceId !== 'string' || !m.sourceId || typeof m.targetId !== 'string'
      || !/^[a-f0-9]{64}$/.test(m.sourceSha256))
    || new Set(row.mappings.map(m => m.sourceId)).size !== row.mappings.length
    || new Set(row.mappings.map(m => m.targetId)).size !== row.mappings.length
    || (row.complete && row.failedItems.length)) throw new Error('invalid memory migration ledger');
  for (const m of row.mappings) {
    const expected = m.sourceId.startsWith('v1:') ? m.sourceId.slice(3) : `assert-migrated-${scope}-${hash(m.sourceId).slice(0, 32)}`;
    if (m.targetId !== expected) throw new Error('invalid memory migration mapping');
  }
  return row;
}
function sourceSnapshot(userId: string, scope: MigratedMemoryScope): { digest: string; entries: MemoryRecord[]; mappings: Mapping[] } {
  let raw = '';
  try { raw = fs.readFileSync(sourceFile(userId, scope), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const digest = hash(raw);
  const entries: MemoryRecord[] = [];
  const mappings: Mapping[] = [];
  const sourceIds = new Set<string>();
  raw.split(/\n?§\n?/).forEach((segment, index) => {
    const loaded = parseMemoryRecordsContent(segment);
    if (loaded.corruptMetadata || loaded.degradedMetadata) throw new Error('unverified memory source metadata');
    for (const record of loaded.records) {
      // Bare text loader IDs are random. Pin source snapshot + segment index;
      // only a verified header provides an actual original record identity.
      const sourceId = segment.trim().startsWith('<!-- cogseed-agent-memory:v1 ')
        ? `record:${record.recordId}` : `legacy:${digest}:${index}`;
      if (sourceIds.has(sourceId)) throw new Error('duplicate memory source identity');
      sourceIds.add(sourceId);
      if (!(record.independent || !record.sources.length) || !record.text.trim()) continue;
      const targetId = `assert-migrated-${scope}-${hash(sourceId).slice(0, 32)}`;
      mappings.push({ sourceId, targetId, sourceSha256: hash(record.text.trim()) });
      entries.push({ ...record, recordId: targetId });
    }
  });
  return { digest, entries, mappings };
}
function adaptV1(userId: string, scope: MigratedMemoryScope, raw: unknown, doc: OntologyDocument): Ledger {
  const old = raw as { version?: number; uid?: string; at?: string; entries?: number; created?: string[]; failedItems?: unknown[]; errors?: unknown[] };
  if (old?.version !== 1 || old.uid !== userId || typeof old.at !== 'string' || !Number.isInteger(old.entries)
    || !Array.isArray(old.created) || !old.created.every(id => typeof id === 'string') || old.failedItems?.length || old.errors?.length)
    throw new Error('unsupported or failed memory migration marker');
  const snapshot = sourceSnapshot(userId, scope);
  const prefix = `assert-${scope === 'memory' ? 'shared' : 'user'}-memory-`;
  const targets = new Set(snapshot.entries.map(entry => prefix + hash(entry.text.trim()).slice(0, 16)));
  for (const id of old.created) if (id.startsWith(prefix)) targets.add(id);
  if (targets.size !== old.entries) throw new Error('old memory marker has incomplete or ambiguous identities');
  const mappings = [...targets].map(targetId => {
    const record = doc.records[targetId];
    if (!factInScope(record, scope) || targetId !== prefix + hash(String(record.object.value).trim()).slice(0, 16))
      throw new Error('old memory marker target unavailable');
    return { sourceId: `v1:${targetId}`, targetId, sourceSha256: hash(String(record.object.value).trim()) };
  });
  return { version: 2, uid: userId, scope, at: old.at, sourceSha256: snapshot.digest,
    entries: mappings.length, mappings, complete: true, failedItems: [], created: old.created };
}
/** Reads never treat marker existence as success. Invalid/pending markers
 * throw: callers must fail closed, without falling back to legacy bodies. */
export function readMigratedMemoryAuthority(userId: string, scope: MigratedMemoryScope): { ledger: Ledger; document: OntologyDocument; facts: OntologyAssertion[] } | undefined {
  assertUser(userId);
  const raw = readMarker(userId, scope);
  if (raw === undefined) {
    if (hasMemoryMigrationEvidence(userId, scope)) throw new Error('memory migration marker missing; legacy fallback refused');
    return undefined;
  }
  const document = readOntologyDocument(userId);
  const ledger = (raw as { version?: number })?.version === 1 ? adaptV1(userId, scope, raw, document) : validateLedger(raw, userId, scope);
  if (!ledger.complete || ledger.failedItems.length) throw new Error('memory migration incomplete');
  validateRoots(ledger, document, true);
  const ids = memoryScopeIds(scope);
  const visible = [ids.module, ids.definition, ids.entity].every(id => document.records[id]?.status === 'active' && document.records[id]?.access === 'task');
  const facts = visible ? Object.values(document.records).filter((record): record is OntologyAssertion => factInScope(record, scope)
    && record.status === 'active' && record.access === 'task' && record.certainty !== 'unknown') : [];
  return { ledger, document, facts };
}

/** Both thin migration adapters supply their existing ontology seed schema. */
export async function migrateMemoryAuthority(userId: string, scope: MigratedMemoryScope, options: { dryRun: boolean },
  plannedActions: (doc: OntologyDocument, entries: MemoryRecord[]) => OntologyAction[]): Promise<MemoryMigrationReport> {
  assertUser(userId);
  return withCognitionMemoryTransaction(userId, () => withCognitionTransition(userId, async () => {
    const report: MemoryMigrationReport = { at: nowIso(), uid: userId, dryRun: options.dryRun, alreadyMigrated: false,
      entries: 0, plannedRecords: [], created: [], errors: [] };
    let ledger: Ledger | undefined;
    try {
      const raw = readMarker(userId, scope);
      const doc = readOntologyDocument(userId);
      if (raw === undefined && hasMemoryMigrationEvidence(userId, scope))
        throw new Error('memory migration marker missing; re-import refused');
      if (raw !== undefined) {
        ledger = (raw as { version?: number })?.version === 1 ? adaptV1(userId, scope, raw, doc) : validateLedger(raw, userId, scope);
        report.entries = ledger.entries;
        if (ledger.complete) {
          validateRoots(ledger, doc, true);
          report.alreadyMigrated = true;
          if (!options.dryRun && (raw as { version: number }).version === 1) writeLedger(userId, scope, ledger);
          return report;
        }
      }
      const snapshot = sourceSnapshot(userId, scope);
      if (ledger && (ledger.sourceSha256 !== snapshot.digest || JSON.stringify(ledger.mappings) !== JSON.stringify(snapshot.mappings)))
        throw new Error('pending memory migration source changed');
      ledger ??= { version: 2, uid: userId, scope, at: report.at, sourceSha256: snapshot.digest, entries: snapshot.entries.length,
        mappings: snapshot.mappings, complete: false, failedItems: [], created: [] };
      report.entries = ledger.entries;
      validateRoots(ledger, doc, false);
      const actions = plannedActions(doc, snapshot.entries).map(action => {
        if (action.intent !== 'create') return action;
        const mapping = ledger!.mappings.find(m => m.targetId === action.recordId);
        return mapping ? { ...action, sourceRefs: [{ kind: 'legacy' as const, id: originRef(mapping.sourceId) }] } : action;
      });
      report.plannedRecords = actions.map(a => String(a.recordId));
      if (options.dryRun) return report;
      // Record intent before any canonical writes. If the process dies after a
      // commit, retries validate these same IDs, including archived originals.
      ledger.failedItems = ledger.mappings.filter(m => !doc.records[m.targetId]).map(m => m.sourceId);
      writeLedger(userId, scope, ledger);
      const journal = memoryMigrationMarker(userId, scope) + '.journal.json';
      const journalScope = { userId, sourceSessionId: `memory-${scope}`, targetSessionId: `ontology-${scope}`, sourceSchemaVersion: 1, targetSchemaVersion: 2 };
      for (const m of ledger.mappings) await appendMigrationJournalEntry(journal, createMigrationMappingEntry(journalScope,
        { sourceId: m.sourceId, targetId: m.targetId, sourceKind: 'memory', targetKind: 'assertion', deterministicKey: m.sourceSha256 }, ledger.at));
      await appendMigrationJournalEntry(journal, createMigrationPhaseEntry(journalScope, 'write', 'running', report.at));
      // Command limit is 50 actions. Each batch is atomic and replayable; the
      // durable mapping covers even batches not yet attempted.
      for (let offset = 0; offset < actions.length; offset += 50) {
        const batch = actions.slice(offset, offset + 50);
        const current = readOntologyDocument(userId);
        const commandId = 'memory-migration-' + hash(JSON.stringify([scope, snapshot.digest, batch])).slice(0, 32);
        const result = await commitOntologyCommand(userId, { commandId, expectedRevision: current.revision, actions: batch });
        report.created.push(...result.receipt.changedIds);
        ledger.created = [...new Set([...ledger.created, ...result.receipt.changedIds])];
      }
      validateRoots(ledger, readOntologyDocument(userId), true);
      ledger.complete = true;
      ledger.failedItems = [];
      await appendMigrationJournalEntry(journal, createMigrationPhaseEntry(journalScope, 'verify', 'completed', report.at));
      writeLedger(userId, scope, ledger);
    } catch (error) {
      report.errors.push((error as Error).message);
      if (ledger && !options.dryRun && !ledger.complete) {
        ledger.failedItems = [...new Set([...ledger.failedItems, ...ledger.mappings.map(m => m.sourceId)])];
        try { writeLedger(userId, scope, ledger); } catch (failure) { report.errors.push((failure as Error).message); }
      }
    }
    return report;
  }));
}
export function verifyMemoryAuthority(userId: string, scope: MigratedMemoryScope): { ok: boolean; checked: number; errors: string[] } {
  try {
    const authority = readMigratedMemoryAuthority(userId, scope);
    if (!authority) throw new Error('migration marker missing');
    return { ok: true, checked: authority.ledger.entries, errors: [] };
  } catch (error) { return { ok: false, checked: 0, errors: [(error as Error).message] }; }
}
