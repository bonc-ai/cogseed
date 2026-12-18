// W3a fake installed-process boundary, enabled only by the isolated driver.
if (process.env.SHIM_W3A_MODE) {
  const fs = require('node:fs');
  const mode = process.env.SHIM_W3A_MODE;
  const auth = 'Authentication required. Please use /login command to sign in to your account';
  fs.appendFileSync(process.env.SHIM_W3A_ATTEMPTS, JSON.stringify(process.argv.slice(2)) + '\n');
  const done = (code = 0) => { process.exitCode = code; };
  if (mode === 'split') {
    process.stderr.write(auth.slice(0, 23));
    // Delayed write forces a distinct stderr data delivery across the split.
    setTimeout(() => { process.stderr.write(auth.slice(23) + '\n'); done(); }, 30);
  } else if (mode === 'no-lf') { process.stderr.write(auth); done(); }
  else if (mode === 'noise') { process.stderr.write('x'.repeat(20000) + '\n' + auth + '\n'); done(); }
  else if (mode === 'noise-lines') { process.stderr.write(('debug noise\n').repeat(1000) + auth + '\n'); done(); }
  else if (mode === 'quoted') { process.stderr.write('"' + auth + '"\n> ' + auth + '\n'); done(); }
  else if (mode === 'progress') { process.stderr.write('[progress] ' + auth + '\nPrompt: ' + auth + '\n'); done(); }
  else if (mode === 'embedded') { process.stderr.write('x'.repeat(20000) + auth + '\n'); done(); }
  else if (mode === 'stdout') { process.stdout.write(auth + '\n'); done(); }
  else if (mode === 'prompt' || mode === 'empty') { done(); }
  else if (mode === 'nonzero') { process.stderr.write('ordinary failure\n'); done(7); }
  else if (mode === 'cancel-exit0' || mode === 'unmatched') {
    const attempts = fs.readFileSync(process.env.SHIM_W3A_ATTEMPTS, 'utf8').trim().split('\n');
    if (attempts.length > 1) { done(); } // the driver's next turn is a silent success
    else {
      if (mode === 'cancel-exit0') process.on('SIGTERM', () => process.exit(0));
      process.stderr.write(auth + '\nw3a-ready\n');
      if (mode === 'unmatched') {
        const release = setInterval(() => {
          if (!fs.existsSync(process.env.SHIM_W3A_ATTEMPTS + '.release')) return;
          clearInterval(release);
          done();
        }, 10);
      } else setTimeout(() => {}, 30000);
    }
  }
  else if (mode === 'cancel' || mode === 'timeout') {
    process.stderr.write(auth + '\nw3a-ready\n');
    setTimeout(() => {}, 30000);
  } else if (mode.startsWith('resume')) {
    process.stdout.write('SESSION:new-session\n');
    process.stderr.write('cannot resume: session invalid\n' + auth + '\n');
    done(mode === 'resume-nonzero' ? 2 : 0);
  } else { process.stderr.write(auth + '\n'); done(); }
} else {
// PR209 M6 回归测试的假 CLI：挂起 30s 等待被 SIGTERM 终结（跨平台，
// 不依赖 sleep 命令——Windows 无 sleep）。树杀场景额外启动一个脱离
// stdio 的后代并落盘两级 PID，让测试验证的不只是直接 CLI。
if (process.env.SHIM_TREE_PID_FILE) {
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  descendant.unref();
  fs.writeFileSync(process.env.SHIM_TREE_PID_FILE, `${process.pid}\n${descendant.pid}\n`);
}
setTimeout(() => {}, 30000);

}
