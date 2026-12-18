import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = path.resolve(__dirname, '../../..');
function repoPath(file: string): string {
  return path.relative(SOURCE_ROOT, file).split(path.sep).join('/');
}

function codeFilesUnder(relativePath: string): string[] {
  const absolute = path.join(SOURCE_ROOT, relativePath);
  const stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink()) throw new Error(`boundary root must not be a symlink: ${relativePath}`);
  if (stat.isFile()) return [absolute];
  if (!stat.isDirectory()) throw new Error(`boundary root is not a file or directory: ${relativePath}`);
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(absolute, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`boundary source must not be a symlink: ${repoPath(child)}`);
    if (entry.isDirectory()) return codeFilesUnder(repoPath(child));
    return entry.isFile() && /\.(?:c|m)?[jt]s$/u.test(entry.name) ? [child] : [];
  }).sort();
}

function sourceFile(file: string, source = fs.readFileSync(file, 'utf8')): ts.SourceFile {
  const kind = /\.(?:c|m)?js$/u.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

function moduleSpecifiers(file: string, source?: string): string[] {
  const result: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)
        && ts.isExternalModuleReference(node.moduleReference)
        && node.moduleReference.expression
        && ts.isStringLiteralLike(node.moduleReference.expression)) {
      result.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1
        && ts.isStringLiteralLike(node.arguments[0])) {
      const directLoader = node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
      const requireResolve = ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'require'
        && node.expression.name.text === 'resolve';
      if (directLoader || requireResolve) result.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile(file, source));
  return result;
}

function localTarget(importer: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  return repoPath(path.resolve(path.dirname(importer), specifier))
    .replace(/\.(?:c|m)?[jt]s$/u, '');
}

function dependencyViolations(
  files: readonly string[],
  allowedExternal: ReadonlySet<string>,
  allowedLocal: (target: string) => boolean,
): string[] {
  return files.flatMap((file) => moduleSpecifiers(file).flatMap((specifier) => {
    const target = localTarget(file, specifier);
    const allowed = target === null ? allowedExternal.has(specifier) : allowedLocal(target);
    return allowed ? [] : [`${repoPath(file)} -> ${specifier}`];
  }));
}

describe('foundational utility module boundaries', () => {
  it('parses static, exported, dynamic, CommonJS, and TypeScript module loading', () => {
    const fixture = [
      "import value from './static';",
      "export { value } from './exported';",
      "import alias = require('./equals');",
      "void import('./dynamic');",
      "require('./commonjs');",
      "require.resolve('./resolved');",
    ].join('\n');
    expect(moduleSpecifiers('fixture.ts', fixture)).toEqual([
      './static',
      './exported',
      './equals',
      './dynamic',
      './commonjs',
      './resolved',
    ]);
  });

  it('keeps process and directory infrastructure independent from feature and model code', () => {
    const files = [
      ...codeFilesUnder('src/main/util/managed-stdio-process.ts'),
      ...codeFilesUnder('src/main/util/private-directory.ts'),
      ...codeFilesUnder('src/main/util/process-tree.ts'),
    ];
    const allowedExternal = new Set(['node:child_process', 'node:fs', 'node:path']);
    const violations = dependencyViolations(files, allowedExternal, (target) => (
      target === 'src/main/util/process-tree'
    ));
    expect(violations).toEqual([]);
  });
});
