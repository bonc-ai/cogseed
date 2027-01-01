/**
 * Structured security-declaration draft for the React contribution flow.
 *
 * The main process turns these six plain-language facts into the declaration
 * YAML + technical reference files (see `features/contribution/completion.ts`
 * `applySecurityQuestionnaire`). The Renderer never builds YAML.
 *
 * C-FR-004b: all four permissions facts must be explicitly chosen. An
 * unanswered fact is never read as "none", so the draft starts empty and the
 * validator refuses to continue until every item has an answer (plus the
 * details required by restricted network access / declared tools).
 */

export type SecurityNetworkAccess = 'none' | 'restricted';
export type SecurityFileAccess = 'none' | 'read_selected' | 'read_write_selected';
export type SecurityCommandAccess = 'none' | 'declared_tools';
export type SecuritySensitiveData = 'none' | 'personal' | 'credentials';

export interface SecurityDeclarationDraft {
  network_access: SecurityNetworkAccess | '';
  network_allowlist: string;
  file_access: SecurityFileAccess | '';
  command_access: SecurityCommandAccess | '';
  external_tools: string;
  sensitive_data: SecuritySensitiveData | '';
}

export interface SecurityDeclaration {
  network_access: SecurityNetworkAccess;
  network_allowlist: string;
  file_access: SecurityFileAccess;
  command_access: SecurityCommandAccess;
  external_tools: string;
  sensitive_data: SecuritySensitiveData;
}

export const EMPTY_SECURITY_DECLARATION: SecurityDeclarationDraft = {
  network_access: '',
  network_allowlist: '',
  file_access: '',
  command_access: '',
  external_tools: '',
  sensitive_data: '',
};

export type SecurityDeclarationProblem =
  | 'required'
  | 'network_allowlist_required'
  | 'external_tools_required';

/** First missing answer in form order, or null when the draft is sendable. */
export function securityDeclarationProblem(draft: SecurityDeclarationDraft): SecurityDeclarationProblem | null {
  if (!draft.network_access || !draft.file_access || !draft.command_access || !draft.sensitive_data) {
    return 'required';
  }
  if (draft.network_access === 'restricted' && !draft.network_allowlist.trim()) return 'network_allowlist_required';
  if (draft.command_access === 'declared_tools' && !draft.external_tools.trim()) return 'external_tools_required';
  return null;
}

/** Narrow an answered draft into the exact six fields `contribution.complete` accepts. */
export function securityDeclarationPayload(draft: SecurityDeclaration): SecurityDeclaration {
  return {
    network_access: draft.network_access,
    network_allowlist: draft.network_allowlist,
    file_access: draft.file_access,
    command_access: draft.command_access,
    external_tools: draft.external_tools,
    sensitive_data: draft.sensitive_data,
  };
}

/** Admission reasons whose fix is "answer the structured questionnaire and recheck". */
export function isDeclarationFixableReason(reason: string | undefined): boolean {
  return reason === 'declaration_absent'
    || reason === 'declaration_needs_input'
    || reason === 'declaration_mismatch';
}
