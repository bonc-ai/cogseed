/** Shared host and worker source decision. Never grants permission or imports
 * the authoring service into the isolated worker. The host still admits the
 * learning source and the worker verifies the frozen bytes before execution. */
import type { RuntimeSkillVersionPin as SkillPin } from '../cogseed_runtime/protocol';
import { readInstalledVersion } from '../marketplace/installed-version';
import { isHubManagedContent, resolveHubPinnedTree } from '../marketplace/version-store';

export class SkillVersionUnavailable extends Error {
  readonly code = 'E_RUNTIME_SKILL_VERSION_UNAVAILABLE';
  constructor(readonly hubCopy = false) {
    super('The exact skill version is unavailable. Select the skill again.');
  }
}

/** The host supplies both lists. A missing or duplicated pin on just one side
 * must never turn a versioned task into an invocation of the current install. */
export function executionPin(skillId: string, pins: readonly SkillPin[] = []): SkillPin | undefined {
  const matches = pins.filter(pin => pin.skillId === skillId);
  const pin = matches[0];
  if (matches.length > 1 || (pin && (!pin.version?.trim() || !pin.manifestHash?.trim()
    || (pin.revisionId !== undefined && !pin.revisionId?.trim())))) throw new SkillVersionUnavailable();
  return pin;
}

export function matchingExecutionPin(
  skillId: string, taskPins?: readonly SkillPin[], requestPins?: readonly SkillPin[],
): SkillPin | undefined {
  const task = executionPin(skillId, taskPins);
  const request = executionPin(skillId, requestPins);
  if (task?.revisionId !== request?.revisionId || task?.version !== request?.version
    || task?.manifestHash !== request?.manifestHash) throw new SkillVersionUnavailable();
  return task;
}

type SkillSource =
  | { kind: 'hub'; directory: string }
  | { kind: 'hub-current'; version: string; digest?: string }
  | { kind: 'snapshot'; revisionId: string }
  | { kind: 'manifest' | 'current' };

function resolveSource(userId: string, skillId: string, pin?: SkillPin): SkillSource {
  if (pin && pin.skillId !== skillId) throw new SkillVersionUnavailable();
  if (!pin) {
    // Historical unpinned tasks are new uses. A retained Hub copy alone
    // cannot stand in for a missing or half-installed current version.
    const live = readInstalledVersion(userId, skillId);
    if (live.version) return { kind: 'hub-current', version: live.version, digest: live.artifactSha256 ?? live.contentSha };
    if (live.state !== 'absent' || isHubManagedContent(userId, skillId)) throw new SkillVersionUnavailable();
    return { kind: 'current' };
  }
  if (isHubManagedContent(userId, skillId)) {
    // The Hub pin uses the archive digest and has no authoring revision.
    const directory = !pin.revisionId && resolveHubPinnedTree(userId, skillId, pin.version, pin.manifestHash);
    if (!directory) throw new SkillVersionUnavailable(true);
    return { kind: 'hub', directory };
  }
  return pin.revisionId ? { kind: 'snapshot', revisionId: pin.revisionId } : { kind: 'manifest' };
}

export function resolveSkillExecutionSource(userId: string, skillId: string, pin?: SkillPin) {
  const source = resolveSource(userId, skillId, pin);
  // Both callers cross asynchronous boundaries (including user approval).
  // A disappearing Hub tree must not silently become a legacy manifest pin.
  function assertCurrent(): void {
    const latest = resolveSource(userId, skillId, pin);
    if (source.kind !== latest.kind
      || (source.kind === 'hub' && latest.kind === 'hub' && source.directory !== latest.directory)
      || (source.kind === 'hub-current' && latest.kind === 'hub-current'
        && (source.version !== latest.version || source.digest !== latest.digest))) {
      throw new SkillVersionUnavailable();
    }
  }
  return { source, assertCurrent };
}
