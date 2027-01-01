import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Copy the entry points, so resolving through an old checkout is observable
// even when the content is identical. Only dependencies are shared.
export function isolatedFixture(repo: string, files: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture checkout '));
  const linkedDirs = ['node_modules', 'resources', 'bin', 'src/core-agent', 'src/resources', 'src/shared'];
  const cleanup = () => {
    // On Windows, recursively removing a directory that still contains an
    // open junction can follow the junction and remove its target contents.
    // Unlink the fixture junctions first so cleanup can never touch the repo.
    for (const dir of linkedDirs) {
      const link = path.join(root, dir);
      try {
        if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    for (const file of ['test/helpers/fixture-source.cjs', 'package.json', 'tsconfig.json', ...files]) {
      fs.cpSync(path.join(repo, file), path.join(root, file), { recursive: true });
    }
    for (const dir of linkedDirs) {
      fs.symlinkSync(path.join(repo, dir), path.join(root, dir), 'junction');
    }
    return { root, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
