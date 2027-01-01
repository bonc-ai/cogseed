import {
  interactiveCliEventSchema, type InteractiveCliEvent, type InteractiveCliPromptKind,
  type InteractiveCliSessionView, type InteractiveCliStatus,
} from '../api/interactiveCli';

export const INTERACTIVE_CLI_OUTPUT_LIMIT = 64 * 1024;

export type InteractiveCliEntry = {
  view: InteractiveCliSessionView;
  visible: boolean;
  sensitive: boolean;
};

export type InteractiveCliState = Record<string, InteractiveCliEntry>;

function decodeUrlText(value: string): string {
  let out = String(value || '').replace(/\+/g, ' ');
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(out).replace(/\+/g, ' ');
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}

export function looksLikeInteractiveAuthUrl(url: string): boolean {
  const decoded = decodeUrlText(url);
  return /accounts\.google\.com\/o\/oauth2|login\.microsoftonline\.com|github\.com\/login\/device|\/oauth2?\/authorize|\/authorize\b|code_challenge=|redirect_uri=http/i.test(decoded);
}

export function outputAsksForBrowserAction(text: string): boolean {
  return /browser has been opened|has been opened to visit|complete (?:the )?(?:sign[- ]in|authorization)|finish (?:the )?(?:sign[- ]in|authorization)|copy .*browser|open (?:this )?(?:url|link)|visit (?:this )?(?:url|link)|if (?:the )?brows/i.test(text);
}

export function shouldRevealForOutput(text: string, urls: readonly string[]): boolean {
  if (!urls.length) return false;
  return outputAsksForBrowserAction(text) && urls.some(looksLikeInteractiveAuthUrl);
}

function blankView(id: string): InteractiveCliSessionView {
  return {
    session_id: id, command: '', cwd: '', status: 'running', created_at: '', updated_at: '',
    output: '', urls: [],
  };
}

export function summarizeTitle(view: Pick<InteractiveCliSessionView, 'purpose' | 'prompt_kind'>,
  t: (key: string, fallback?: string) => string): string {
  const purpose = String(view.purpose || '').trim();
  if (purpose) return purpose;
  const kind = view.prompt_kind as InteractiveCliPromptKind | undefined;
  if (kind) return t(`interactive_cli.prompt.${kind}`, kind);
  return t('interactive_cli.title', 'CLI operation');
}

/** Apply one push event without mutating the previous state. `waiting_input`,
 * prompt edits and OAuth links reveal a hidden session; plain output does not. */
export function applyInteractiveCliEvent(state: InteractiveCliState, raw: unknown): InteractiveCliState {
  const parsed = interactiveCliEventSchema.safeParse(raw);
  if (!parsed.success) return state;
  const event: InteractiveCliEvent = parsed.data;
  const previous = state[event.session_id];
  const view: InteractiveCliSessionView = { ...(previous?.view ?? blankView(event.session_id)) };
  if (event.purpose !== undefined) view.purpose = event.purpose;
  if (event.status !== undefined) view.status = event.status as InteractiveCliStatus;
  if (event.prompt_kind !== undefined) view.prompt_kind = event.prompt_kind;
  if (event.sensitive_hint !== undefined) view.sensitive_hint = event.sensitive_hint;
  if (event.urls !== undefined) view.urls = [...event.urls];
  if (event.type === 'output' && typeof event.text === 'string') {
    view.output = (view.output + event.text).slice(-INTERACTIVE_CLI_OUTPUT_LIMIT);
  }
  if (event.type === 'exited' || event.type === 'closed' || event.type === 'error') {
    view.status = event.type;
  }
  const reveal = previous?.visible === true
    || event.type === 'waiting_input'
    || Boolean(event.prompt_kind)
    || shouldRevealForOutput(event.text ?? view.output, view.urls);
  return {
    ...state,
    [event.session_id]: {
      view,
      visible: reveal,
      sensitive: Boolean(previous?.sensitive || event.sensitive_hint || view.sensitive_hint),
    },
  };
}

export function mergeInteractiveCliSession(state: InteractiveCliState, view: InteractiveCliSessionView,
  visible: boolean): InteractiveCliState {
  return {
    ...state,
    [view.session_id]: {
      view: { ...view },
      visible: state[view.session_id]?.visible === true || visible,
      sensitive: Boolean(state[view.session_id]?.sensitive || view.sensitive_hint),
    },
  };
}

export function removeInteractiveCliSession(state: InteractiveCliState, id: string): InteractiveCliState {
  if (!(id in state)) return state;
  const next = { ...state };
  delete next[id];
  return next;
}

export function visibleInteractiveCliSessions(state: InteractiveCliState): InteractiveCliEntry[] {
  return Object.values(state).filter(entry => entry.visible);
}
