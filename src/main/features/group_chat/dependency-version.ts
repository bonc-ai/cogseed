/**
 * Durable dependency-version evidence for one root run.
 *
 * A delivery witness is the host-verified identity of one settled result: the
 * persisted message id and turn id plus the content-addressed published-output
 * snapshot digests the relay actually read. Message prose is never version
 * evidence, and a `latest_attempt` number/status is not a witness either.
 *
 * A consumption record freezes which upstream witnesses a downstream turn
 * received before it ran. It lives in the run file (not in the model prompt),
 * so a later upstream publication can be compared with the exact version that
 * was consumed even after a restart or another process replay.
 *
 * Reconciliation only marks the old consumption as history. It never reopens a
 * completed actor, changes a run terminal, or enqueues a replacement turn.
 * Ledgers are optional: a run written before this module existed must remain
 * readable, and missing evidence means "unverified", never "fresh".
 */

export const DEPENDENCY_VERSION_LEDGER_VERSION = 1 as const;

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export interface DependencyFileVersion {
  /** Published basename; never a path. */
  name: string;
  /** sha256 of the exact published bytes (also the immutable snapshot dir). */
  version: string;
}

/**
 * The immutable identity of one verified delivery. `step_id` is the workflow
 * or direct-plan step in this run; `agent_id` is its stable actor id (display
 * names never take part in identity).
 */
export interface DependencyDeliveryVersion {
  step_id: string;
  agent_id: string;
  message_id: string;
  turn_id: string;
  files: DependencyFileVersion[];
  /** Confirmed artifact ids. Empty is a valid text-only delivery. */
  artifacts: string[];
}

/** What one downstream turn received before it produced its own result. */
export interface DependencyVersionConsumption {
  step_id: string;
  agent_id: string;
  turn_id: string;
  inputs: DependencyDeliveryVersion[];
  recorded_at: string;
}

export type DependencyVersionSupersessionReason =
  | 'upstream_republished'
  | 'upstream_superseded';

/**
 * Durable record that one consumption was based on a version that is no
 * longer current. It keeps both the consumed (old) witness and the current
 * witness so the original delivery stays traceable without rewriting it.
 */
export interface DependencyVersionSupersession {
  step_id: string;
  agent_id: string;
  turn_id: string;
  /** The old downstream delivery message, when the run already had one. */
  delivery_message_id?: string;
  at: string;
  reason: DependencyVersionSupersessionReason;
  input: DependencyDeliveryVersion;
  current?: DependencyDeliveryVersion;
}

/**
 * Optional top-level RunRecord field. `version` is a closed schema version:
 * unknown values must be rejected rather than silently read as fresh.
 */
export interface DependencyVersionLedger {
  version: 1;
  consumptions: DependencyVersionConsumption[];
  supersessions: DependencyVersionSupersession[];
}

export type DependencyVersionState = 'current' | 'superseded' | 'unverified';

export interface DependencyVersionStanding {
  step_id: string;
  agent_id: string;
  turn_id: string;
  /** The delivery message of this consumption's turn, when one exists. */
  message_id?: string;
  state: DependencyVersionState;
  reason?:
    | DependencyVersionSupersessionReason
    | 'upstream_unverified';
  input?: DependencyDeliveryVersion;
  current?: DependencyDeliveryVersion;
}

function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && SAFE_ID.test(value);
}

function textId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function filename(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\');
}

function isFileVersion(value: unknown): value is DependencyFileVersion {
  return plain(value)
    && onlyKeys(value, ['name', 'version'])
    && filename(value.name)
    && typeof value.version === 'string' && SHA256.test(value.version);
}

function isTextVersion(value: unknown): value is string {
  return textId(value) && value.length <= 128;
}

/** Strict structural witness check; malformed evidence is never downgraded. */
export function isDependencyDeliveryVersion(value: unknown): value is DependencyDeliveryVersion {
  if (!plain(value) || !onlyKeys(value, ['step_id', 'agent_id', 'message_id', 'turn_id', 'files', 'artifacts'])) return false;
  if (!safeId(value.step_id) || !safeId(value.agent_id) || !textId(value.message_id) || !textId(value.turn_id)) return false;
  if (!Array.isArray(value.files) || value.files.length > 256 || !value.files.every(isFileVersion)) return false;
  if (new Set(value.files.map((file) => `${(file as DependencyFileVersion).name}\u0000${(file as DependencyFileVersion).version}`)).size !== value.files.length) return false;
  if (!Array.isArray(value.artifacts) || value.artifacts.length > 256 || !value.artifacts.every(isTextVersion)) return false;
  if (new Set(value.artifacts).size !== value.artifacts.length) return false;
  return true;
}

export function isDependencyVersionConsumption(value: unknown): value is DependencyVersionConsumption {
  if (!plain(value) || !onlyKeys(value, ['step_id', 'agent_id', 'turn_id', 'inputs', 'recorded_at'])) return false;
  if (!safeId(value.step_id) || !safeId(value.agent_id) || !textId(value.turn_id)) return false;
  if (!textId(value.recorded_at)) return false;
  if (!Array.isArray(value.inputs) || !value.inputs.length || value.inputs.length > 64) return false;
  return value.inputs.every(isDependencyDeliveryVersion);
}

const SUPERSESSION_REASONS: ReadonlySet<string> = new Set([
  'upstream_republished',
  'upstream_superseded',
]);

export function isDependencyVersionSupersession(value: unknown): value is DependencyVersionSupersession {
  if (!plain(value) || !onlyKeys(value, [
    'step_id', 'agent_id', 'turn_id', 'delivery_message_id', 'at', 'reason', 'input', 'current',
  ])) return false;
  if (!safeId(value.step_id) || !safeId(value.agent_id) || !textId(value.turn_id)) return false;
  if (value.delivery_message_id !== undefined && !textId(value.delivery_message_id)) return false;
  if (!textId(value.at) || !SUPERSESSION_REASONS.has(String(value.reason))) return false;
  if (!isDependencyDeliveryVersion(value.input)) return false;
  if (value.current !== undefined && !isDependencyDeliveryVersion(value.current)) return false;
  return true;
}

/** Strict decoder for the run field. Unknown versions are invalid, never fresh. */
export function isDependencyVersionLedger(value: unknown): value is DependencyVersionLedger {
  if (!plain(value) || value.version !== DEPENDENCY_VERSION_LEDGER_VERSION) return false;
  if (!onlyKeys(value, ['version', 'consumptions', 'supersessions'])) return false;
  if (!Array.isArray(value.consumptions) || value.consumptions.length > 2048) return false;
  if (!Array.isArray(value.supersessions) || value.supersessions.length > 4096) return false;
  if (!value.consumptions.every(isDependencyVersionConsumption)) return false;
  if (!value.supersessions.every(isDependencyVersionSupersession)) return false;
  const consumptionKeys = value.consumptions.map((entry) => (
    `${(entry as DependencyVersionConsumption).step_id}\u0000${(entry as DependencyVersionConsumption).agent_id}\u0000${(entry as DependencyVersionConsumption).turn_id}`
  ));
  // One turn can only freeze one set of inputs. A duplicate key is a corrupt
  // ledger (the writer rejects conflicting refills) and must not be replayed.
  if (new Set(consumptionKeys).size !== consumptionKeys.length) return false;
  return true;
}

function sortFiles(files: readonly DependencyFileVersion[]): DependencyFileVersion[] {
  return [...files]
    .map((file) => ({ name: file.name, version: file.version }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
}

function sortArtifacts(artifacts: readonly string[]): string[] {
  return [...new Set(artifacts)].sort();
}

/** Canonical form used for every equality, key and write. */
export function canonicalDependencyDeliveryVersion(value: DependencyDeliveryVersion): DependencyDeliveryVersion {
  return {
    step_id: value.step_id,
    agent_id: value.agent_id,
    message_id: value.message_id,
    turn_id: value.turn_id,
    files: sortFiles(value.files),
    artifacts: sortArtifacts(value.artifacts),
  };
}

/** Deterministic identity of one verified delivery version. */
export function dependencyDeliveryVersionKey(value: DependencyDeliveryVersion): string {
  const canonical = canonicalDependencyDeliveryVersion(value);
  return JSON.stringify([
    canonical.step_id,
    canonical.agent_id,
    canonical.message_id,
    canonical.turn_id,
    canonical.files.map((file) => [file.name, file.version]),
    canonical.artifacts,
  ]);
}

export function dependencyConsumptionKey(
  value: Pick<DependencyVersionConsumption, 'step_id' | 'agent_id' | 'turn_id'>,
): string {
  return `${value.step_id}\u0000${value.agent_id}\u0000${value.turn_id}`;
}

/** Order-independent comparison. Never looks at message text (not stored). */
export function sameDependencyDeliveryVersion(
  left: DependencyDeliveryVersion,
  right: DependencyDeliveryVersion,
): boolean {
  return dependencyDeliveryVersionKey(left) === dependencyDeliveryVersionKey(right);
}

/** Validate, canonicalize and de-duplicate a list of upstream witnesses. */
export function canonicalizeDependencyDeliveryVersions(
  values: readonly unknown[],
): DependencyDeliveryVersion[] | null {
  if (!Array.isArray(values) || !values.length || values.length > 64) return null;
  const byKey = new Map<string, DependencyDeliveryVersion>();
  for (const value of values) {
    if (!isDependencyDeliveryVersion(value)) return null;
    const canonical = canonicalDependencyDeliveryVersion(value);
    const key = dependencyDeliveryVersionKey(canonical);
    if (!byKey.has(key)) byKey.set(key, canonical);
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => value);
}

export function canonicalDependencyConsumption(
  value: {
    step_id: string;
    agent_id: string;
    turn_id: string;
    inputs: readonly DependencyDeliveryVersion[];
    recorded_at: string;
  },
): DependencyVersionConsumption | null {
  const inputs = canonicalizeDependencyDeliveryVersions(value.inputs);
  if (!inputs || !safeId(value.step_id) || !safeId(value.agent_id) || !textId(value.turn_id) || !textId(value.recorded_at)) return null;
  return {
    step_id: value.step_id,
    agent_id: value.agent_id,
    turn_id: value.turn_id,
    inputs,
    recorded_at: value.recorded_at,
  };
}

function canonicalConsumptions(
  consumptions: readonly DependencyVersionConsumption[],
): DependencyVersionConsumption[] {
  return [...consumptions]
    .map((entry) => canonicalDependencyConsumption(entry)!)
    .sort((left, right) => dependencyConsumptionKey(left).localeCompare(dependencyConsumptionKey(right)));
}

interface SupersessionCause {
  reason: DependencyVersionSupersessionReason;
  input: DependencyDeliveryVersion;
  current?: DependencyDeliveryVersion;
}

/**
 * Pure assessment of the durable ledger against the latest host-verified
 * deliveries. Supersession cascades: if B's consumed witness is outdated,
 * B's delivered result is historical too, so D which consumed B is stale by
 * `upstream_superseded`. A branch with no inputs (C) never becomes stale.
 *
 * A missing current witness is reported as `unverified`, not fresh. It is not
 * persisted as a supersession because an unreadable file is not proof that a
 * different version was published.
 */
export function assessDependencyVersions(
  ledger: DependencyVersionLedger,
  currentByStep: ReadonlyMap<string, DependencyDeliveryVersion | null | undefined>,
): DependencyVersionStanding[] {
  const consumptions = canonicalConsumptions(ledger.consumptions);
  const causes = new Map<string, SupersessionCause>();
  const staleDeliveries = new Set<string>();

  for (const supersession of ledger.supersessions) {
    const key = dependencyConsumptionKey(supersession);
    if (!causes.has(key)) {
      causes.set(key, {
        reason: supersession.reason,
        input: canonicalDependencyDeliveryVersion(supersession.input),
        ...(supersession.current ? { current: canonicalDependencyDeliveryVersion(supersession.current) } : {}),
      });
    }
  }
  const markOwnDelivery = (consumption: DependencyVersionConsumption) => {
    const own = currentByStep.get(consumption.step_id);
    if (own && own.turn_id === consumption.turn_id) staleDeliveries.add(dependencyDeliveryVersionKey(own));
  };
  for (const consumption of consumptions) {
    if (causes.has(dependencyConsumptionKey(consumption))) markOwnDelivery(consumption);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const consumption of consumptions) {
      const key = dependencyConsumptionKey(consumption);
      if (causes.has(key)) continue;
      let cause: SupersessionCause | undefined;
      for (const input of consumption.inputs) {
        const current = currentByStep.get(input.step_id);
        if (!current) continue; // missing evidence is unverified below, not a republish
        if (!sameDependencyDeliveryVersion(input, current)) {
          cause = { reason: 'upstream_republished', input, current };
          break;
        }
        if (staleDeliveries.has(dependencyDeliveryVersionKey(current))) {
          cause = { reason: 'upstream_superseded', input, current };
          break;
        }
      }
      if (!cause) continue;
      causes.set(key, cause);
      markOwnDelivery(consumption);
      changed = true;
    }
  }

  return consumptions.map((consumption): DependencyVersionStanding => {
    const cause = causes.get(dependencyConsumptionKey(consumption));
    const own = currentByStep.get(consumption.step_id);
    const messageId = own && own.turn_id === consumption.turn_id ? own.message_id : undefined;
    if (cause) {
      return {
        step_id: consumption.step_id,
        agent_id: consumption.agent_id,
        turn_id: consumption.turn_id,
        ...(messageId ? { message_id: messageId } : {}),
        state: 'superseded',
        reason: cause.reason,
        input: cause.input,
        ...(cause.current ? { current: cause.current } : {}),
      };
    }
    const missing = consumption.inputs.find((input) => !currentByStep.get(input.step_id));
    if (missing) {
      return {
        step_id: consumption.step_id,
        agent_id: consumption.agent_id,
        turn_id: consumption.turn_id,
        ...(messageId ? { message_id: messageId } : {}),
        state: 'unverified',
        reason: 'upstream_unverified',
        input: missing,
      };
    }
    return {
      step_id: consumption.step_id,
      agent_id: consumption.agent_id,
      turn_id: consumption.turn_id,
      ...(messageId ? { message_id: messageId } : {}),
      state: 'current',
    };
  });
}

export interface DependencyDeliveryStanding {
  step_id: string;
  agent_id: string;
  message_id: string;
  turn_id: string;
  state: DependencyVersionState;
}

/**
 * Standing of each latest verified delivery.
 *
 * A step that declares dependency inputs must have a matching consumption
 * record to be `current`. A ledger that only covers some branches therefore
 * cannot make an uncovered dependent delivery look fresh; that case is
 * `unverified`, never `current`. A delivery of an independent step (no
 * declared depends_on, e.g. C) needs no consumption record and stays current.
 * A missing ledger is legacy: readable, but every delivery is unverified.
 */
export function assessDependencyDeliveries(
  ledger: DependencyVersionLedger | undefined,
  current: readonly DependencyDeliveryVersion[],
  dependentSteps: ReadonlySet<string>,
): DependencyDeliveryStanding[] {
  const identity = (entry: DependencyDeliveryVersion): DependencyDeliveryStanding => ({
    step_id: entry.step_id,
    agent_id: entry.agent_id,
    message_id: entry.message_id,
    turn_id: entry.turn_id,
    state: 'unverified',
  });
  if (!ledger) return current.map(identity);
  const standings = assessDependencyVersions(
    ledger, new Map(current.map(entry => [entry.step_id, entry])),
  );
  const byKey = new Map(standings.map(entry => [dependencyConsumptionKey(entry), entry]));
  return current.map((entry) => {
    const standing = byKey.get(dependencyConsumptionKey(entry));
    const state: DependencyVersionState = standing
      ? standing.state
      : dependentSteps.has(entry.step_id) ? 'unverified' : 'current';
    return { ...identity(entry), state };
  });
}

/**
 * Append-only supersession writer. Existing records are never rewritten and a
 * replay with the same evidence is a no-op. `at` is caller-supplied so a
 * reconciliation can be deterministic in tests.
 */
export function reconcileDependencyVersionLedger(
  ledger: DependencyVersionLedger,
  currentByStep: ReadonlyMap<string, DependencyDeliveryVersion | null | undefined>,
  at: string,
): { ledger: DependencyVersionLedger; changed: boolean } {
  const standings = assessDependencyVersions(ledger, currentByStep);
  const known = new Set(ledger.supersessions.map((entry) => dependencyConsumptionKey(entry)));
  const additions: DependencyVersionSupersession[] = [];
  for (const standing of standings) {
    if (standing.state !== 'superseded' || !standing.input) continue;
    if (known.has(dependencyConsumptionKey(standing))) continue;
    additions.push({
      step_id: standing.step_id,
      agent_id: standing.agent_id,
      turn_id: standing.turn_id,
      ...(standing.message_id ? { delivery_message_id: standing.message_id } : {}),
      at,
      reason: standing.reason as DependencyVersionSupersessionReason,
      input: standing.input,
      ...(standing.current ? { current: standing.current } : {}),
    });
  }
  if (!additions.length) return { ledger, changed: false };
  return {
    ledger: {
      version: DEPENDENCY_VERSION_LEDGER_VERSION,
      consumptions: ledger.consumptions,
      supersessions: [...ledger.supersessions, ...additions],
    },
    changed: true,
  };
}
