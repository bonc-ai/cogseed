/** Pure, task-bound identity comparison. Inputs come from the host, never model
 * arguments or a global name search. Historical callers without a trustworthy
 * task mapping keep unresolved identities unknown rather than guessing ids. */
export interface WorldModelActorScope {
  taskId: string;
  /** A frozen task roster, or a current roster the host has explicitly allowed
   * for this task. Do not apply a present-day roster to arbitrary old forecasts. */
  source: 'task_snapshot' | 'current_roster';
  actors: readonly { id: string; name?: string; aliases?: readonly string[] }[];
  /** Host-bound orchestration identity; never infer it from names or position. */
  rootActorId?: string;
}

export interface WorldModelActorComparison {
  missingActors: string[];
  unexpectedActors: string[];
  /** Forecast tokens whose presence/absence cannot be established. */
  unknownActors: string[];
  comparedActorCount: number;
}

export function compareWorldModelActors(
  expected: readonly string[],
  actual: readonly string[],
  taskId: string | undefined,
  scope?: WorldModelActorScope,
): WorldModelActorComparison {
  const trusted = taskId && scope?.taskId === taskId
    && (scope.source === 'task_snapshot' || scope.source === 'current_roster') ? scope : undefined;
  const ids = new Set(trusted?.actors.map(actor => actor.id).filter(Boolean) ?? []);
  // Reserved protocol identity is stable even for legacy episodes. Agent ids
  // and display names have no such implicit correspondence.
  ids.add('commander');
  const aliases = new Map<string, Set<string>>();
  for (const actor of trusted?.actors ?? []) {
    if (!actor.id) continue;
    for (const token of [actor.name, ...(actor.aliases ?? [])]) {
      if (!token) continue;
      const candidates = aliases.get(token) ?? new Set<string>();
      candidates.add(actor.id);
      aliases.set(token, candidates);
    }
  }
  function resolve(raw: string): { raw: string; id?: string; candidates: Set<string> } {
    if (ids.has(raw)) return { raw, id: raw, candidates: new Set([raw]) };
    const candidates = aliases.get(raw) ?? new Set<string>();
    return { raw, ...(candidates.size === 1 ? { id: [...candidates][0] } : {}), candidates };
  }
  const predicted = [...new Set(expected.filter(Boolean))].map(resolve);
  const observed = [...new Set(actual.filter(Boolean))].map(resolve);
  const missing = new Set<string>();
  const unknown = new Set<string>();
  const compared = new Set<string>();
  const expectedIds = new Set(predicted.map(actor => actor.id ?? actor.raw));
  for (const actor of predicted) {
    const matched = !!actor.id && observed.some(value => value.id === actor.id);
    if (matched) {
      compared.add(actor.id ?? actor.raw);
    } else if (actor.id && observed.length && !observed.some(value => !value.id && value.candidates.has(actor.id!))) {
      missing.add(actor.id);
      compared.add(actor.id);
    } else {
      unknown.add(actor.raw);
    }
  }
  const rootId = trusted?.rootActorId && ids.has(trusted.rootActorId) ? trusted.rootActorId : 'commander';
  const unexpected = observed.filter(actor => {
    const token = actor.id ?? actor.raw;
    // Ambiguous/foreign identities remain verbatim; they are never coerced to
    // a predicted collaborator or dropped just because a known actor exists.
    return !expectedIds.has(token) && token !== rootId;
  }).map(actor => actor.id ?? actor.raw);
  return {
    missingActors: [...missing], unexpectedActors: [...new Set(unexpected)],
    unknownActors: [...unknown], comparedActorCount: compared.size,
  };
}
