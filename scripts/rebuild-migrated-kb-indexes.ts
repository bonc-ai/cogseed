import { parseArgs } from 'node:util';
import path from 'node:path';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      uid: { type: 'string' },
    },
  });
  if (!values.root || !values.uid) throw new Error('Usage: rebuild-migrated-kb-indexes --root <isolated-workspace-root> --uid <account-id>');
  const root = path.resolve(values.root);
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const { default: log } = await import('electron-log/main');
  log.transports.console.level = false;
  log.transports.file.level = false;
  const { rebuildMigratedKbIndexes } = await import('../src/main/features/cogseed_backend/account-migration-kb-rebuild');
  const { closeEmbedder } = await import('../src/main/features/kb_embed');
  try {
    const result = await rebuildMigratedKbIndexes(values.uid);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally { closeEmbedder(); }
}

main().catch((error: Error & { code?: string }) => {
  process.stderr.write(`${error.code ? `${error.code}: ` : ''}${error.message}\n`);
  process.exitCode = 1;
});
