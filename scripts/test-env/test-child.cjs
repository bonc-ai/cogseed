'use strict';

const { statSync } = require('node:fs');

function checkLaunch(cwd, entry) {
  for (const [stage, file, type] of [['cwd', cwd, 'isDirectory'], ['entry', entry, 'isFile']]) {
    try {
      if (!statSync(file)[type]()) throw new Error('wrong file type');
    } catch (cause) {
      throw new Error(`[test child] ${stage} ${file}: ${cause.message}`, { cause });
    }
  }
}

// Spawn errors are followed by close, often with a synthetic status. Keep the
// original error and settle only once, after stdout/stderr have drained.
function completion(child) {
  return new Promise(resolve => {
    let error;
    child.once('error', cause => { error = cause; });
    child.once('close', (code, signal) => resolve({ code, signal, error }));
  });
}

function checkExit({ code, signal, error }, detail = '') {
  if (error) throw new Error(`[test child] ${error.syscall || 'spawn'}: ${error.message}`, { cause: error });
  if (signal || code !== 0) throw new Error(`[test child] code=${code} signal=${signal}\n${detail}`);
}

module.exports = { checkLaunch, completion, checkExit };
