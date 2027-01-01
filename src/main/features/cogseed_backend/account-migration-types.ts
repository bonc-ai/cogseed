/** Account-level file migration scope. Deliberately independent from the
 * session journal's source/target session identity: no synthetic session is
 * ever minted to make a whole-account import fit that schema. */
export interface AccountMigrationScope {
  userId: string;
  migrationId: string;
  sourceGeneration: string;
  targetSchemaVersion: number;
  sourceRoot: string;
  targetRoot: string;
}

export type AccountMigrationPhase = 'preview' | 'validate' | 'transform' | 'write' | 'verify';

export type AccountMigrationSupplement = 'library_metadata' | 'marketplace_installs' | 'marketplace_seed_marker'
  | 'account_permissions' | 'legacy_recall_record' | 'kstar_requirement_history' | 'kstar_extraction_history'
  | 'legacy_conversation_session' | 'default_agent_meta' | 'legacy_recall_ledger' | 'legacy_review_decisions'
  | 'runtime_task_projection' | 'runtime_agent_session_mapping';

export interface AccountMigrationEntry {
  sourceRelPath: string;
  targetRelPath: string;
  objectKind: 'conversation_file' | 'account_config' | 'agent' | 'space_meta' | 'space_marker' | 'space_conversation_file' | 'project_meta' | 'project_conversation_file' | 'personal_bot_shelf' | 'personal_bot_shelf_visibility' | 'personal_bot_rules' | 'runtime_task' | 'runtime_session' | 'runtime_task_events' | 'runtime_request_claim' | 'pending_result_delivery' | 'kstar_episode' | 'kstar_review' | 'kstar_envelope' | 'kstar_observation_log' | 'routine_config' | 'routine_ledger' | 'cognition_store' | 'cognition_version_stream' | 'personal_ontology' | 'routing_rules' | 'legacy_ability_asset' | 'legacy_ability_version' | 'library_file' | 'space_library_file' | 'library_reference' | 'attachment' | AccountMigrationSupplement;
  sourceIdHint: string;
  scopeKey: string;
  /** Attachment target owner. Undefined is the legacy global owner. */
  attachmentOwner?: 'global' | 'space' | 'project';
  attachmentOwnerId?: string;
  sourceSha256: string;
  targetSha256?: string;
  /** `pending` without `reason` is actionable. `pending` with `reason` is a
   * deferred preview record whose ownership/layout was not confirmed; import
   * must leave it untouched and a fresh preview is required after a fix. */
  status: 'pending' | 'written' | 'skipped' | 'conflict' | 'failed';
  reason?: string;
  retryable?: boolean;
}

export interface AccountMigrationWarning {
  code: 'incomplete-inventory' | 'hash-skipped' | 'unconfirmed-conversation' | 'same-id-across-spaces'
    | 'damaged-jsonl' | 'target-conflict' | 'unsupported-domain' | 'identity-mismatch' | 'space-marker-conflict'
    | 'unverified-shelf-reference' | 'unconfirmed-attachment' | 'unsupported-attachment'
    | 'unverified-library-reference';
  sourceRelPath?: string;
  detail: string;
}

export interface AccountMigrationJournal {
  schemaVersion: 1;
  scope: AccountMigrationScope;
  phase: AccountMigrationPhase;
  entries: AccountMigrationEntry[];
  warnings: AccountMigrationWarning[];
  pendingDomains: string[];
  /** Target conversation index managed by the original chats owner. */
  index: {
    relPath: 'cloud/chats/_index.json';
    rows: Array<Record<string, unknown>>;
    sourceSha256: string;
    targetSha256?: string;
    status: 'pending' | 'written' | 'failed';
    reason?: string;
  } | null;
  /** Per-space chat indexes. They only publish rows whose JSONL verified. */
  spaceIndexes?: Array<{
    relPath: string;
    spaceId: string;
    shape: 'array' | 'items';
    rows: Array<Record<string, unknown>>;
    sourceSha256: string;
    targetSha256?: string;
    status: 'pending' | 'written' | 'failed';
    reason?: string;
  }>;
  /** Per-project chat indexes, published only from verified project JSONL. */
  projectIndexes?: Array<{
    relPath: string;
    projectId: string;
    shape: 'array' | 'items';
    rows: Array<Record<string, unknown>>;
    sourceSha256: string;
    targetSha256?: string;
    status: 'pending' | 'written' | 'failed';
    reason?: string;
  }>;
  /** Cross-domain report for shelf ids. An unverified id is preserved in the
   * source files but is not treated as an identity or an Agent definition. */
  shelfReferences?: Array<{
    agentId: string;
    status: 'verified-user' | 'unverified-missing' | 'unverified-failed';
    hidden: boolean;
    sourceRelPath: string;
  }>;
  /** True only after every entry and the index verify against source bytes. */
  complete: boolean;
  createdAt: string;
  updatedAt: string;
}
