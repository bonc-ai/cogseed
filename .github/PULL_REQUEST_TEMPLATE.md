## What does this PR do?

Describe the change and why it is needed.

## Related issue

Fixes #(issue)

## Renderer structural policy (when applicable)

- Shared API(s) reused:
- Public engineering rules followed: `docs/DEVELOPMENT.md` (Development Rules)
- New page-local structural composition: none / describe the proposed boundary

## Checklist

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes
- [ ] Tests added/updated for the change
- [ ] Signed off with `git commit -s` (DCO)

## Local changed gate

- Command `npm run gate:fast` (change-scoped; note if `npm run gate:full` was required / used)
- HEAD / develop merge-base
- Receipt status, passed / failed / skipped counts, local log reference
- Exceptions and expiry, if any, from `docs/local-gate-baseline.json`
- Separate desktop results and outstanding CI checks
