import * as path from 'node:path';

/** Guidance only, never shell admission. Recognise exactly the reported loop,
 * optionally preceded by one literal cd. This is deliberately not a shell
 * parser: assignments, substitutions, extra commands and other loops decline.
 * The caller must check the base and matching files against the read scope. */
export function literalMarkdownLoopBase(command: string, workingDir: string): string | null {
  const loop = 'for f in *.md; do echo "== $f =="; cat "$f"; done';
  const text = command.trim();
  if (!text.endsWith(loop) || !path.isAbsolute(workingDir)) return null;
  const prefix = text.slice(0, -loop.length);
  let dir = workingDir;
  if (prefix) {
    // Bare path, double-quoted literal, or single-quoted literal with the
    // standard '\'' apostrophe escape. No general shell-word decoding.
    const cd = /^cd[ \t]+('[^'\r\n]*(?:'\\''[^'\r\n]*)*'|"[^"$`\\\r\n]*"|[A-Za-z0-9_./:-]+)[ \t]+&&[ \t]+$/.exec(prefix);
    if (!cd) return null;
    const word = cd[1];
    dir = word.startsWith("'") ? word.slice(1, -1).replace(/'\\''/g, "'")
      : word.startsWith('"') ? word.slice(1, -1) : word;
    // cd's CDPATH/option semantics and symlink/.. resolution are outside this
    // narrow shape. Relative names are accepted only with an explicit ./.
    if (!dir || dir.startsWith('-') || dir.split('/').includes('..')) return null;
    if (!path.isAbsolute(dir) && !dir.startsWith('./') && dir !== '.') return null;
    dir = path.resolve(workingDir, dir);
  }
  // The existing shell path guard treats these as expansion syntax even in
  // quotes; do not suggest a command that it cannot verify on the next call.
  if (dir.trim() !== dir || /[$`*?\[\]{}\\%\r\n]/.test(dir)) return null;
  return dir;
}

export function markdownCatCommand(dir: string): string {
  return `cat -- '${dir.replace(/'/g, "'\\''")}'/*.md`;
}
