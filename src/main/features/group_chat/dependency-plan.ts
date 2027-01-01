/**
 * Shared dependency planning for personal collaboration and group topics
 * (PHASE5 §4.3.1 / P0-01).
 *
 * Pure: no storage, permissions, clock or model access. The two callers pass
 * the *already authorised* member slice (group candidates or the personal
 * temporary-authorisation roster). A display name in the request text is only
 * a clue used to ask the user to complete a selection; it can never add a
 * stable identity to the plan or widen the roster.
 *
 * The planner consumes stable inputs only:
 *   - `selectedAgentIds` from §4.1 structured routing;
 *   - the authorised roster slice and enabled state;
 *   - existing same-task workflow steps (their `depends_on` / attempts);
 *   - the original request text for explicit order semantics.
 *
 * A successful result is a dependency-step list keyed by stable step IDs.
 * `depends_on` refers to other step IDs in the same result; `required_inputs`
 * names what the delivery layer must prove before a downstream step starts.
 * `latest_attempt` and `version_basis`, when already recorded, are carried
 * through verbatim — this module never invents attempt or version evidence.
 */
export type DependencyInputKind = 'result' | 'text' | 'file' | 'artifact' | 'draft';

/**
 * What an upstream step actually produced, from the delivery layer.
 *
 * Planning-only shape: the durable copy that proves consumption lives in the
 * run's optional `dependency_versions` ledger (message_id + turn_id + sha256
 * snapshot versions, captured by group-relay before the downstream turn).
 */
export interface DependencyVersionBasis {
  /** Host message that carries the verified final delivery, when applicable. */
  message_id?: string;
  /** Turn that produced that message. */
  turn_id?: string;
  /** Content-addressed published file versions (sha256). */
  files?: ReadonlyArray<{ name: string; version: string }>;
  /** Confirmed artifact ids. */
  artifacts?: ReadonlyArray<{ id: string }>;
}

/**
 * Evidence preserved from the same root task's latest valid attempt.
 *
 * An attempt number/status is scheduling history only; it is not version
 * evidence. Version freshness comes from the persisted delivery witness
 * (`dependency-version.ts`): message_id + turn_id + published sha256 versions
 * captured when this root task actually consumed the result. A converted
 * workflow attempt therefore never invents `version_basis`.
 */
export interface DependencyAttemptRef {
  attempt: number;
  actor_id?: string | null;
  status: string;
  version_basis?: DependencyVersionBasis;
}

export interface DependencyRosterEntry {
  /** Existing stable agent id. Names never authorise; this id does. */
  agent_id: string;
  name?: string;
  /** Additional display aliases. Clues only, never authorisation. */
  aliases?: readonly string[];
  /** Defaults to true. A disabled member is not an executable selection. */
  enabled?: boolean;
}

export interface ExistingDependencyStep {
  step_id: string;
  agent_id: string | null;
  depends_on?: readonly string[];
  /** Root-task scope. A value other than the planning task blocks as cross-task. */
  task_id?: string;
  required_inputs?: readonly DependencyInputKind[];
  latest_attempt?: DependencyAttemptRef | null;
  version_basis?: DependencyVersionBasis | null;
  /** Informational only (workflow status). Not used to decide readiness. */
  status?: string;
}

/** Structural subset of a stored workflow step (collaboration_control/types). */
export interface WorkflowDependencyStepLike {
  id: string;
  actor_id: string | null;
  depends_on?: readonly string[];
  group_chat_run_id?: string;
  attempts?: ReadonlyArray<{ attempt: number; actor_id?: string | null; status?: string }>;
  expected_output?: { artifact_required?: boolean };
}

export interface PlannedDependencyStep {
  step_id: string;
  agent_id: string | null;
  depends_on: string[];
  required_inputs: DependencyInputKind[];
  latest_attempt?: DependencyAttemptRef;
  version_basis?: DependencyVersionBasis;
}

export interface DependencyMissingSelection {
  /** The text clue the user wrote (e.g. a short role name). */
  clue: string;
  /** Authorised candidates matched by the clue; empty means none matched. */
  candidate_agent_ids: string[];
  /** More than one authorised candidate shares the clue (same display name). */
  ambiguous: boolean;
}

export type DependencyValidationResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'duplicate_step' | 'invalid_step' | 'cycle' | 'unknown_dependency' | 'cross_task_reference';
      detail: string;
    };

export type DependencyPlanResult =
  | {
      ok: true;
      /** Existing dependency closure plus a step for every active selection. */
      steps: PlannedDependencyStep[];
      /** Executors explicitly negated in this request (e.g. “先不用测试”). */
      excluded_agent_ids: string[];
      /** True when no step in the result has an upstream. */
      independent: boolean;
    }
  | {
      ok: false;
      reason: 'needs_selection';
      missing: DependencyMissingSelection[];
    }
  | { ok: false; reason: 'needs_order'; agent_ids: string[] }
  | { ok: false; reason: 'unauthorized_executor'; agent_id: string }
  | {
      ok: false;
      reason: 'duplicate_step' | 'invalid_step' | 'cycle' | 'unknown_dependency' | 'cross_task_reference';
      detail: string;
    }
  | { ok: false; reason: 'invalid_input'; detail: string };

export interface PlanDependenciesInput {
  /** Stable root-submission/task id. Used only to derive reproducible step IDs. */
  taskId: string;
  /** Original request text. Never treated as a permission grant. */
  text: string;
  /** Stable ids produced by §4.1 (structured mentions / validated user route). */
  selectedAgentIds: readonly string[];
  /** Current authorised member slice. Must contain every selected id. */
  roster: readonly DependencyRosterEntry[];
  /** Existing same-task workflow steps (complete closure). */
  existingSteps?: readonly ExistingDependencyStep[];
  /** Step ids known to belong to another task. Referencing one blocks. */
  foreignStepIds?: readonly string[];
}

const INPUT_KINDS: ReadonlySet<string> = new Set(['result', 'text', 'file', 'artifact', 'draft']);
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function uniqueStrings(values: readonly unknown[] | undefined | null): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function normalizeNameKey(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '');
}

/** Same masking idea as the mention parser: quoted history, fenced/inline code
 * and email-like tokens are content, not new routing instructions. */
export function maskNonRoutingText(text: string): string {
  return String(text || '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (match) => ' '.repeat(match.length))
    .replace(/```[\s\S]*?```/g, (match) => ' '.repeat(match.length))
    .replace(/`[^`\n]*`/g, (match) => ' '.repeat(match.length))
    .replace(/^[ \t]*>[^\n]*$/gm, (match) => ' '.repeat(match.length));
}

const INDEPENDENT_INTENT_RE = /(?:各自|分别(?:独立|检查|处理|负责|完成|验证|评估|分析|执行|进行)|独立(?:完成|处理|检查|负责|验证|执行|运行|分析)|(?:并行|同时)(?:处理|检查|验证|分析|进行|执行|运行)?|互不(?:依赖|等待|阻塞)|无(?:需)?依赖|没有(?:依赖|先后)|不必等(?:待)?)/u;

const SEQUENTIAL_INTENT_RE = new RegExp([
  // "先…再/然后/之后/随后/接着"
  '先[^。；\\n]{0,40}(?:再|然后|之后|而后|随后|接着)',
  '(然后|之后|随后|接着)[^。；\\n]{0,40}(再|最后)',
  '第一步|第二步|第三步|依次|逐个|按顺序|前一步|上一步',
  '先[^。；\\n]{0,30}后(?!面|端|台|续|悔|果|方|备|缀|退|勤|世)[^。；\\n]{0,20}(再|验证|汇总|执行|处理)',
  // "修复导出，再让测试验证": a handoff verb after a sequencing word,
  // even when the first clause has no "先".
  '再\\s*(?:让|请|由|交给|交由|叫|找)',
  '(?:然后|之后|随后|接着|最后)\\s*(?:再\\s*)?(?:让|请|由|交给|交由|叫|找)',
  '(?:完成|做完|结束|处理完)(?:之)?后',
  // "先看后端"/"先放后台" are ordinary prose, not two-step instructions.
  // Only accept the generic 先…后 form when 后 does not begin a common noun
  // describing a location/time/sequence filler.
  '先[^。；\\n]{0,40}后(?!面|端|台|续|悔|果|方|备|缀|退|勤|世)',
].join('|'));
const SEQUENTIAL_NEGATION_RE = /先(?:不|别|无需|不用)|(?:不用|不要|不必|无需|不需要)(?:再)?\s*(?:让|请|由|交给|交由|叫|找)|(?:不用|不要|不必|无需|不需要|别|勿)(?:再)?\s*(?:测试|验证|复核|检查)/;

/**
 * 顺序意图的确定性检测（设计 §4.4）：保守命中——宁可漏判也不误判，因为误判会把
 * 合法的并行任务判成"必须串行"。命中即写入 run 快照，供主机侧校验与范围块使用。
 *
 * `member_scope.ts` re-exports this function so existing callers/tests keep one
 * detector; the shared dependency planner is its other caller.
 */
export function detectSequentialIntent(text: string): boolean {
  const t = String(text || '').trim();
  if (!t) return false;
  if (SEQUENTIAL_NEGATION_RE.test(t)) return false;
  return SEQUENTIAL_INTENT_RE.test(t);
}

/** “各自检查” / “独立处理” / “分别验证” means no inferred ordering. */
export function detectIndependentIntent(text: string): boolean {
  return INDEPENDENT_INTENT_RE.test(String(text || ''));
}

const NEGATION_PREFIX_RE = /(?:不需要|不用|不要|不必|无需|无须|禁止|勿|别|暂不|先不|先别|不)(?:再)?(?:让|请|由|交给|交由|叫|找)?\s*$/u;
const NEGATION_SUFFIX_RE = /^\s*(?:先)?(?:不需要|不用|不要|不必|无需|无须|禁止|勿|别|暂不|先不|先别|不)/u;

function negatedAt(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 12), start);
  const after = text.slice(end, Math.min(text.length, end + 12));
  return NEGATION_PREFIX_RE.test(before) || NEGATION_SUFFIX_RE.test(after);
}

interface RosterIndexEntry {
  agent_id: string;
  enabled: boolean;
  compactKeys: string[];
  exactKeys: string[];
}

function buildRosterIndex(roster: readonly DependencyRosterEntry[]): RosterIndexEntry[] {
  const map = new Map<string, RosterIndexEntry>();
  for (const entry of roster || []) {
    if (!entry || typeof entry.agent_id !== 'string' || !entry.agent_id) continue;
    const compact = new Set<string>();
    const exact = new Set<string>();
    const raw = [entry.agent_id, entry.name, ...(entry.aliases || [])];
    for (const value of raw) {
      if (typeof value !== 'string' || !value.trim()) continue;
      exact.add(value.trim().toLowerCase());
      const key = normalizeNameKey(value);
      if (key) compact.add(key);
    }
    const existing = map.get(entry.agent_id);
    if (existing) {
      for (const key of compact) existing.compactKeys.push(key);
      for (const key of exact) existing.exactKeys.push(key);
      existing.enabled = existing.enabled && entry.enabled !== false;
    } else {
      map.set(entry.agent_id, {
        agent_id: entry.agent_id,
        enabled: entry.enabled !== false,
        compactKeys: [...compact],
        exactKeys: [...exact],
      });
    }
  }
  return [...map.values()];
}

/** Match a user-written token to roster entries without authorising anything.
 * Exact ids/names win. Short role-like tokens ("测试" for "测试助手") may only
 * produce candidate hints for the user to confirm. */
function matchClue(index: readonly RosterIndexEntry[], token: string): string[] {
  const compact = normalizeNameKey(token);
  if (!compact) return [];
  const exact = index.filter((entry) => entry.exactKeys.includes(token.trim().toLowerCase()));
  if (exact.length) return exact.map((entry) => entry.agent_id);
  if (compact.length < 2) return [];
  const sharesPrefix = (key: string): boolean => {
    if (key.length < 2) return false;
    if (key.startsWith(compact) || compact.startsWith(key)) return true;
    // Role shorthand (“测试验证” vs the roster name “测试助手”): a common
    // two-character prefix is only a candidate hint, never an identity.
    let common = 0;
    while (common < compact.length && common < key.length && compact[common] === key[common]) common += 1;
    return common >= 2;
  };
  return index.filter((entry) => entry.compactKeys.some(sharesPrefix)).map((entry) => entry.agent_id);
}

interface ClueEvent {
  start: number;
  end: number;
  clue: string;
  candidates: string[];
  source: 'at' | 'name' | 'verb';
}

function isBoundary(char: string | undefined): boolean {
  return !char || !/[A-Za-z0-9_]/u.test(char);
}

function collectClueEvents(masked: string, roster: readonly DependencyRosterEntry[]): ClueEvent[] {
  const index = buildRosterIndex(roster);
  const events: ClueEvent[] = [];
  const claimed = new Uint8Array(masked.length);

  const claim = (start: number, end: number): boolean => {
    for (let i = start; i < end; i += 1) if (claimed[i]) return false;
    for (let i = start; i < end; i += 1) claimed[i] = 1;
    return true;
  };

  // @names are explicit text mentions. They are still only a selection clue:
  // the caller must already have the id in its structured selection.
  const atRe = /(^|[^A-Za-z0-9_])[@＠]([\p{L}\p{N}_-]+)/gu;
  let match: RegExpExecArray | null;
  while ((match = atRe.exec(masked)) !== null) {
    const start = match.index + match[1].length;
    const token = match[2];
    const end = start + token.length + 1;
    if (end > masked.length) continue;
    const candidates = matchClue(index, token);
    if (claim(start, end)) events.push({ start, end, clue: token, candidates, source: 'at' });
  }

  // Exact roster name/id occurrences, longest first. This keeps “测试助手”
  // from also being claimed by a shorter “测试” member name.
  const tokens = new Map<string, string[]>();
  for (const entry of index) {
    for (const key of entry.exactKeys) {
      if (!key || key.length < 2) continue;
      const list = tokens.get(key) || [];
      if (!list.includes(entry.agent_id)) list.push(entry.agent_id);
      tokens.set(key, list);
    }
  }
  const lower = masked.toLowerCase();
  for (const token of [...tokens.keys()].sort((a, b) => b.length - a.length)) {
    let from = 0;
    while (from < lower.length) {
      const start = lower.indexOf(token, from);
      if (start < 0) break;
      const end = start + token.length;
      from = start + Math.max(1, token.length);
      if (!isBoundary(lower[start - 1]) || !isBoundary(lower[end])) continue;
      if (!claim(start, end)) continue;
      events.push({
        start, end, clue: masked.slice(start, end),
        candidates: uniqueStrings(tokens.get(token)), source: 'name',
      });
    }
  }

  // A handoff verb introduces a role clue even when the user did not type the
  // full display name (“再让测试验证”). These clues are always confirmation-only
  // and never join the selected set by themselves.
  const verbRe = /(?:让|请|叫|找|由|交给|交由|吩咐)\s*([\p{L}\p{N}_-]{1,24})/gu;
  while ((match = verbRe.exec(masked)) !== null) {
    const token = match[1];
    const start = match.index;
    const end = Math.min(masked.length, start + match[0].length);
    const candidates = matchClue(index, token);
    if (!candidates.length) {
      // An unknown “让…” phrase is ordinary prose unless it directly follows an
      // explicit order connector (“再让…”, “然后让…”, “完成后让…”). Do not turn
      // every “让这个功能更好” into a missing-executor prompt.
      const before = masked.slice(Math.max(0, start - 12), start);
      if (/(?:再|然后|之后|随后|接着|最后|完成(?:之)?后|做完(?:之)?后|结束(?:之)?后)\s*$/u.test(before)) {
        events.push({ start, end, clue: token, candidates: [], source: 'verb' });
      }
      continue;
    }
    const offset = end - token.length;
    if (claim(offset, end)) events.push({ start: offset, end, clue: token, candidates, source: 'verb' });
  }

  // “再测试验证” without “让”. Only emit when the token actually matches a
  // roster clue; unknown words are not treated as an implicit selection.
  const bareRe = /(?:^|[，,。；;！!？?\n])\s*再\s*([\p{L}\p{N}_-]{1,24})/gu;
  while ((match = bareRe.exec(masked)) !== null) {
    const token = match[1];
    const start = match.index;
    const end = Math.min(masked.length, start + match[0].length);
    const candidates = matchClue(index, token);
    if (!candidates.length) continue;
    if (claim(start, end)) events.push({ start, end, clue: token, candidates, source: 'verb' });
  }

  return events.sort((a, b) => a.start - b.start || a.end - b.end);
}

interface ResolvedOccurrence {
  start: number;
  end: number;
  agent_id: string;
}

interface ClueResolution {
  occurrences: ResolvedOccurrence[];
  excluded: string[];
  missing: DependencyMissingSelection[];
}

function resolveClueEvents(masked: string, events: readonly ClueEvent[], selected: ReadonlySet<string>): ClueResolution {
  const occurrences: ResolvedOccurrence[] = [];
  const excluded = new Set<string>();
  const missing = new Map<string, DependencyMissingSelection>();

  const addMissing = (clue: string, candidates: string[], ambiguous: boolean) => {
    const key = `${clue}\u0000${[...candidates].sort().join(',')}\u0000${ambiguous ? '1' : '0'}`;
    if (!missing.has(key)) missing.set(key, { clue, candidate_agent_ids: [...candidates], ambiguous });
  };

  for (const event of events) {
    const candidates = uniqueStrings(event.candidates);
    if (negatedAt(masked, event.start, event.end)) {
      if (candidates.length === 1 && selected.has(candidates[0])) excluded.add(candidates[0]);
      continue;
    }
    if (!candidates.length) {
      if (event.source === 'at' || event.source === 'verb') addMissing(event.clue, [], false);
      continue;
    }
    if (candidates.length > 1) {
      addMissing(event.clue, candidates, true);
      continue;
    }
    const id = candidates[0];
    if (!selected.has(id)) {
      addMissing(event.clue, [id], false);
      continue;
    }
    occurrences.push({ start: event.start, end: event.end, agent_id: id });
  }

  return { occurrences, excluded: [...excluded], missing: [...missing.values()] };
}

function normalizeExistingSteps(input: readonly ExistingDependencyStep[]): PlannedDependencyStep[] | null {
  const out: PlannedDependencyStep[] = [];
  for (const raw of input || []) {
    if (!raw || typeof raw.step_id !== 'string' || !raw.step_id) return null;
    const inputs = raw.required_inputs === undefined
      ? (raw.depends_on?.length ? ['result' as const] : [])
      : uniqueStrings(raw.required_inputs as readonly unknown[]);
    if (inputs.some((kind) => !INPUT_KINDS.has(kind))) return null;
    out.push({
      step_id: raw.step_id,
      agent_id: typeof raw.agent_id === 'string' && raw.agent_id ? raw.agent_id : null,
      depends_on: uniqueStrings(raw.depends_on),
      required_inputs: inputs as DependencyInputKind[],
      ...(raw.latest_attempt ? { latest_attempt: raw.latest_attempt } : {}),
      ...(raw.version_basis ? { version_basis: raw.version_basis } : {}),
    });
  }
  return out;
}

export function validateDependencySteps(
  steps: readonly PlannedDependencyStep[],
  options: { foreignStepIds?: readonly string[] } = {},
): DependencyValidationResult {
  const byId = new Map<string, PlannedDependencyStep>();
  for (const step of steps || []) {
    if (!step || typeof step.step_id !== 'string' || !SAFE_ID.test(step.step_id)) {
      return { ok: false, reason: 'invalid_step', detail: `invalid step id: ${String(step?.step_id)}` };
    }
    if (step.agent_id !== null && (typeof step.agent_id !== 'string' || !SAFE_ID.test(step.agent_id))) {
      return { ok: false, reason: 'invalid_step', detail: `invalid actor for ${step.step_id}` };
    }
    if (!Array.isArray(step.depends_on) || step.depends_on.some((id) => typeof id !== 'string' || !id)) {
      return { ok: false, reason: 'invalid_step', detail: `invalid dependency list for ${step.step_id}` };
    }
    if (!Array.isArray(step.required_inputs) || step.required_inputs.some((kind) => !INPUT_KINDS.has(kind))) {
      return { ok: false, reason: 'invalid_step', detail: `invalid required input for ${step.step_id}` };
    }
    if (byId.has(step.step_id)) return { ok: false, reason: 'duplicate_step', detail: step.step_id };
    byId.set(step.step_id, step);
  }

  const foreign = new Set(options.foreignStepIds || []);
  for (const step of steps || []) {
    for (const dependency of step.depends_on) {
      if (dependency === step.step_id) return { ok: false, reason: 'cycle', detail: step.step_id };
      if (byId.has(dependency)) continue;
      if (foreign.has(dependency)) return { ok: false, reason: 'cross_task_reference', detail: `${step.step_id}<-${dependency}` };
      return { ok: false, reason: 'unknown_dependency', detail: `${step.step_id}<-${dependency}` };
    }
  }

  const state = new Map<string, 0 | 1 | 2>();
  const visit = (stepId: string): string | null => {
    const current = state.get(stepId) || 0;
    if (current === 1) return stepId;
    if (current === 2) return null;
    state.set(stepId, 1);
    for (const dependency of byId.get(stepId)?.depends_on || []) {
      const hit = visit(dependency);
      if (hit) return hit;
    }
    state.set(stepId, 2);
    return null;
  };
  for (const step of steps || []) {
    const hit = visit(step.step_id);
    if (hit) return { ok: false, reason: 'cycle', detail: hit };
  }
  return { ok: true };
}

/** Adapt the same-group-chat-run workflow steps into the shared plan shape.
 * Cross-run references are left in `depends_on` on purpose so
 * `validateDependencySteps` / the relay still blocks them instead of silently
 * dropping an already confirmed dependency. */
export function dependencyStepsFromWorkflow(
  steps: readonly WorkflowDependencyStepLike[],
  options: { runId?: string } = {},
): PlannedDependencyStep[] {
  const scoped = options.runId === undefined
    ? steps
    : steps.filter((step) => step.group_chat_run_id === options.runId);
  return scoped.map((step) => {
    const attempts = Array.isArray(step.attempts) ? step.attempts : [];
    const latest = attempts.length ? attempts[attempts.length - 1] : undefined;
    // `latest_attempt` is converted from workflow attempt state only. The
    // delivery layer owns `version_basis`; a workflow attempt has no durable
    // message/turn/sha witness to copy and must not claim one here.
    return {
      step_id: step.id,
      agent_id: step.actor_id ?? null,
      depends_on: uniqueStrings(step.depends_on),
      required_inputs: (step.depends_on?.length ? ['result'] : []) as DependencyInputKind[],
      ...(latest ? {
        latest_attempt: {
          attempt: latest.attempt,
          ...(latest.actor_id !== undefined ? { actor_id: latest.actor_id } : {}),
          status: latest.status || 'running',
        },
      } : {}),
    };
  });
}

function dependencyClosure(byId: ReadonlyMap<string, PlannedDependencyStep>, rootIds: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const step = byId.get(id);
    for (const dependency of step?.depends_on || []) visit(dependency);
  };
  for (const id of rootIds) visit(id);
  return seen;
}

/** Does `startId` transitively depend on `targetId`? Cycle-safe. */
function dependsOnStep(byId: ReadonlyMap<string, PlannedDependencyStep>, startId: string, targetId: string): boolean {
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    for (const dependency of byId.get(id)?.depends_on || []) {
      if (dependency === targetId) return true;
      if (visit(dependency)) return true;
    }
    return false;
  };
  return visit(startId);
}

/** Transitive upstream step ids (excluding the step itself). */
export function dependencyUpstreamStepIds(
  steps: readonly PlannedDependencyStep[], stepId: string,
): string[] {
  const byId = new Map(steps.map((step) => [step.step_id, step]));
  const seen = new Set<string>();
  const visit = (id: string) => {
    for (const dependency of byId.get(id)?.depends_on || []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      visit(dependency);
    }
  };
  visit(stepId);
  return [...seen];
}

/** Transitive upstream actors for one actor's planned steps, in traversal order.
 * These are the source actors a relay may read — never a name lookup. */
export function dependencyUpstreamAgentIds(
  steps: readonly PlannedDependencyStep[], agentId: string,
): string[] {
  const byId = new Map(steps.map((step) => [step.step_id, step]));
  const ids = new Set<string>();
  const seen = new Set<string>();
  const visit = (id: string) => {
    for (const dependency of byId.get(id)?.depends_on || []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      const actor = byId.get(dependency)?.agent_id;
      if (actor && actor !== agentId) ids.add(actor);
      visit(dependency);
    }
  };
  for (const step of steps) if (step.agent_id === agentId) visit(step.step_id);
  return [...ids];
}

/** Steps whose upstream steps are all in `settledStepIds`. Used by the bus to
 * resume dependency-blocked actors after an upstream terminal, without waking
 * unrelated branches. */
export function dependencyReadyStepIds(
  steps: readonly PlannedDependencyStep[], settledStepIds: ReadonlySet<string>,
): string[] {
  return steps.filter((step) => step.depends_on.every((id) => settledStepIds.has(id))).map((step) => step.step_id);
}

/** Topological actor order with the caller's existing order as tie-break. A
 * cycle returns the preferred order unchanged; the caller must have rejected
 * the plan already (validateDependencySteps). */
export function dependencyTopologicalAgentIds(
  steps: readonly PlannedDependencyStep[], preferredOrder: readonly string[],
): string[] {
  const preferred = uniqueStrings(preferredOrder);
  const nodes = new Set(preferred);
  const upstream = new Map<string, Set<string>>(preferred.map((id) => [id, new Set<string>()]));
  const byId = new Map(steps.map((step) => [step.step_id, step]));
  for (const step of steps) {
    const actor = step.agent_id;
    if (!actor || !nodes.has(actor)) continue;
    for (const id of dependencyUpstreamStepIds(steps, step.step_id)) {
      const source = byId.get(id)?.agent_id;
      if (source && source !== actor && nodes.has(source)) upstream.get(actor)!.add(source);
    }
  }
  const out: string[] = [];
  const done = new Set<string>();
  while (out.length < preferred.length) {
    const next = preferred.find((id) => !done.has(id)
      && [...upstream.get(id)!].every((source) => done.has(source)));
    if (!next) return preferred;
    out.push(next); done.add(next);
  }
  return out;
}

const CONNECTOR_RE = /(?:然后|之后|随后|接着|最后)\s*(?:再\s*)?(?:让|请|由|交给|交由|叫|找)|再\s*(?:让|请|由|交给|交由|叫|找)|(?:完成|做完|结束|处理完)(?:之)?后\s*(?:再\s*)?(?:让|请|由|交给|交由|叫|找)?|第[一二三四五六七八九十两\d]+步/gu;

function connectorSpans(masked: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  CONNECTOR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CONNECTOR_RE.exec(masked)) !== null) {
    if (match[0].length === 0) { CONNECTOR_RE.lastIndex += 1; continue; }
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

function occurrenceStart(occurrences: readonly ResolvedOccurrence[], agentId: string): number | null {
  const values = occurrences.filter((occurrence) => occurrence.agent_id === agentId)
    .map((occurrence) => occurrence.start);
  return values.length ? Math.min(...values) : null;
}

function sequenceEdgesFromText(
  text: string,
  occurrences: readonly ResolvedOccurrence[],
  active: readonly string[],
): { edges: Array<[string, string]>; needsOrder: boolean } {
  const edges: Array<[string, string]> = [];
  const seenEdges = new Set<string>();
  const addEdge = (upstream: string, downstream: string) => {
    if (!upstream || !downstream || upstream === downstream) return;
    const key = `${upstream}\u0000${downstream}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edges.push([upstream, downstream]);
  };
  if (active.length < 2) return { edges, needsOrder: false };
  if (detectIndependentIntent(text)) return { edges, needsOrder: false };
  // The composer sends an ordered selection separately from the text. A
  // generic “先起草再核验” uses that order if there are no actor clues.
  if (!occurrences.length && detectSequentialIntent(text) && /先.+再/u.test(text)) {
    for (let i = 1; i < active.length; i++) addEdge(active[i - 1], active[i]);
    return { edges, needsOrder: false };
  }

  const masked = maskNonRoutingText(text);
  const spans = connectorSpans(masked);
  if (spans.length) {
    const segments: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const span of spans) {
      if (span.start > cursor) segments.push({ start: cursor, end: span.start });
      cursor = Math.max(cursor, span.end);
    }
    if (cursor < masked.length) segments.push({ start: cursor, end: masked.length });
    const idsBySegment = segments.map((segment) => active.filter((id) => occurrences.some((occurrence) =>
      occurrence.agent_id === id && occurrence.start >= segment.start && occurrence.start < segment.end)));
    const mentioned = new Set(idsBySegment.flat());
    const unmentioned = active.filter((id) => !mentioned.has(id));
    const emptyIndexes = idsBySegment.map((ids, index) => (ids.length ? -1 : index)).filter((index) => index >= 0);
    if (emptyIndexes.length === 1 && unmentioned.length === 1) {
      idsBySegment[emptyIndexes[0]].push(unmentioned[0]);
    } else if (unmentioned.length && emptyIndexes.length !== unmentioned.length) {
      return { edges, needsOrder: true };
    } else if (unmentioned.length && emptyIndexes.length === unmentioned.length) {
      // Several unnamed participants across several empty clauses: any mapping
      // would be a guess. Ask for the order once instead of inventing one.
      return { edges, needsOrder: true };
    }
    const nonEmpty = idsBySegment.filter((ids) => ids.length);
    for (let i = 1; i < nonEmpty.length; i += 1) {
      for (const upstream of nonEmpty[i - 1]) for (const downstream of nonEmpty[i]) addEdge(upstream, downstream);
    }
    if (nonEmpty.length >= 2) return { edges, needsOrder: false };
    if (nonEmpty.length === 1) return { edges, needsOrder: false };
    return { edges, needsOrder: true };
  }

  if (/依次|逐个|按顺序|按先后|先后顺序/u.test(text)) {
    const positioned = active.map((id) => ({ id, at: occurrenceStart(occurrences, id) }));
    if (positioned.some((item) => item.at === null)) return { edges, needsOrder: true };
    positioned.sort((a, b) => Number(a.at) - Number(b.at));
    for (let i = 1; i < positioned.length; i += 1) addEdge(positioned[i - 1].id, positioned[i].id);
    return { edges, needsOrder: false };
  }

  if (detectSequentialIntent(text)) {
    // Fallback for “先 A，然后 B” where the connector grammar did not produce
    // a boundary (e.g. “再开发修复导出”). Split only at sentence clauses and
    // use the first occurrence of each still-unassigned participant.
    const clauseIds: string[][] = [];
    const clauseRe = /[^，,。；;！!？?\n]+/gu;
    let clause: RegExpExecArray | null;
    while ((clause = clauseRe.exec(text)) !== null) {
      const start = clause.index;
      const end = start + clause[0].length;
      clauseIds.push(active.filter((id) => occurrences.some((occurrence) =>
        occurrence.agent_id === id && occurrence.start >= start && occurrence.start < end)));
    }
    const mentioned = new Set(clauseIds.flat());
    const unmentioned = active.filter((id) => !mentioned.has(id));
    const empty = clauseIds.map((ids, index) => (ids.length ? -1 : index)).filter((index) => index >= 0);
    if (empty.length === 1 && unmentioned.length === 1) clauseIds[empty[0]].push(unmentioned[0]);
    const nonEmpty = clauseIds.filter((ids) => ids.length);
    if (nonEmpty.length >= 2) {
      for (let i = 1; i < nonEmpty.length; i += 1) {
        for (const upstream of nonEmpty[i - 1]) for (const downstream of nonEmpty[i]) addEdge(upstream, downstream);
      }
      return { edges, needsOrder: false };
    }
    return { edges, needsOrder: true };
  }

  return { edges, needsOrder: false };
}

function newStepId(taskId: string, agentId: string): string {
  const raw = `dplan-${taskId}-${agentId}`;
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** The direct execution lane has one step per recipient. Only backward
 * references into this run are valid. Workflow attempts live in their ledger. */
export function decodeDirectSteps(raw: unknown, runId: string, recipients: string[]): PlannedDependencyStep[] | null {
  if (!Array.isArray(raw) || raw.length !== recipients.length || !recipients.length) return null;
  const seen = new Set<string>();
  const result: PlannedDependencyStep[] = [];
  for (const [index, row] of raw.entries()) {
    const actor = recipients[index];
    if (!row || row.agent_id !== actor || row.step_id !== newStepId(runId, actor)
      || seen.has(row.step_id) || !Array.isArray(row.depends_on)
      || row.depends_on.some((id: unknown) => typeof id !== 'string' || !seen.has(id))
      || new Set(row.depends_on).size !== row.depends_on.length
      || !Array.isArray(row.required_inputs) || row.required_inputs.length !== (row.depends_on.length ? 1 : 0)
      || row.required_inputs.some((kind: unknown) => kind !== 'file' && kind !== 'result')) return null;
    seen.add(row.step_id);
    result.push({ step_id: row.step_id, agent_id: actor, depends_on: row.depends_on, required_inputs: row.required_inputs });
  }
  return result;
}

export function planDirectSteps(input: PlanDependenciesInput): PlannedDependencyStep[] | null {
  const plan = planCollaborationDependencies(input);
  if (!plan.ok || !plan.steps.length) return null;
  const active = input.selectedAgentIds.filter(id => !plan.excluded_agent_ids.includes(id));
  const order = dependencyTopologicalAgentIds(plan.steps, active);
  const fileInput = /文件|表格|源代码|代码文件|导出|(?:^|[^a-z])(?:csv|xlsx?|tsv|pdf|docx?|json)(?![a-z])/iu.test(input.text);
  const steps = order.map(id => {
    const step = plan.steps.find(item => item.agent_id === id)!;
    if (fileInput && step.depends_on.length) step.required_inputs = ['file'];
    return step;
  });
  return decodeDirectSteps(steps, input.taskId, order);
}

/** Plan the dependency steps for one submission. The caller decides whether a
 * `needs_selection` / `needs_order` result blocks admission (it must: the
 * request text stays untouched for the user to complete the choice). */
export function planCollaborationDependencies(input: PlanDependenciesInput): DependencyPlanResult {
  const taskId = typeof input?.taskId === 'string' ? input.taskId : '';
  if (!SAFE_ID.test(taskId)) return { ok: false, reason: 'invalid_input', detail: 'taskId must be a stable id' };
  const text = typeof input.text === 'string' ? input.text : '';
  const roster = Array.isArray(input.roster) ? input.roster : [];
  const index = buildRosterIndex(roster);
  const byAgent = new Map(index.map((entry) => [entry.agent_id, entry]));

  const selected: string[] = [];
  for (const id of uniqueStrings(input.selectedAgentIds)) {
    if (!byAgent.has(id) || byAgent.get(id)!.enabled !== true) {
      return { ok: false, reason: 'unauthorized_executor', agent_id: id };
    }
    selected.push(id);
  }
  if (!selected.length) return { ok: true, steps: [], excluded_agent_ids: [], independent: true };

  const existingRaw = normalizeExistingSteps(input.existingSteps || []);
  if (!existingRaw) return { ok: false, reason: 'invalid_step', detail: 'existing step is malformed' };
  for (const step of input.existingSteps || []) {
    if (step.task_id !== undefined && step.task_id !== taskId) {
      return { ok: false, reason: 'cross_task_reference', detail: `${step.step_id}@${step.task_id}` };
    }
  }
  const preliminary = validateDependencySteps(existingRaw, { foreignStepIds: input.foreignStepIds });
  if (preliminary.ok === false) return preliminary;

  const masked = maskNonRoutingText(text);
  const events = collectClueEvents(masked, roster);
  const selectedSet = new Set(selected);
  const resolution = resolveClueEvents(masked, events, selectedSet);
  if (resolution.missing.length) return { ok: false, reason: 'needs_selection', missing: resolution.missing };

  const excluded = new Set(resolution.excluded);
  const active = selected.filter((id) => !excluded.has(id));
  if (!active.length) return { ok: true, steps: [], excluded_agent_ids: [...excluded], independent: true };

  const existingById = new Map(existingRaw.map((step) => [step.step_id, step]));
  const existingByAgent = new Map<string, PlannedDependencyStep>();
  for (const step of existingRaw) {
    if (step.agent_id && active.includes(step.agent_id)) existingByAgent.set(step.agent_id, step);
  }

  const stepIdByAgent = new Map<string, string>();
  const pending: PlannedDependencyStep[] = [];
  for (const id of active) {
    const existing = existingByAgent.get(id);
    if (existing) {
      stepIdByAgent.set(id, existing.step_id);
      continue;
    }
    const stepId = newStepId(taskId, id);
    stepIdByAgent.set(id, stepId);
    pending.push({ step_id: stepId, agent_id: id, depends_on: [], required_inputs: [] });
  }
  if (new Set(stepIdByAgent.values()).size !== stepIdByAgent.size) {
    return { ok: false, reason: 'duplicate_step', detail: 'selected agents resolved to the same step id' };
  }
  for (const step of pending) {
    if (existingById.has(step.step_id)) {
      return { ok: false, reason: 'duplicate_step', detail: step.step_id };
    }
  }

  const workById = new Map<string, PlannedDependencyStep>([
    ...existingRaw.map((step) => [step.step_id, step] as const),
    ...pending.map((step) => [step.step_id, step] as const),
  ]);
  // Text inference may add edges, but it may never argue with a dependency
  // that the same root task already confirmed. Keep a frozen copy of the
  // confirmed graph: text-vs-text contradictions must still remain visible as
  // cycles and be blocked by validation.
  const confirmedById = new Map(existingRaw.map((step) => [step.step_id, step] as const));

  const order = sequenceEdgesFromText(masked, resolution.occurrences, active);
  if (order.needsOrder) return { ok: false, reason: 'needs_order', agent_ids: active };

  for (const [upstreamAgent, downstreamAgent] of order.edges) {
    const upstreamId = stepIdByAgent.get(upstreamAgent);
    const downstreamId = stepIdByAgent.get(downstreamAgent);
    if (!upstreamId || !downstreamId) continue;
    const downstream = workById.get(downstreamId);
    if (!downstream) continue;
    // Confirmed workflow dependencies take precedence: do not add an inferred
    // edge that would contradict an existing same-task dependency direction.
    if (dependsOnStep(confirmedById, upstreamId, downstreamId)) continue;
    if (dependsOnStep(confirmedById, downstreamId, upstreamId)) continue;
    if (!downstream.depends_on.includes(upstreamId)) {
      downstream.depends_on = [...downstream.depends_on, upstreamId];
      if (!downstream.required_inputs.length) downstream.required_inputs = ['result'];
    }
  }

  const roots = active.map((id) => stepIdByAgent.get(id)!).filter(Boolean);
  const closure = dependencyClosure(workById, roots);
  const orderedSteps = [
    ...existingRaw.filter((step) => closure.has(step.step_id)),
    ...pending.filter((step) => closure.has(step.step_id)),
  ];
  const verdict = validateDependencySteps(orderedSteps, { foreignStepIds: input.foreignStepIds });
  if (verdict.ok === false) return verdict;
  if (orderedSteps.some((step) => step.agent_id && !active.includes(step.agent_id) && !existingById.has(step.step_id))) {
    return { ok: false, reason: 'invalid_step', detail: 'unknown actor in dependency closure' };
  }

  return {
    ok: true,
    steps: orderedSteps,
    excluded_agent_ids: [...excluded],
    independent: orderedSteps.every((step) => step.depends_on.length === 0),
  };
}
