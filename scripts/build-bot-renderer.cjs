#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const renderer = path.join(__dirname, '..', 'src', 'renderer-next');

function npm(args) {
  const npmCli = process.env.npm_execpath;
  const command = npmCli ? process.execPath : process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const argv = npmCli ? [npmCli, ...args] : process.platform === 'win32' ? ['/d', '/c', 'npm', ...args] : args;
  const result = spawnSync(command, argv, { cwd: renderer, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`BOT renderer npm ${args.join(' ')} failed (${result.status ?? result.signal})`);
}

const dependencies = path.join(renderer, 'node_modules');
const stamp = path.join(dependencies, '.cogseed-lock-sha256');
const hash = createHash('sha256').update(fs.readFileSync(path.join(renderer, 'package-lock.json'))).digest('hex');
if (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== hash || !fs.existsSync(path.join(dependencies, 'vite', 'package.json'))) {
  npm(['ci', '--include=dev']);
  fs.writeFileSync(stamp, hash);
}
npm(['run', 'build']);
