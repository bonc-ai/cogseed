import { describe, expect, it } from 'vitest';

import { isTemplateDependencyInstallable, templateDependencyInstallKind } from '../../src/renderer-next/src/api/templateDependencies';

const ref = (source: 'hub' | 'builtin', kind: string, id: string) => ({ source, kind, id });

describe('template dependency install classification', () => {
  it('treats packaged builtin missing rows as installable even though their state is missing', () => {
    const item = { ref: ref('builtin', 'skill', 'builtin:packaged-skill'), state: 'missing', packaged_install: true };
    expect(templateDependencyInstallKind(item)).toBe('packaged');
    expect(isTemplateDependencyInstallable(item)).toBe(true);
  });

  it('treats both Hub Agent and Hub Skill needs_fetch rows as installable', () => {
    expect(templateDependencyInstallKind({ ref: ref('hub', 'skill', 'abc123456789'), state: 'needs_fetch' })).toBe('hub');
    expect(templateDependencyInstallKind({ ref: ref('hub', 'agent', 'abc123456789'), state: 'needs_fetch' })).toBe('hub');
  });

  it('keeps every other state and kind blocked, including role templates and builtin capabilities', () => {
    for (const state of ['ready', 'disabled', 'incompatible', 'user_disabled', 'unknown', 'missing']) {
      expect(templateDependencyInstallKind({ ref: ref('hub', 'skill', 'abc123456789'), state })).toBeNull();
    }
    expect(templateDependencyInstallKind({ ref: ref('builtin', 'role_template', 'student'), state: 'missing' })).toBeNull();
    expect(templateDependencyInstallKind({ ref: ref('builtin', 'builtin_capability', 'builtin:coding'), state: 'missing' })).toBeNull();
    expect(templateDependencyInstallKind({ ref: ref('builtin', 'skill', 'builtin:x'), state: 'needs_fetch' })).toBeNull();
  });
});
