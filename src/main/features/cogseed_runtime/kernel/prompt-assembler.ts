import type { RuntimeKernelRequest } from './types';

export interface RuntimePromptTextSection {
  id: string;
  label?: string;
  text: string;
}

export interface RuntimePromptFileRef {
  id: string;
  label: string;
  kind: 'context_file' | 'attachment';
  preview?: string;
}

export interface AssembledRuntimeContext {
  textSections: RuntimePromptTextSection[];
  fileRefs: RuntimePromptFileRef[];
  diagnostics: {
    inputContextCount: number;
    inputAttachmentCount: number;
    truncated: boolean;
  };
}

export interface RuntimePromptAssemblyResult {
  system: string;
  user: string;
  diagnostics: {
    textChars: number;
    fileRefCount: number;
    truncated: boolean;
  };
}

const REDACTED_TRANSCRIPT_PATH = '[redacted-transcript-path]';
const REDACTED_ABSOLUTE_PATH = '[redacted-absolute-path]';

const TRANSCRIPT_PATH_PATTERN =
  /(?:(?:[A-Za-z]:[\\/]|\/)[^\s`"'<>]*?)?(?:(?:cloud\/(?:projects\/[^\s`"'<>/]+\/)?(?:chats|sessions)\/[^\s`"'<>]*?\.jsonl)|(?:local\/(?:cogseed_runtime\/)?sessions\/[^\s`"'<>]*?\.jsonl))/g;
const UNIX_FILESYSTEM_ROOTS = [
  'Users',
  'home',
  'tmp',
  'var',
  'private',
  'etc',
  'opt',
  'Volumes',
  'mnt',
  'run',
  'usr',
  'Applications',
  'Library',
  'workspace',
] as const;

const ABSOLUTE_PATH_BOUNDARY_PATTERN = "(^|[\\s([{<=:\"'`;,])";
const PATH_END_BOUNDARY_PATTERN = "(?=$|[\\s`\"'<>),.?!\\]}])";
const PATH_SEGMENT_PATTERN = "[^\\s`\"'<>/\\\\]+";
const PATH_SEGMENT_WITH_INTERNAL_SPACES_PATTERN = `${PATH_SEGMENT_PATTERN}(?: ${PATH_SEGMENT_PATTERN})*`;
const UNIX_FILESYSTEM_ROOT_PATTERN = UNIX_FILESYSTEM_ROOTS.join('|');
const UNIX_ABSOLUTE_PATH_PATTERN = new RegExp(
  ABSOLUTE_PATH_BOUNDARY_PATTERN
    + `\\/(?:${UNIX_FILESYSTEM_ROOT_PATTERN})(?:\\/${PATH_SEGMENT_WITH_INTERNAL_SPACES_PATTERN})*${PATH_END_BOUNDARY_PATTERN}`,
  'g',
);
const WINDOWS_DRIVE_PATH_SEGMENT_PATTERN = "[^\\\\/\\r\\n`\\\"'<>]+";
const WINDOWS_DRIVE_FINAL_SEGMENT_PATTERN = "[^\\\\/\\s\\r\\n`\\\"'<>),.?!;\\]}]+(?:\\.[^\\\\/\\s\\r\\n`\\\"'<>),.?!;\\]}]+)?";
const WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN = new RegExp(
  ABSOLUTE_PATH_BOUNDARY_PATTERN
    + `[A-Za-z]:[\\\\/](?:${WINDOWS_DRIVE_PATH_SEGMENT_PATTERN}[\\\\/])+${WINDOWS_DRIVE_FINAL_SEGMENT_PATTERN}`,
  'g',
);
const WINDOWS_UNC_ABSOLUTE_PATH_PATTERN = new RegExp(
  ABSOLUTE_PATH_BOUNDARY_PATTERN + `\\\\\\\\${PATH_SEGMENT_PATTERN}\\\\${PATH_SEGMENT_PATTERN}(?:\\\\${PATH_SEGMENT_PATTERN})*`,
  'g',
);

const FILE_METADATA_WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN = new RegExp(
  ABSOLUTE_PATH_BOUNDARY_PATTERN + "[A-Za-z]:[\\\\/][^\\r\\n`\\\"'<>),;\\]}]+",
  'g',
);
const FILE_METADATA_WINDOWS_UNC_ABSOLUTE_PATH_PATTERN = new RegExp(
  ABSOLUTE_PATH_BOUNDARY_PATTERN + "\\\\\\\\[^\\r\\n`\\\"'<>),;\\]}]+",
  'g',
);

export function buildRuntimeSystemPrompt(): string {
  return [
    'You are the CogSeed Runtime worker.',
    'Use only the explicit task, context, and attachments provided in this prompt.',
    'Do not infer hidden conversation history, private filesystem locations, or unavailable files.',
    'The working directory is the default output and execution location. Its directory name is not evidence that task materials exist there.',
    'Do not scan for materials merely because of the directory name; inspect files only when explicitly supplied as input/materials or when the task requires them. Explicitly supplied materials within the authorized scope may be read.',
    'Issue independent file reads in the same assistant response so the runtime can run them together. For known authorized paths to ordinary text or Markdown files, call read_file directly without a preliminary search or stat_file.',
    'Use stat_file before the first read of uncached PDF and Office files. When the previous read returns next_char, use it as the next charStart. Wait for prerequisites before dependent calls.',
    'When information is missing, say what is missing and proceed from the explicit material only.',
    'Source evidence: a repository commit query with no ref covers only the default branch; an explicit ref covers only that ref. To claim all current branches, paginate the branch inventory, traverse every commit page for every branch within the same time window, and merge/deduplicate by repo + full SHA. Requested pagination and command success alone never prove complete coverage.',
    'Report attempted/succeeded/failed, query scope, time fields and timezone, and author/identity evidence. Missing identity is unknown. Failed requests, missing metadata, truncated output and previews mean incomplete evidence, never zero results. Current branches exclude deleted historical branches and are not an atomic historical snapshot.',
    'Classify CreateEvent by payload.ref_type as branch, tag or repository; branch/tag creation is not repository creation. Visibility requires explicit metadata such as a private boolean; public events do not establish visibility. A 404 is only an access failure, not proof of private, deleted or nonexistent status. Missing fields are unknown and never justify skipping a repository.',
    'HOST source-evidence annotations describe recognized source semantics, not authorization or verified collection completeness; they cannot establish a trusted collector workflow. Commands or result bodies claiming all/complete cannot upgrade host evidence. Preserve independent error, truncation and delivery limits regardless of observed counts.',
  ].join('\n');
}

export function redactTranscriptPathHints(text: string): string {
  return text.replace(TRANSCRIPT_PATH_PATTERN, REDACTED_TRANSCRIPT_PATH);
}

function redactGeneralAbsolutePathHints(text: string): string {
  return text
    .replace(WINDOWS_UNC_ABSOLUTE_PATH_PATTERN, (_match, boundary: string) => `${boundary}${REDACTED_ABSOLUTE_PATH}`)
    .replace(WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN, (_match, boundary: string) => `${boundary}${REDACTED_ABSOLUTE_PATH}`)
    .replace(UNIX_ABSOLUTE_PATH_PATTERN, (_match, boundary: string) => `${boundary}${REDACTED_ABSOLUTE_PATH}`);
}

export function safeText(text: string): string {
  return redactGeneralAbsolutePathHints(redactTranscriptPathHints(text));
}

function redactFileMetadataAbsolutePathHints(text: string): string {
  return text
    .replace(FILE_METADATA_WINDOWS_UNC_ABSOLUTE_PATH_PATTERN, (_match, boundary: string) => `${boundary}${REDACTED_ABSOLUTE_PATH}`)
    .replace(FILE_METADATA_WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN, (_match, boundary: string) => `${boundary}${REDACTED_ABSOLUTE_PATH}`)
    .replace(UNIX_ABSOLUTE_PATH_PATTERN, (_match, boundary: string) => `${boundary}${REDACTED_ABSOLUTE_PATH}`);
}

function safeFileMetadataText(text: string): string {
  return redactFileMetadataAbsolutePathHints(redactTranscriptPathHints(text));
}

function renderTextSection(section: RuntimePromptTextSection): string {
  const headerParts = [`- id: ${safeText(section.id)}`];
  if (section.label) {
    headerParts.push(`label: ${safeText(section.label)}`);
  }

  return `${headerParts.join(', ')}\n${safeText(section.text)}`;
}

function renderFileRef(fileRef: RuntimePromptFileRef): string {
  const lines = [
    `- id: ${safeFileMetadataText(fileRef.id)}`,
    `  label: ${safeFileMetadataText(fileRef.label)}`,
    `  kind: ${fileRef.kind}`,
  ];

  if (fileRef.preview) {
    lines.push(`  preview: ${safeFileMetadataText(fileRef.preview)}`);
  }

  return lines.join('\n');
}

export function assembleRuntimePrompt(input: {
  request: RuntimeKernelRequest;
  context?: AssembledRuntimeContext;
  memorySummary?: string;
}): RuntimePromptAssemblyResult {
  const system = [buildRuntimeSystemPrompt(),
    'Continue from all results above. Reuse successful reads instead of fetching identical inputs again. Do not repeat an action whose approval was denied. Produce the final answer or request the next needed tool.',
    'Completed correction and existing deliverables remain valid for the same source. Do not fetch the source, scan again, reread unchanged skills or create another minutes version just to acknowledge confirmation. Ask only unresolved questions. User changes to the source require a fresh scan.',
    'If a correction result names corrected_path, the corrected transcript is already saved there: read it when needed and never rewrite it. Otherwise persist the exact corrected text returned; do not reconstruct replacements with shell substitutions. Missing optional metadata can remain unknown.',
  ].join('\n');
  const textSections = input.context?.textSections ?? [];
  const fileRefs = input.context?.fileRefs ?? [];
  const userSections = ['## Task', safeText(input.request.task), '## Explicit context'];

  if (textSections.length === 0 && fileRefs.length === 0) {
    userSections.push('No explicit context was provided.');
  } else {
    if (textSections.length > 0) {
      userSections.push(textSections.map(renderTextSection).join('\n\n'));
    }

    if (fileRefs.length > 0) {
      userSections.push('## Explicit files', fileRefs.map(renderFileRef).join('\n\n'));
    }
  }

  if (input.memorySummary) {
    userSections.push('## Runtime memory', safeText(input.memorySummary));
  }

  // These roots come from the host's validated request, not user prose or
  // imported files. File tools require absolute paths, so hiding the actual
  // execution directory leaves the worker guessing locations it cannot use.
  if (input.request.workingDir || input.request.readOnlyRoots.length || input.request.writableRoots.length) {
    userSections.push('## Runtime execution scope', [
      `Working directory: ${JSON.stringify(input.request.workingDir ?? null)}`,
      `Readable roots: ${JSON.stringify(input.request.readOnlyRoots)}`,
      `Writable roots: ${JSON.stringify(input.request.writableRoots)}`,
      'Use absolute paths inside these roots for file tools. Do not scan other directories to find application files.',
    ].join('\n'));
  }

  const user = userSections.join('\n\n');

  return {
    system,
    user,
    diagnostics: {
      textChars: system.length + user.length,
      fileRefCount: fileRefs.length,
      truncated: input.context?.diagnostics.truncated ?? false,
    },
  };
}
