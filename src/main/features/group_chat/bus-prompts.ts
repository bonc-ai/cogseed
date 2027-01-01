import * as path from "node:path";
import { createLogger } from "../../logger";
import { buildSharedContextSummaryFromContext, readActiveCollaborationState } from "./collaboration";
import { buildMention } from "./router";
import { collaborationDisplayText } from './personal-collaboration-intent';
import { readState, type StateFile } from "./state";
import { userAgentsDir, userMarketplaceAgentsDir } from "../../paths";
import * as agentsFeat from "../agents";
import { readDisabledSets } from "../component_enabled";
import { buildLanguageDirective, descriptionLang, normalizeLang, t } from "../../i18n";
import { getLanguage, getUiLanguage } from "../config";
import { compactPromptDescription, listSkillSpecsForUser } from "../../model/core-agent/skill-registry";
import { buildRuntimeDatetimeBlock } from "../../prompts/runtime_context";

const log = createLogger('group_chat.bus.prompts');

export function _firstNonBlankText(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "";
}

function _buildOrchestrationStateBlock(
  ledger: NonNullable<StateFile["orchestration_ledger"]> | undefined,
): string {
  if (!ledger) return "(none)";
  return [
    "<orchestration-ledger>",
    JSON.stringify(
      {
        id: ledger.id,
        kind: ledger.kind,
        status: ledger.status,
        blocked_on: ledger.blocked_on,
        source_tool: ledger.source_tool || "",
        owner_agent_id: ledger.owner_agent_id,
        owner_agent_name: ledger.owner_agent_name || "",
        form_id: ledger.form_id || "",
        user_goal: ledger.user_goal,
        handoff_message: ledger.handoff_message,
        resume_instruction: ledger.resume_instruction,
        created_at: ledger.created_at,
        updated_at: ledger.updated_at,
        interrupted_at: ledger.interrupted_at || "",
        interrupt_message: ledger.interrupt_message || "",
      },
      null,
      2,
    ),
    "</orchestration-ledger>",
  ].join("\n");
}

// ── System prompts ───────────────────────────────────────────────────────

export async function buildActiveSharedTaskContextBlock(
  uid: string,
  cid: string,
): Promise<string> {
  try {
    const active = await readActiveCollaborationState(uid, cid);
    if (!active) return "";
    const summary = buildSharedContextSummaryFromContext(active.context);
    if (!summary.trim()) return "";
    const gate = active.snapshot.blocking_gate;
    const gateBlock = gate
      ? [
          "",
          "### Blocking Gate",
          `Gate: ${gate.name}`,
          `Status: ${gate.status}`,
          gate.reason ? `Reason: ${gate.reason}` : "",
          "Instruction: this workflow is blocked. Do not call dispatch_to, hand_off_to, or run_worker until the user approves/rejects the gate or explicitly asks for a non-dispatch explanation of the blocker.",
        ]
          .filter(Boolean)
          .join("\n")
      : "";
    return `### Shared task context
<shared-task-context>
${summary.trim()}${gateBlock}
</shared-task-context>`;
  } catch (err) {
    log.warn(
      `shared task context prompt injection failed cid=${cid}: ${(err as Error).message}`,
    );
    return "";
  }
}

export async function _buildActiveSharedTaskContextBlockForTest(
  uid: string,
  cid: string,
): Promise<string> {
  return buildActiveSharedTaskContextBlock(uid, cid);
}

export async function buildSpaceBuilderSystemPrompt(uid: string): Promise<string> {
  const { prompts } = await import("../../prompts/loader");
  const [agentsFeat, templatesFeat] = await Promise.all([
    import("../agents"),
    import("../personal_ontology_contract"),
  ]);
  const [skills, agents, templates, scenarios] = await Promise.all([
    listSkillSpecsForUser(uid).then((specs) => {
      const disabled = readDisabledSets(uid).skills;
      return specs.filter((s) => !s.ownerAgent && !disabled.has(s.id));
    }),
    agentsFeat.listChatDispatchableAgentsForUser(uid).catch(() => []),
    templatesFeat.listRoleTemplateCatalog(),
    templatesFeat.listRoleScenarios(),
  ]);
  const clip = (s: string, n = 90) => {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };
  const skillsBlock = skills.length
    ? skills
        .map((s) => {
          const desc = s.description_zh || s.description_en || "";
          return `- ${s.name || s.id}（id: ${s.id}）— ${clip(desc)}`;
        })
        .join("\n")
    : "（暂无可用技能）";
  const agentsBlock = agents.length
    ? agents.map((a) => {
        const desc = (a as { description_zh?: string; description_en?: string }).description_zh
          || (a as { description_zh?: string; description_en?: string }).description_en
          || (a as { description?: string }).description
          || "";
        return `- ${a.name || a.agent_id}（id: ${a.agent_id}）— ${clip(desc)}`;
      }).join("\n")
    : "（暂无可用智能体）";
  const templatesBlock = templates.length
    ? templates.map((t) => `- ${t.name}（id: ${t.templateId}）— ${clip(t.description || "")}`).join("\n")
    : "（暂无角色模板）";
  const scenariosBlock = scenarios.length
    ? scenarios.map((s) => {
        const extra = s.suggestedSecondaryTemplateIds?.length
          ? `，可配模板: ${s.suggestedSecondaryTemplateIds.join("/")}`
          : "";
        return `- ${s.name}（id: ${s.scenarioId}）— ${clip(s.description || "")}${extra}`;
      }).join("\n")
    : "（暂无场景）";
  const main = renderPromptWithSharedRules(
    prompts,
    "space_builder",
    {
      skills_block: skillsBlock,
      agents_block: agentsBlock,
      templates_block: templatesBlock,
      scenarios_block: scenariosBlock,
    },
    false,
  );
  return appendLanguageDirective(main);
}

export async function buildCommanderSystemPrompt(
  uid: string,
  cid: string,
  allowedAgentIds: readonly string[] | null,
  workingDir: string,
  options: { reception?: boolean; forecastAvailable?: boolean } = {},
): Promise<string> {
  // Trusted inbound A2A reception: the host's private orchestration ledger,
  // shared task context and KStar state must not enter the visitor's prompt.
  const reception = options.reception === true;
  const { prompts } = await import("../../prompts/loader");
  const allAgentsList = await buildAgentsIndexBlock(uid, allowedAgentIds);
  const permState = (() => {
    try {
      const s = require("../permissions").getLocalExecState() as {
        granted: boolean;
      };
      return s.granted
        ? "**Granted** (write/execute tools available)"
        : "**Not granted** (the user must enable it under \"Settings → Tool Execution Access\")";
    } catch {
      return "**Not granted**";
    }
  })();
  // Stable sections first (cache-friendly), runtime injection last.
  // Canonical shared prompt blocks are appended BEFORE the runtime block in
  // chat_commander.md so they stay in the cached prefix.
  // Note: skill / agent ROOT path constants are NOT passed in here anymore —
  // they live inline in the rendered `agents_index` block (built by
  // `buildAgentsIndexBlock`) and the `## Available skills` block (built by
  // `skill-registry.renderSkillLines`), so the LLM sees ROOT values right
  // next to the entries that consume them. Reintroducing $*_dir vars would
  // recreate the cross-section path-constants design that mis-fires under
  // training-prior layouts.
  const envSummary = (() => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const pkgs = require("../packages") as typeof import("../packages");
      return pkgs.buildEnvSummaryLine(uid);
    } catch {
      return "No external package CLIs installed.";
    }
  })();
  const stateFile = await readState(uid, cid).catch(() => null);
  const main = renderPromptWithSharedRules(
    prompts,
    "chat_commander",
    {
      agents_index: allAgentsList,
      forecast_instructions: options.forecastAvailable
        ? prompts.load('chat_commander_forecast', {}) : '',
      orchestration_state: reception
        ? ""
        : _buildOrchestrationStateBlock(stateFile?.orchestration_ledger),
      os:
        process.platform === "darwin"
          ? "macOS"
          : process.platform === "win32"
            ? "Windows"
            : process.platform,
      working_dir: workingDir,
      shell_hint:
        process.platform === "win32"
          ? "On native Windows, command execution runs in PowerShell by default. Use `$env:NAME`, `;`, and PowerShell-native pipelines; do not use POSIX `&&`, heredocs, `head`, `mktemp`, or `/dev/null`. Invoke quoted executables with `&`, for example `& \"$env:COGSEED_NODE\" \"$env:COGSEED_PC_DIR/bin/run-skill.cjs\" ...`."
          : "",
      local_exec_state: permState,
      env_summary: envSummary,
      shared_task_context_block: reception
        ? ""
        : await buildActiveSharedTaskContextBlock(
          uid,
          cid,
        ),
      output_format_hint: buildOutputFormatHint("auto"),
    },
    true,
  );
  return appendLanguageDirective(main);
}

type SharedPromptTemplate =
  "chat_commander" | "chat_agent_in_group" | "chat_cli_agent" | "space_builder";
type PromptTemplateArgs = Record<string, string | number | boolean>;
type PromptLoader = {
  load(template: string, args?: PromptTemplateArgs): string;
};

/** Merge canonical static blocks into a per-role prompt. The blocks carry
 *  contracts and rules shared across roles; duplicating them in role .md
 *  files would drift. They are inserted immediately before the single
 *  `## Runtime injection` section so the runtime-variable tail stays last
 *  for KV cache stability. */
function concatSharedRules(main: string, shared: string | string[]): string {
  const blocks = (Array.isArray(shared) ? shared : [shared])
    .map((block) => block.trim())
    .filter(Boolean);
  if (!blocks.length) return main;
  const combined = blocks.join("\n\n---\n\n");
  const marker = "## Runtime injection";
  const idx = main.indexOf(marker);
  if (idx < 0) return `${main}\n\n---\n\n${combined}`;
  return `${main.slice(0, idx)}---\n\n${combined}\n\n${main.slice(idx)}`;
}

export function renderPromptWithSharedRules(
  promptLoader: PromptLoader,
  template: SharedPromptTemplate,
  args: PromptTemplateArgs,
  includeGeneralSharedRules: boolean,
): string {
  const blocks = [
    promptLoader.load("chat_shared_task_context_protocol", {}),
    promptLoader.load("chat_reply_policy", {}),
    ...(includeGeneralSharedRules
      ? [promptLoader.load("chat_shared_rules", {})]
      : []),
  ];
  return concatSharedRules(promptLoader.load(template, args), blocks);
}

export async function _renderPromptWithSharedRulesForTest(
  template: SharedPromptTemplate,
  args: PromptTemplateArgs,
  includeGeneralSharedRules: boolean,
): Promise<string> {
  const { prompts } = await import("../../prompts/loader");
  return renderPromptWithSharedRules(
    prompts,
    template,
    args,
    includeGeneralSharedRules,
  );
}

/** Put low-frequency language context at the head of the dynamic region, while
 *  keeping the date tail last because it can change between turns. */
export function appendLanguageDirective(prompt: string): string {
  const language = buildLanguageDirective(getUiLanguage());
  const marker = "## Runtime injection";
  const idx = prompt.indexOf(marker);
  const withLanguage =
    idx < 0
      ? `${prompt}\n\n---\n\n${language}`
      : `${prompt.slice(0, idx)}${language}\n\n---\n\n${prompt.slice(idx)}`;
  return `${withLanguage}\n\n---\n\n${buildRuntimeDatetimeBlock()}`;
}

// Render the agents-index block injected into commander's system prompt.
//
// Format:
//   `\`read_file(<ROOT>/<id>/agent.json)\` — ROOT by Source:\n` +
//   `- builtin: <abs path>\n` +
//   `- platform: <abs path>\n` +
//   `- custom:  <abs path>\n` +
//   `Use these ROOT values verbatim. \`id:\` is tool-call input only — prose mentions agents as @<name>.\n\n` +
//   per-entry lines `- @<name> (Source: builtin|platform|custom, id: <agent_id>) — desc` + optional marker lines:
//   `  inputs: read agent.json before dispatch`
//   `  interactive: true`
//
// Why expose id and ROOT inline: the prior layout hid
// agent_id (to discourage hex-id leak in user prose) and put paths in a
// separate `## Resource locations` section. That forced commander to run
// `search_files` for the matching agent.json, extract id from the dir
// segment, then `read_file` — two LLM round-trips. The hidden-id design
// also relied on the LLM to navigate path constants between sections.
// Now: id is shown next to its entry (one round-trip read), and the ROOT
// values live right next to the entries so there is nothing to construct.
// Hex-id leak prevention shifts to (a) the explicit "prose uses @<name>"
// hint here, and (b) the existing `@<id>` → `@<name>` rewrite in router.
// Exported (with `_…ForTest` suffix mirroring `_cidStateForTest` below) so
// the agents-index format can be pinned by fixture without spinning up the
// full bus pipeline. Treat as test-only — production callers stay inside
// `buildCommanderSystemPrompt`.
export async function _buildAgentsIndexBlockForTest(
  uid: string,
): Promise<string> {
  return buildAgentsIndexBlock(uid);
}

/** Render the agents-index block. When `allowedIds` is provided, only those
 *  agent ids are rendered (project-scoped commander view). `null` /
 *  `undefined` = no filter (legacy global view, used for orphan
 *  conversations). Empty array = render `(no agents)` block — the project
 *  has zero bound agents. Unknown ids in the allowlist are silently
 *  dropped (loader is the source of truth). */
export async function buildAgentsIndexBlock(
  uid: string,
  allowedIds?: readonly string[] | null,
): Promise<string> {
  const customRoot = path.resolve(userAgentsDir(uid));
  const marketplaceRoot = path.resolve(userMarketplaceAgentsDir(uid));
  const header = [
    "`read_file(<ROOT>/<id>/agent.json)` — ROOT by Source:",
    `- builtin: ${marketplaceRoot}`,
    `- platform: ${marketplaceRoot}`,
    `- custom:  ${customRoot}`,
    "Use these ROOT values verbatim. `id:` is tool-call input only — prose mentions agents as @<name>.",
    "",
  ].join("\n");
  if (Array.isArray(allowedIds) && !allowedIds.length) return `${header}(no agents)`;
  try {
    const { pickDescription } = await import("#core-agent");
    const lang = descriptionLang(getLanguage());
    const allowed = allowedIds && new Set(allowedIds);
    const list = allowed ? await invitedAgents(uid, (await agentsFeat.listAgentDispatchSpecsForUser(uid))
      .filter(agent => agent.enabled !== false && allowed.has(agent.agent_id)).map(agent => agent.agent_id))
      : (await agentsFeat.listChatDispatchableAgentsForUser(uid)).filter(agent => agent.enabled !== false);
    if (!list.length) return `${header}(no agents)`;
    const entries = list
      .map((a: any) => {
        const name = a.name || a.agent_id;
        const description = compactPromptDescription(pickDescription(a, lang));
        const desc = description ? ` — ${description}` : "";
        const source = agentsFeat.agentPrioritySource(a);
        const head = `- ${buildMention(name)} (Source: ${source}, id: ${a.agent_id})${desc}`;
        const inputs = Array.isArray(a.inputs) ? a.inputs : null;
        const markers: string[] = [];
        if (inputs && inputs.length) {
          markers.push("inputs: read agent.json before dispatch");
        }
        if (a.interactive === true) {
          markers.push("interactive: true");
        }
        return markers.length ? `${head}\n  ${markers.join("\n  ")}` : head;
      })
      .join("\n");
    return `${header}${entries}`;
  } catch {
    return `${header}(no agents)`;
  }
}

async function invitedAgents(uid: string, ids: readonly string[]) {
  const agents = await Promise.all([...new Set(ids)].map(async id => {
    const agent = await agentsFeat.getAgentForChatDispatch(uid, id).catch(() => null);
    return agent?.agent_id === id && agent.enabled !== false ? agent : null;
  }));
  return agents.filter((agent): agent is agentsFeat.Agent => !!agent);
}

export async function buildPersonalBotCollaboratorsBlock(uid: string, allowedIds: readonly string[], hasCandidatesTool = true): Promise<string> {
  const policy = [
    'Never scan local assistant or package directories to discover collaborators.',
    hasCandidatesTool ? 'When asked who can join, call list_collaboration_candidates.'
      : 'Only describe the supplied roster. Broader availability cannot be verified.',
    'Never show internal IDs or raw placeholders to users.',
  ].join(' ');
  const agents = allowedIds.length ? await invitedAgents(uid, allowedIds) : [];
  if (!agents.length) return 'No other local collaborators are currently invited for this turn. ' + policy;
  const { pickDescription } = await import('#core-agent');
  const lang = descriptionLang(getLanguage());
  return [
    'Invited local collaborators for this turn. The id field is for tool calls only. ' + policy,
    ...agents.map(agent => JSON.stringify({
      name: collaborationDisplayText(agent.name, allowedIds) || t('chat.invite_unnamed'),
      description: collaborationDisplayText(compactPromptDescription(pickDescription(agent, lang)), allowedIds),
      id: agent.agent_id,
    })),
  ].join('\n');
}

export async function buildAgentInGroupSystemPrompt(
  uid: string,
  cid: string,
  agent: {
    name?: string;
    description?: string;
    description_zh?: string;
    description_en?: string;
    workflow?: string;
    agent_id: string;
    inputs?: unknown;
    output_format?: string;
    interactive?: boolean;
    profile?: unknown;
  },
  workingDir: string,
  options: { reception?: boolean } = {},
): Promise<string> {
  // Trusted inbound A2A reception: the host's shared task context is private
  // host state and must not enter the visitor's prompt.
  const reception = options.reception === true;
  const { prompts } = await import("../../prompts/loader");
  // Render the agent's declared inputs schema so the LLM knows when to
  // emit a fenced agent-input-form block. UI-only narrative fields
  // (description, placeholder) are stripped — the model needs id / type
  // / required / default / label / options to extract values, not the
  // multi-line user-facing copy. Empty / absent schema → empty placeholder
  // so the prompt branch "if you have inputs_schema" simply doesn't trigger.
  const rawInputs = resolveAgentInputsForRuntime(agent.inputs, getLanguage());
  const slimmed = rawInputs.map((f: any) => {
    const {
      description: _d,
      placeholder: _p,
      default_by_ui_language: _dui,
      ...rest
    } = f;
    return rest;
  });
  const inputsSchemaJson = slimmed.length ? JSON.stringify(slimmed) : "";
  const runtimeGuidance = buildAgentRuntimeGuidance(agent.profile);
  // Skill ROOT path constants are NOT passed in here either — the
  // skill-registry render block embeds them inline, see commander
  // counterpart above.
  const main = renderPromptWithSharedRules(
    prompts,
    "chat_agent_in_group",
    {
      name: agent.name || "",
      agent_id: agent.agent_id,
      description: pickAgentRuntimeDescription(agent),
      workflow: (agent.workflow || "").trim() || "(not provided)",
      agent_runtime_guidance: runtimeGuidance,
      inputs_schema: inputsSchemaJson || "(none)",
      shared_task_context_block: reception
        ? ""
        : await buildActiveSharedTaskContextBlock(
          uid,
          cid,
        ),
      working_dir: workingDir,
      output_format_hint: buildOutputFormatHint(agent.output_format),
      plan_interaction_hint: buildPlanInteractionHint(
        agent.interactive === true,
      ),
    },
    true,
  );
  return appendLanguageDirective(main);
}

export function resolveAgentInputsForRuntime(
  inputs: unknown,
  uiLanguage: unknown,
): any[] {
  const rawInputs = Array.isArray(inputs) ? inputs : [];
  const normalizedUiLanguage = normalizeLang(uiLanguage) ?? "en";
  return rawInputs.map((field: any) => {
    if (!field || typeof field !== "object") return field;
    const defaults = field.default_by_ui_language;
    if (!defaults || typeof defaults !== "object" || Array.isArray(defaults))
      return field;
    const resolvedDefault =
      defaults[normalizedUiLanguage] ?? defaults.en ?? field.default;
    return {
      ...field,
      default: resolvedDefault,
    };
  });
}

export function _resolveAgentInputsForRuntimeForTest(
  inputs: unknown,
  uiLanguage: unknown,
): any[] {
  return resolveAgentInputsForRuntime(inputs, uiLanguage);
}

function pickAgentRuntimeDescription(agent: {
  description?: string;
  description_zh?: string;
  description_en?: string;
}): string {
  const legacy =
    typeof agent.description === "string" ? agent.description.trim() : "";
  const zh =
    typeof agent.description_zh === "string" ? agent.description_zh.trim() : "";
  const en =
    typeof agent.description_en === "string" ? agent.description_en.trim() : "";
  if (legacy) return legacy;
  return descriptionLang(getLanguage()) === "zh"
    ? zh || en || "(not provided)"
    : en || zh || "(not provided)";
}

export function buildAgentRuntimeGuidance(profile: unknown): string {
  if (!profile || typeof profile !== "object") return "(none)";
  const src = profile as Record<string, unknown>;
  const textList = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .map((item) => {
            if (typeof item === "string") return item.trim();
            if (!item || typeof item !== "object") return "";
            const obj = item as Record<string, unknown>;
            return String(obj.title || obj.description || "").trim();
          })
          .filter(Boolean)
      : [];
  const role = typeof src.role === "string" ? src.role.trim() : "";
  const dispatch = typeof src.dispatch === "string" ? src.dispatch.trim() : "";
  const knowhow = textList(src.knowhow);
  const standards = textList(src.standards);
  const sections: string[] = [];
  if (role || dispatch) {
    const lines = [
      "### Agent role notes",
      ...(role ? [`- Role: ${role}`] : []),
      ...(dispatch ? [`- Dispatch fit: ${dispatch}`] : []),
    ];
    sections.push(lines.join("\n"));
  }
  if (knowhow.length) {
    sections.push(
      [
        "### Agent strengths",
        "Use these as stable task areas and capabilities where this agent should perform especially well. If the inbound task falls outside them, be explicit about the mismatch instead of overstating confidence.",
        ...knowhow.map((item) => `- ${item}`),
      ].join("\n"),
    );
  }
  if (standards.length) {
    sections.push(
      [
        "### Delivery standards",
        "Mandatory handoff criteria. Before your final reply, silently compare the result against every item below. Revise unmet items; if a standard cannot be met, state the exact blocker clearly.",
        ...standards.map((item) => `- ${item}`),
      ].join("\n"),
    );
  }
  return sections.length ? sections.join("\n\n") : "(none)";
}

export function buildPlanInteractionHint(interactive: boolean): string {
  if (!interactive) return "";
  return [
    "### Plan interaction",
    "In a plan step, only a blocking required input or approval warrants a structured pause. Reuse known values and proceed with reversible defaults for optional preferences.",
    "Run your own Information sufficiency check before completing the step. If it fails, output only: a brief blocker sentence, one `<agent-input-form>` with one focused field by default and at most three required fields, and `<plan-interaction status=\"open\" />`.",
    "Required open shape: brief blocker sentence, then `<agent-input-form>` JSON, then `<plan-interaction status=\"open\" />`.",
    "Do not include a recommendation, diagnosis, plan, report, or a \"needed information\" section in an open reply; the form fields are the questions.",
    "After submission, proceed unless a new required input or approval blocks the step. When the step is complete, include `<plan-interaction status=\"closed\" />`.",
  ].join("\n");
}

/** Render the `output_format` preference as a worker prompt hint. It lives in
 *  the stable `## Response presentation` section instead of runtime context:
 *  it only changes when an agent's output-format preference changes or we add
 *  new presentation primitives. `'auto'` and missing both inject the same
 *  intelligent chooser; `'markdown_only'` and `'allow_artifacts'` are accepted
 *  as legacy aliases for on-disk back-compat. See `chat_shared_rules.md`
 *  "Output formats" for the underlying primitives. */
export function buildOutputFormatHint(format: string | undefined): string {
  const preference = [
    "### Presentation preference",
    "For a short summary or text to forward, give one ready-to-send version unless the user requests alternatives. Keep within the requested length. Omit commentary, self-evaluation and estimated counts. Only state a count if requested and measured from the final text.",
  ].join("\n");
  switch (format) {
    case "text":
    case "markdown_only":
      return preference + "\nstandard reply output: use plain text or Markdown only. Do NOT emit `:::dashboard` blocks or call `create_artifact`.";
    case "dashboard":
      return [
        preference,
        "dashboard output: use a valid fenced `:::dashboard` JSON block for read-only structured snapshots.",
        "Follow the `Output formats` schema exactly. Do NOT call `create_artifact`.",
      ].join("\n");
    case "artifact":
    case "allow_artifacts":
      return [
        preference,
        "This agent is configured to allow interactive apps: use `:::dashboard` for static/read-only structured snapshots; call `create_artifact` only when the user must operate the result.",
        "Choose artifacts for click/type/filter/sort/calculate/drill-down/simulate; static results prefer `:::dashboard`.",
      ].join("\n");
    case "auto":
    default:
      return [
        preference,
        "This actor is configured for automatic output layout: choose the lightest useful presentation.",
        "- Use plain text and natural paragraphs for everyday replies. Reserve Markdown for requested formats, code and links.",
        "- Use `:::dashboard` only for requested static/read-only structured snapshots; emit a valid fenced `:::dashboard` JSON block per `Output formats`.",
        "- Use `create_artifact` only when the user must operate the result (click/type/filter/sort/calculate/drill-down/simulate).",
        "No decorative dashboards/artifacts. Respect explicit user constraints.",
      ].join("\n");
  }
}

// Test-only export so the prompt-level output-format contract is pinned
// without booting a full group-chat worker.
export function _buildOutputFormatHintForTest(
  format: string | undefined,
): string {
  return buildOutputFormatHint(format);
}

export function _buildPlanInteractionHintForTest(interactive: boolean): string {
  return buildPlanInteractionHint(interactive);
}
