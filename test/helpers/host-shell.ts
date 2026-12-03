/**
 * Pick a command that means the same thing on the host shell.
 *
 * The isolated Runtime shell runs commands through the **host** shell
 * (`spawn(command, { shell: true })`, i.e. `ComSpec` = `cmd.exe` on win32 —
 * see `runProcess` in shell-tools). So `pwd` / `$VAR` are not "cwd semantics",
 * they are a different shell language:
 *   - On a Windows CI runner Git Bash's `usr/bin` is on PATH, so `pwd` resolves
 *     to `pwd.exe` and prints an MSYS-shaped `/tmp/...` path (the `%TEMP%`
 *     mount point) instead of the `C:\...` path Node sees; `$COGSEED_WORKSPACE_DIR`
 *     is echoed verbatim by cmd without expanding.
 *   - On a Windows machine without Git Bash, `pwd` is not a command at all.
 *
 * Tests must assert "the shell's cwd / environment points at the workspace",
 * not one shell dialect, so call sites pass the host equivalent:
 * `hostShell('pwd', 'cd')` (cmd prints the current directory for a bare `cd`)
 * and `hostShell('echo "$VAR"', 'echo %VAR%')`.
 */
export function hostShell(posix: string, cmd: string): string {
  return process.platform === 'win32' ? cmd : posix;
}
