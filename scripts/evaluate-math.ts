import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { evaluateAndGateMathFixtures } from '../src/main/features/kb_agent/math/math-evaluation';

async function main(): Promise<void> {
  const [outputArg] = process.argv.slice(2);
  const outputPath = outputArg ? path.resolve(outputArg) : undefined;
  const { report, gate } = await evaluateAndGateMathFixtures();
  const payload = `${JSON.stringify({ report, gate }, null, 2)}\n`;
  if (!outputPath) {
    process.stdout.write(payload);
  } else {
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, payload, 'utf8');
    await fs.writeFile(outputPath.replace(/\.json$/i, '.md'), [
      '# High-math evaluation report', '',
      `- Gate: ${gate.status}`, '',
      'See the JSON artifact for metrics and oracle provenance.', '',
    ].join('\n'), 'utf8');
    process.stdout.write(`high-math evaluation report written to ${outputPath}\n`);
  }
  if (gate.status !== 'pass') {
    process.stderr.write(`high-math evaluation gate failed: ${gate.failures.join(', ')}\n`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
