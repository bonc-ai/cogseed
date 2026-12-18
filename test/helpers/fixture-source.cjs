'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function fingerprint(root, file) {
  const real = fs.realpathSync(file);
  assert.ok(real.startsWith(fs.realpathSync(root) + path.sep), `fixture entry outside expected root: ${real}`);
  return { real, sha256: createHash('sha256').update(fs.readFileSync(real)).digest('hex') };
}

function source(root, fixture, entry, sourceRoot = root) {
  return { fixture: fingerprint(root, fixture), entry: fingerprint(sourceRoot, entry) };
}

function checkRoot(root) {
  const expected = fs.realpathSync(process.env.COGSEED_FIXTURE_ROOT || process.cwd());
  assert.equal(fs.realpathSync(root), expected, 'unexpected fixture root');
  assert.equal(fs.realpathSync(process.cwd()), expected, 'unexpected fixture cwd');
}

function recordHost(root, fixture, sourceRoot = root) {
  checkRoot(root);
  const target = process.env.COGSEED_FIXTURE_RECEIPT;
  if (!target) return;
  const entry = require.resolve(path.join(sourceRoot, 'src/main/features/users.ts'));
  assert.ok(require.cache[entry], 'expected the actual users module to be loaded');
  const receipt = source(root, fixture, entry, sourceRoot);
  fs.writeFileSync(target, JSON.stringify(receipt));
  // A host is normally stopped by the parent. Persist errors even if another
  // handler swallows them or exits successfully before the next command.
  for (const event of ['uncaughtExceptionMonitor', 'unhandledRejection']) {
    process.on(event, error => fs.appendFileSync(target + '.errors', event + ': ' + (error?.stack || error) + '\n'));
  }
}

function pageReport(root, fixture) {
  checkRoot(root);
  const report = {
    uncaughtErrors: [],
    capturePage(win) {
      const entry = require('node:url').fileURLToPath(win.webContents.getURL());
      this.source = source(root, fixture, entry);
    },
  };
  for (const event of ['uncaughtExceptionMonitor', 'unhandledRejection']) {
    process.on(event, error => report.uncaughtErrors.push({ event, error: error?.stack || String(error) }));
  }
  return report;
}

module.exports = { source, recordHost, pageReport };
