/**
 * One classification of `templates.refs.resolve` rows for every template surface
 * (workspace setup + Hub task templates).
 *
 * `needs_fetch` is only produced for Hub Agent / Skill rows. Packaged builtins
 * come back as `state: 'missing'` with `packaged_install: true`, so a predicate
 * keyed on the state string alone would silently drop them. Everything else
 * (disabled, incompatible, user-disabled, unknown, role templates, builtin
 * capabilities) is not installable from the client and must stay blocked.
 */
export type TemplateDependencyLike = {
  ref: { source: string; kind: string; id: string };
  state: string;
  packaged_install?: boolean;
};

export type TemplateDependencyInstallKind = 'packaged' | 'hub' | null;

export function templateDependencyInstallKind(item: TemplateDependencyLike): TemplateDependencyInstallKind {
  if (item.packaged_install === true) return 'packaged';
  if (item.state === 'needs_fetch' && item.ref.source === 'hub'
    && (item.ref.kind === 'agent' || item.ref.kind === 'skill')) return 'hub';
  return null;
}

export function isTemplateDependencyInstallable(item: TemplateDependencyLike): boolean {
  return templateDependencyInstallKind(item) !== null;
}
