import type { EduCapabilitiesResult, EduCapabilityView, EduIdentityView } from './api/eduAccount';
import type { PluginInfo } from './api/pluginUi';
import type { EduSeedStatus } from '../../shared/eduseed-bot-contract';

export type EduConnectionStatus =
  | 'connected'
  | 'needs_reauth'
  | 'pending'
  | 'ineligible'
  | 'conflict'
  | 'disabled'
  | 'legacy'
  | 'disconnected';

export interface EduConnectionIdentity {
  name: string;
  role: string;
  org: string;
  person: string;
}

export interface EduConnectionModel {
  status: EduConnectionStatus;
  linked: boolean;
  grantAuthorized: boolean;
  legacy: boolean;
  pending: boolean;
  identityConflict: boolean;
  accountDisabled: boolean;
  ineligible: boolean;
  effective: boolean;
  capabilities: EduCapabilityView[];
  identities: EduIdentityView[];
  account: EduCapabilitiesResult['account'];
  local: EduCapabilitiesResult['local'];
  identity: EduConnectionIdentity;
  courseCount: number;
  toolCount: number;
  writeCount: number;
  capabilitiesAvailable: boolean;
  capabilitiesCode: string;
  capabilitiesError: string;
  authState: string;
  authMethod: string;
  hubSignedIn: boolean | undefined;
}

const EMPTY_IDENTITY: EduConnectionIdentity = { name: '', role: '', org: '', person: '' };

/**
 * Mirrors the desktop plugin page's EduSeed status model, with one BOT-specific
 * fallback: when the account capability catalog cannot be read, the local
 * plugin grant still decides whether this machine can use the plugin. The live
 * UI gets the exact desktop status whenever `edu.capabilities` succeeds.
 */
export function buildEduConnectionModel(
  info: PluginInfo | null,
  data: EduCapabilitiesResult | null,
  fallback: EduSeedStatus | null = null,
): EduConnectionModel {
  const auth = info?.auth;
  const dataOk = Boolean(data?.ok);
  const local = dataOk ? data?.local : undefined;
  const linked = dataOk ? Boolean(data?.connected) : false;
  const grant = local?.plugin;
  const grantAuthorized = Boolean(grant && grant.method === 'oauth' && grant.authorized);
  const legacyPresent = Boolean(local?.legacy_present) || auth?.method === 'legacy';
  const pending = auth?.state === 'B' || fallback?.state === 'B';
  const notConnected = !(linked && grantAuthorized);

  const identities = dataOk ? (data?.identities ?? []) : [];
  const account = dataOk ? (data?.account ?? null) : null;
  const first = identities[0];
  let identity: EduConnectionIdentity = { ...EMPTY_IDENTITY };
  if (first) {
    identity = {
      name: first.name || '',
      role: first.role || '',
      org: first.org_id || '',
      person: first.person_id || '',
    };
  } else if (account) {
    identity = { ...identity, name: account.display_name || '' };
  } else if (auth?.person_id || auth?.role) {
    identity = { ...identity, role: auth.role || '', person: auth.person_id || '' };
  } else if (fallback?.role || fallback?.identity) {
    identity = { ...identity, role: fallback.role || '', person: fallback.identity || '' };
  }

  const identityConflict = notConnected && auth?.last_error_code === 'identity_conflict';
  const accountDisabled = notConnected && auth?.last_error_code === 'account_disabled';
  const ineligible = notConnected && (auth?.state === 'D' || auth?.last_error_code === 'no_eligibility');
  const legacy = !linked && !grantAuthorized && legacyPresent;

  let status: EduConnectionStatus = 'disconnected';
  if (dataOk) {
    if (pending) status = 'pending';
    else if (linked && grantAuthorized) status = 'connected';
    else if (linked) status = 'needs_reauth';
    else if (identityConflict) status = 'conflict';
    else if (accountDisabled) status = 'disabled';
    else if (ineligible) status = 'ineligible';
    else if (legacy) status = 'legacy';
  } else {
    // Capability catalog unavailable: speak about the local grant we can trust.
    const authOauth = auth?.method === 'oauth';
    if (pending) status = 'pending';
    else if (identityConflict) status = 'conflict';
    else if (accountDisabled) status = 'disabled';
    else if (ineligible) status = 'ineligible';
    else if (auth?.method === 'legacy') status = 'legacy';
    else if (authOauth && auth?.authorized) status = 'connected';
    else if (authOauth && (auth?.needs_reauth || auth?.state === 'F')) status = 'needs_reauth';
    else if (fallback?.state === 'C') status = 'connected';
    else if (fallback?.state === 'F') status = 'needs_reauth';
    else if (fallback?.state === 'D') status = 'ineligible';
    else if (fallback?.state === 'A' || fallback?.state === 'B' || fallback?.state === 'C') status = 'disconnected';
  }

  const capabilities = dataOk ? (data?.capabilities ?? []) : [];
  const courseCount = capabilities.filter((entry) => String(entry.capability_id || '').startsWith('course.')).length;
  const toolCount = capabilities.length - courseCount;
  const writeCount = capabilities.filter((entry) => entry.risk === 'write').length;

  return {
    status,
    linked: dataOk ? linked : status === 'connected',
    grantAuthorized: dataOk ? grantAuthorized : status === 'connected',
    legacy,
    pending,
    identityConflict,
    accountDisabled,
    ineligible,
    effective: dataOk ? Boolean(local?.effective) : status === 'connected',
    capabilities,
    identities,
    account,
    local,
    identity,
    courseCount,
    toolCount,
    writeCount,
    capabilitiesAvailable: dataOk,
    capabilitiesCode: dataOk ? '' : String((data as { code?: string } | null)?.code || ''),
    capabilitiesError: dataOk ? '' : String((data as { error?: string } | null)?.error || ''),
    authState: auth?.state || fallback?.state || '',
    authMethod: auth?.method || '',
    hubSignedIn: auth ? auth.hub_signed_in : fallback?.hubSignedIn,
  };
}


const EDU_STATUS_LABEL_KEYS: Record<EduConnectionStatus, string> = {
  connected: 'plugins.edu_status_connected',
  needs_reauth: 'plugins.edu_status_reauth',
  pending: 'plugins.edu_status_pending',
  ineligible: 'plugins.edu_status_ineligible',
  conflict: 'plugins.edu_status_conflict',
  disabled: 'plugins.edu_status_disabled',
  legacy: 'plugins.edu_status_legacy',
  disconnected: 'plugins.edu_status_disconnected',
};

export function eduStatusLabelKey(status: EduConnectionStatus): string {
  return EDU_STATUS_LABEL_KEYS[status];
}

export type EduStatusTone = 'success' | 'attention' | 'critical' | null;

export function eduStatusTone(status: EduConnectionStatus): EduStatusTone {
  switch (status) {
    case 'connected': return 'success';
    case 'needs_reauth':
    case 'pending': return 'attention';
    case 'conflict':
    case 'disabled': return 'critical';
    default: return null;
  }
}

export function eduStatusNoteKey(status: EduConnectionStatus, hubSignedIn?: boolean): string {
  switch (status) {
    case 'connected': return 'plugins.edu_note_connected';
    case 'needs_reauth': return 'plugins.edu_note_reauth';
    case 'pending': return 'plugins.edu_note_pending';
    case 'ineligible': return 'plugins.edu_note_ineligible';
    case 'conflict': return 'plugins.edu_note_conflict';
    case 'disabled': return 'plugins.edu_note_disabled';
    case 'legacy': return 'plugins.edu_note_legacy';
    default: return hubSignedIn === false ? 'plugins.edu_note_hub_missing' : 'plugins.edu_note_disconnected';
  }
}

const EDU_CAPABILITY_ICONS: Record<string, string> = {
  'course.teaching': 'book-open',
  'course.publish': 'send',
  'course.review': 'check-circle',
  'course.learning': 'book-open',
  'course.submit': 'upload',
  'course.feedback': 'message-square',
  'course.aar': 'history',
  'course.challenge_read': 'list',
  'class.list': 'eye',
  'class.roster': 'users',
  'student.search': 'search',
  'seat.summary': 'credit-card',
  'class.add_members': 'users',
  'seat.grant': 'credit-card',
  'admin.overview': 'layout-grid',
  'org.list': 'globe',
  'platform.stats': 'activity',
  'audit.search': 'clipboard-list',
};

export function eduCapabilityIcon(capabilityId: string): string {
  const key = String(capabilityId || '');
  if (EDU_CAPABILITY_ICONS[key]) return EDU_CAPABILITY_ICONS[key];
  if (key.startsWith('course.')) return 'book-open';
  if (key.startsWith('class.')) return 'users';
  if (key.startsWith('seat.')) return 'credit-card';
  if (key.startsWith('student.')) return 'search';
  return 'puzzle';
}
