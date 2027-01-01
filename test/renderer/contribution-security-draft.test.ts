import { describe, expect, it } from 'vitest';
import {
  EMPTY_SECURITY_DECLARATION,
  isDeclarationFixableReason,
  securityDeclarationPayload,
  securityDeclarationProblem,
} from '../../src/renderer-next/src/contributionSecurity';

describe('structured security declaration draft', () => {
  it('rejects an unanswered questionnaire instead of treating missing facts as "none"', () => {
    expect(securityDeclarationProblem(EMPTY_SECURITY_DECLARATION)).toBe('required');
    expect(securityDeclarationProblem({
      ...EMPTY_SECURITY_DECLARATION,
      network_access: 'none', file_access: 'none', command_access: 'none',
    })).toBe('required');
  });

  it('requires a domain for restricted network access and a tool for declared commands', () => {
    const base = {
      ...EMPTY_SECURITY_DECLARATION,
      network_access: 'restricted' as const, file_access: 'none' as const,
      command_access: 'none' as const, sensitive_data: 'none' as const,
    };
    expect(securityDeclarationProblem(base)).toBe('network_allowlist_required');
    expect(securityDeclarationProblem({ ...base, network_allowlist: 'api.example.com' })).toBeNull();

    const tools = { ...base, network_access: 'none' as const, command_access: 'declared_tools' as const };
    expect(securityDeclarationProblem(tools)).toBe('external_tools_required');
    expect(securityDeclarationProblem({ ...tools, external_tools: 'git' })).toBeNull();
  });

  it('sends exactly the six structured facts the main process accepts', () => {
    expect(securityDeclarationPayload({
      network_access: 'restricted',
      network_allowlist: 'api.example.com',
      file_access: 'read_selected',
      command_access: 'declared_tools',
      external_tools: 'git',
      sensitive_data: 'none',
    })).toEqual({
      network_access: 'restricted',
      network_allowlist: 'api.example.com',
      file_access: 'read_selected',
      command_access: 'declared_tools',
      external_tools: 'git',
      sensitive_data: 'none',
    });
  });

  it('treats the three declaration block reasons as fillable, and other blocks as not', () => {
    expect(isDeclarationFixableReason('declaration_absent')).toBe(true);
    expect(isDeclarationFixableReason('declaration_needs_input')).toBe(true);
    expect(isDeclarationFixableReason('declaration_mismatch')).toBe(true);
    expect(isDeclarationFixableReason('local_red_lines')).toBe(false);
    expect(isDeclarationFixableReason('declaration_unavailable')).toBe(false);
    expect(isDeclarationFixableReason(undefined)).toBe(false);
  });
});
