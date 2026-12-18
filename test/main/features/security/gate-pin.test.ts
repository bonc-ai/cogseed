/**
 * The gate file must ship with a pin that describes its own bytes.
 *
 * `scan_gate.py` is the decision layer: it owns the blocking categories and the
 * recommendation threshold. The engine tree has a pin, but the gate lives one
 * level above it, so this test is the packaging half of the trust boundary. The
 * behavioural half lives in `gate-integrity.test.ts`.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../../../resources/guardrail');
const GATE = path.join(ROOT, 'scan_gate.py');
const PIN = path.join(ROOT, 'scan_gate.INTEGRITY');
const HAS_GATE = fs.existsSync(GATE);

describe.skipIf(!HAS_GATE)('security › gate pin', () => {
  it('ships a pin that matches the gate bytes', () => {
    expect(fs.existsSync(PIN)).toBe(true);
    const expected = fs.readFileSync(PIN, 'utf8').trim();
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(GATE)).digest('hex');
    expect(actual).toBe(expected);
  });
});
