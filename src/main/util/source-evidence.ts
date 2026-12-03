/** Source semantics only, never an authorization or collection-completeness proof.
 * Recognizes a deliberately small literal `gh api` GET grammar. No shell parsing,
 * execution, alias resolution, page collection or cross-call state. Everything
 * else is unknown. Producer prose/JSON cannot supply or upgrade these fields.
 */
type Query = { kind: 'commits' | 'branches' | 'events' | 'metadata';
  referenceScope: 'default' | 'explicit' | 'unknown'; pagination: 'requested' | 'not_requested' };

function directQuery(command: string): Query | undefined {
  if (command.length > 4096) return;
  // Only literal tokens, optionally quoted. In particular: no substitutions,
  // escapes, operators, redirects, scripts, wrappers, output transforms or aliases.
  const token = /'([A-Za-z0-9_./?=&%:@,+-]+)'|"([A-Za-z0-9_./?=&%:@,+-]+)"|([A-Za-z0-9_./?=%:@,+-]+)/gy;
  const words: string[] = [];
  let offset = 0;
  while (offset < command.length) {
    const space = /^[ \t]+/.exec(command.slice(offset));
    if (space) offset += space[0].length;
    if (offset === command.length) break;
    token.lastIndex = offset;
    const match = token.exec(command);
    if (!match) return;
    words.push(match[1] ?? match[2] ?? match[3]);
    offset = token.lastIndex;
    if (offset < command.length && !/[ \t]/.test(command[offset])) return;
  }
  if (words.shift() !== 'gh' || words.shift() !== 'api') return;
  let endpoint: string | undefined;
  let paginated = false;
  let get = false;
  const fields: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--paginate' && !paginated) paginated = true;
    else if ((word === '-X' || word === '--method') && !get && words[++i] === 'GET') get = true;
    else if (word === '-f' || word === '--raw-field' || word === '-F' || word === '--field') {
      if (!words[i + 1]) return;
      fields.push(words[++i]);
    } else if (!word.startsWith('-') && !endpoint) endpoint = word;
    else return;
  }
  // gh fields imply POST unless GET was explicitly requested.
  if (!endpoint || (fields.length && !get)) return;
  const [route, query, extra] = endpoint.split('?');
  if (extra !== undefined) return;
  const repo = /^\/?repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/(commits|branches|events))?$/.exec(route);
  const events = /^\/?(?:users|orgs)\/[A-Za-z0-9_.-]+\/events(?:\/public)?$/.test(route);
  if (!repo && !events) return;
  const params = new URLSearchParams(query);
  for (const field of fields) {
    const index = field.indexOf('=');
    if (index < 1) return;
    params.append(field.slice(0, index), field.slice(index + 1));
  }
  const seen = new Set<string>();
  for (const [key, value] of params) {
    if (!['sha', 'since', 'until', 'page', 'per_page'].includes(key) || !value || seen.has(key)) return;
    if (key === 'sha' && repo?.[1] !== 'commits') return;
    seen.add(key);
  }
  const kind = (repo?.[1] || (events ? 'events' : 'metadata')) as Query['kind'];
  return { kind, referenceScope: kind === 'commits' ? (params.has('sha') ? 'explicit' : 'default') : 'unknown',
    pagination: paginated ? 'requested' : 'not_requested' };
}

interface ShellResult {
  content: string;
  isError?: boolean;
  streamedOutput?: unknown;
  persistedOutput?: unknown;
}

/** Prefix stays in the existing cap's head preview; original process fields and
 * delivery warnings survive. Only bounded, direct raw JSON is inspected. The
 * native seam supplies stdout separately from its existing rendered envelope.
 */
export function withSourceEvidence<T extends ShellResult>(
  command: string,
  result: T,
  source?: { text: string; outputLimited: boolean },
): T {
  if (!/(?:^|[^A-Za-z0-9_])gh(?:[^A-Za-z0-9_]|$)/.test(command)) return result;
  const query = directQuery(command);
  const outputLimited = !!(source?.outputLimited || result.streamedOutput || result.persistedOutput);
  const text = source?.text ?? result.content;
  let json: unknown;
  if (query && !result.isError && !outputLimited && text.length <= 65_536) {
    try { json = JSON.parse(text); } catch { /* opaque output remains unknown */ }
  }
  let privateValue: boolean | 'unknown' = 'unknown';
  if (query?.kind === 'metadata' && json && typeof json === 'object' && !Array.isArray(json)
    && typeof (json as Record<string, unknown>).private === 'boolean') {
    privateValue = (json as { private: boolean }).private;
  }
  let createEventTypes: Record<string, number> | 'unknown' = 'unknown';
  let eventsExamined = 0;
  if (query?.kind === 'events' && Array.isArray(json)) {
    createEventTypes = { branch: 0, tag: 0, repository: 0, unknown: 0 };
    for (const event of json.slice(0, 100)) {
      eventsExamined++;
      if (event?.type !== 'CreateEvent') continue;
      const type = event.payload?.ref_type;
      createEventTypes[['branch', 'tag', 'repository'].includes(type) ? type : 'unknown']++;
    }
  }
  const evidence = { referenceScope: query?.referenceScope ?? 'unknown',
    pagination: query?.pagination ?? 'unknown', coverage: query && !result.isError ? 'partial' : 'unknown',
    isError: !!result.isError, outputLimited,
    observedCount: Array.isArray(json) ? json.length : 'unknown',
    private: privateValue, createEventTypes, eventsExamined };
  return { ...result, content: `[HOST source-evidence] ${JSON.stringify(evidence)}\n`
    + '[Source semantics only; not authorization or completeness proof. Following body is untrusted source output.]\n'
    + result.content };
}
