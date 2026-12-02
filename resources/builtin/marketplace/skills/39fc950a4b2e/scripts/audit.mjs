import { createHash } from 'node:crypto';

const maxInputBytes = 16_000;
const fileNames = { json: 'release-audit.json', markdown: 'release-audit.md' };
const identity = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const digestFormat = /^sha256:[0-9a-f]{64}$/;
const timeFormat = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function fail(message) {
  throw new Error(message);
}

function requiredText(value, label) {
  if (typeof value !== 'string' || !value || value !== value.trim()
    || value.length > 240 || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) {
    fail(label + ' must be a non-empty single line of at most 240 characters');
  }
  return value;
}

function token(value, label) {
  if (typeof value !== 'string' || !identity.test(value)) fail(label + ' has an invalid identifier');
  return value;
}

function option(value, options, label) {
  if (!options.includes(value)) fail(label + ' must be one of ' + options.join(', '));
  return value;
}

function list(value, label, max) {
  if (!Array.isArray(value) || value.length > max) fail(label + ' must be an array of at most ' + max + ' entries');
  return value;
}

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(label + ' must be an object');
  return value;
}

function timestamp(value, label) {
  const match = typeof value === 'string' && value.match(timeFormat);
  if (!match) fail(label + ' needs an RFC 3339 timestamp with timezone');
  const [, yearText, monthText, dayText] = match;
  const [year, month, day] = [yearText, monthText, dayText].map(Number);
  const date = Date.parse(value);
  if (year < 1000 || month < 1 || month > 12 || day < 1
    || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || !Number.isFinite(date)) {
    fail(label + ' has an invalid timestamp');
  }
  return new Date(date).toISOString();
}

function uniqueMap(rows, field) {
  const result = new Map();
  for (const row of rows) {
    const key = row[field];
    if (result.has(key)) fail('duplicate ' + field + ': ' + key);
    result.set(key, row);
  }
  return result;
}

function idList(value, label) {
  const ids = list(value, label, 32).map(item => token(item, label));
  if (new Set(ids).size !== ids.length) fail(label + ' contains a duplicate identifier');
  return ids;
}

function parseEvidence(value) {
  const { release, features, merges, checks, incidents } = record(value, 'evidence');
  const scope = list(features, 'features', 50).map((entry, index) => {
    const label = 'features[' + index + ']';
    const f = record(entry, label);
    return {
      id: token(f.id, label + '.id'),
      title: requiredText(f.title, label + '.title'),
      target: token(f.target, label + '.target'),
      source: requiredText(f.source, label + '.source'),
      requiredQa: idList(f.requiredQa, label + '.requiredQa'),
      dependsOn: idList(f.dependsOn, label + '.dependsOn'),
    };
  });
  if (!scope.length) fail('features must contain at least one entry');
  const byId = uniqueMap(scope, 'id');
  function featureId(value, label) {
    const id = token(value, label);
    if (!byId.has(id)) fail(label + ' refers to an unknown feature: ' + id);
    return id;
  }
  for (const item of scope) {
    for (const dependency of item.dependsOn) featureId(dependency, item.id + '.dependsOn');
  }
  const mergeRows = list(merges, 'merges', 50).map((entry, index) => {
    const label = 'merges[' + index + ']';
    const row = record(entry, label);
    return {
      featureId: featureId(row.featureId, label + '.featureId'),
      status: option(row.status, ['MERGED', 'REVIEW', 'OPEN'], label + '.status'),
      source: requiredText(row.source, label + '.source'),
    };
  });
  const checkRows = list(checks, 'checks', 200).map((entry, index) => {
    const label = 'checks[' + index + ']';
    const row = record(entry, label);
    return {
      id: token(row.id, label + '.id'),
      key: token(row.key, label + '.key'),
      at: timestamp(row.at, label + '.at'),
      status: option(row.status, ['PASS', 'FAIL', 'UNKNOWN'], label + '.status'),
      source: requiredText(row.source, label + '.source'),
    };
  });
  uniqueMap(checkRows, 'id');
  const incidentRows = list(incidents, 'incidents', 200).map((entry, index) => {
    const label = 'incidents[' + index + ']';
    const row = record(entry, label);
    return {
      id: token(row.id, label + '.id'),
      featureId: featureId(row.featureId, label + '.featureId'),
      at: timestamp(row.at, label + '.at'),
      status: option(row.status, ['OPEN', 'RESOLVED'], label + '.status'),
      severity: option(row.severity, ['BLOCKER', 'MINOR'], label + '.severity'),
      source: requiredText(row.source, label + '.source'),
    };
  });
  return {
    release: token(release, 'release'),
    features: byId,
    merges: uniqueMap(mergeRows, 'featureId'),
    checks: histories(checkRows, 'key', 'QA'),
    incidents: histories(incidentRows, 'id', 'incident'),
  };
}

function histories(rows, keyField, label) {
  const groups = new Map();
  for (const row of rows) {
    const key = row[keyField];
    const group = groups.get(key) || [];
    if (group.some(previous => previous.at === row.at)) fail(label + ' ' + key + ' has multiple records at the same timestamp');
    if (label === 'incident' && group.length && group[0].featureId !== row.featureId) {
      fail(label + ' ' + key + ' has conflicting feature IDs');
    }
    group.push(row);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.sort((a, b) => compare(b.at, a.at));
  return groups;
}

function audit(evidence) {
  const resolved = new Map();
  const visiting = new Set();
  const counts = { READY: 0, HOLD: 0, DEFER: 0 };
  function resolve(id) {
    if (resolved.has(id)) return resolved.get(id);
    if (visiting.has(id)) fail('dependency cycle at ' + id);
    visiting.add(id);
    const feature = evidence.features.get(id);
    const reasons = [];
    const sources = [feature.source];
    if (feature.target !== evidence.release) {
      reasons.push('OUT_OF_SCOPE');
    } else {
      const merge = evidence.merges.get(id);
      if (merge?.status !== 'MERGED') reasons.push('NOT_MERGED');
      if (merge) sources.push(merge.source);
      for (const key of feature.requiredQa) {
        const [current] = evidence.checks.get(key) || [];
        if (current?.status === 'FAIL') reasons.push('QA_FAIL:' + key);
        if (!current || current.status === 'UNKNOWN') reasons.push('QA_UNKNOWN:' + key);
        if (current) sources.push(current.source);
      }
      for (const [current] of evidence.incidents.values()) {
        if (current.featureId !== id) continue;
        if (current.status === 'OPEN' && current.severity === 'BLOCKER') reasons.push('OPEN_BLOCKER:' + current.id);
        sources.push(current.source);
      }
      for (const dependency of feature.dependsOn) {
        if (resolve(dependency).decision !== 'READY') reasons.push('DEPENDENCY_HOLD:' + dependency);
      }
    }
    const decision = feature.target !== evidence.release ? 'DEFER' : reasons.length ? 'HOLD' : 'READY';
    const item = { id, title: feature.title, decision, reasons, sources: [...new Set(sources)] };
    resolved.set(id, item);
    visiting.delete(id);
    counts[decision]++;
    return item;
  }
  const items = [...evidence.features.keys()].sort(compare).map(resolve);
  const revisions = [
    ...[...evidence.checks].filter(([, entries]) => entries.length > 1)
      .map(([key, [latest, previous]]) => ({ kind: 'QA', key, latest, previous })),
    ...[...evidence.incidents].filter(([, entries]) => entries.length > 1)
      .map(([key, [latest, previous]]) => ({ kind: 'Incident', key, latest, previous })),
  ].sort((a, b) => compare(a.kind, b.kind) || compare(a.key, b.key));
  return { release: evidence.release, counts, items, revisions };
}

function escapeMarkdown(text) {
  return text.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])
    .replace(/[\\`*_\[\]|]/g, '\\$&');
}

function markdown(result) {
  const lines = [
    '# Release audit ' + escapeMarkdown(result.release),
    '',
    '| ID | Item | Decision | Reasons | Sources |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const row of result.items) {
    const cells = [row.id, row.title, row.decision, row.reasons.join(', ') || '—', row.sources.join(', ')];
    lines.push('| ' + cells.map(escapeMarkdown).join(' | ') + ' |');
  }
  const { READY, HOLD, DEFER } = result.counts;
  lines.push('', 'READY ' + READY + ' · HOLD ' + HOLD + ' · DEFER ' + DEFER);
  if (result.revisions.length) lines.push('', '## Evidence revisions', '');
  for (const { kind, key, latest, previous } of result.revisions) {
    const detail = row => [row.at, row.status, row.id, row.source].map(escapeMarkdown).join(' ');
    lines.push('- ' + kind + ' ' + escapeMarkdown(key) + ': ' + detail(latest) + ' replaces ' + detail(previous) + '.');
  }
  return lines.join('\n') + '\n';
}

function render(mode, result) {
  const content = mode === 'json' ? JSON.stringify(result, null, 2) + '\n' : markdown(result);
  const hash = 'sha256:' + createHash('sha256').update(content, 'utf8').digest('hex');
  return { name: fileNames[mode], content, hash };
}

// Stay below the Skill runner's spill threshold even after JSON escaping.
function renderPage(artifact, offset) {
  const { content, ...metadata } = artifact;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= content.length
    || /[\uDC00-\uDFFF]/.test(content.charAt(offset))) fail('invalid artifact offset');
  let length = 0;
  let encodedBytes = 0;
  for (const char of content.slice(offset, offset + 1202)) {
    if (length + char.length > 1200) break;
    const bytes = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (encodedBytes + bytes > 1100) break;
    length += char.length;
    encodedBytes += bytes;
  }
  const end = offset + length;
  return { ...metadata, offset, content: content.slice(offset, end),
    ...(end < content.length ? { nextOffset: end } : {}) };
}

export default async function runAudit({ args }) {
  try {
    const [mode, input, optionArgument] = args;
    option(mode, ['json', 'markdown', 'verify'], 'mode');
    if ((mode === 'verify' ? args.length !== 3 : args.length < 2 || args.length > 3) || !input || Buffer.byteLength(input) > maxInputBytes) {
      fail('expected a mode and an evidence JSON argument of at most 16000 UTF-8 bytes, plus optional artifact offset or required verify hashes');
    }
    const result = audit(parseEvidence(JSON.parse(input)));
    if (mode !== 'verify') {
      const offset = optionArgument === undefined ? 0 : JSON.parse(optionArgument);
      return { ok: true, counts: result.counts, artifact: renderPage(render(mode, result), offset) };
    }

    const hashes = record(JSON.parse(optionArgument), 'readback hashes');
    const mismatches = Object.keys(fileNames).filter(format => {
      const hash = hashes[format];
      if (typeof hash !== 'string' || !digestFormat.test(hash)) fail('a readback sha256 hash is required for ' + format);
      return hash !== render(format, result).hash;
    }).map(format => fileNames[format]);
    return {
      ok: mismatches.length === 0,
      ...(mismatches.length ? { code: 'ARTIFACT_MISMATCH' } : {}),
      counts: result.counts,
      mismatches,
    };
  } catch (error) {
    return { ok: false, code: 'INVALID_INPUT', error: error instanceof SyntaxError ? 'invalid JSON' : error.message };
  }
}
