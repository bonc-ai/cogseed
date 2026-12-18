import { z } from 'zod';
import { invokeContract } from './bridge';

const identitySchema = z.object({
  identity_id: z.string(),
  login_id: z.string(),
  role: z.string(),
  person_id: z.string(),
  name: z.string(),
  org_id: z.string().nullable().optional(),
  status: z.string().optional(),
}).passthrough();

const capabilitySchema = z.object({
  capability_id: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  type: z.string().optional(),
  risk: z.string().optional(),
  requires_approval: z.boolean().optional(),
  identity_id: z.string().optional(),
  identity_role: z.string().optional(),
  identity_name: z.string().optional(),
  org_id: z.string().nullable().optional(),
  mcp_tool: z.string().nullable().optional(),
  skill: z.string().nullable().optional(),
  available: z.boolean().optional(),
}).passthrough();

const localGrantSchema = z.object({
  plugin: z.object({
    method: z.string(),
    authorized: z.boolean(),
    needs_reauth: z.boolean(),
    expires_in_seconds: z.number().optional(),
    person_id: z.string().optional(),
    role: z.string().optional(),
    last_error_code: z.string().optional(),
  }).passthrough(),
  mcp: z.object({ connected: z.boolean(), status: z.string().optional() }).passthrough().optional(),
  legacy_present: z.boolean().optional(),
  effective: z.boolean().optional(),
}).passthrough();

/** Raw envelope returned by the `edu.capabilities` IPC. Kept lenient so a platform field
 *  addition never blanks the plugin page; callers branch on `ok`. */
export const eduCapabilitiesSchema = z.object({
  ok: z.boolean(),
  connected: z.boolean().optional(),
  account: z.object({
    account_id: z.string(),
    display_name: z.string().optional(),
    status: z.string().optional(),
    roles: z.array(z.string()).optional(),
  }).passthrough().nullable().optional(),
  identities: z.array(identitySchema).optional(),
  capabilities: z.array(capabilitySchema).optional(),
  connections: z.array(z.object({
    binding_id: z.string().optional(),
    role: z.string().optional(),
    person_id: z.string().optional(),
    status: z.string().optional(),
    bound_at: z.string().optional(),
  }).passthrough()).optional(),
  next_action: z.string().optional(),
  local: localGrantSchema.optional(),
  code: z.string().optional(),
  error: z.string().optional(),
}).passthrough();

export type EduCapabilitiesResult = z.output<typeof eduCapabilitiesSchema>;
export type EduCapabilityView = z.output<typeof capabilitySchema>;
export type EduIdentityView = z.output<typeof identitySchema>;

export async function loadEduCapabilities(): Promise<EduCapabilitiesResult> {
  return invokeContract({ channel: 'edu.capabilities', result: eduCapabilitiesSchema, acceptFailure: true }, {});
}
