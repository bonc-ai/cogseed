/**
 * Where the guardrail bundle lives.
 *
 * Extracted so the adapter that runs the scan and the verifier that decides
 * whether it may run resolve the same paths from the same place. A second copy
 * of the `COGSEED_GUARDRAIL_DIR` rule is how the two would drift: the scan would
 * use one tree and the integrity check another, and both would look correct in
 * isolation.
 */
import * as path from 'node:path';

import { packagedGuardrailDir } from '../../paths';

/**
 * Root of the guardrail bundle.
 *
 * `COGSEED_GUARDRAIL_DIR` lets a deployment keep the scanner engine outside the
 * repository tree — a slim build can omit the component while a deployment that
 * wants it points at its own copy. Falls back to the packaged location, which is
 * what every current build uses.
 */
export function guardrailRoot(): string {
  const override = (process.env.COGSEED_GUARDRAIL_DIR || '').trim();
  return override || packagedGuardrailDir();
}

/** The scanner engine tree, whose whole-tree hash is `skill-sentry.INTEGRITY`. */
export function enginePath(): string {
  return path.join(guardrailRoot(), 'skill-sentry');
}

/**
 * The shared decision script, run by the adapter and by `bin/cogseed-pkg.cjs`.
 *
 * One script rather than one threshold per caller. The package CLI is a separate
 * Node process that cannot import this module, so the alternative was a second
 * copy of the blocking rules in CJS — and a duplicated *security* threshold
 * drifts silently: the weaker copy keeps installing things and nothing looks
 * broken.
 */
export function gateScript(): string {
  return path.join(guardrailRoot(), 'scan_gate.py');
}
