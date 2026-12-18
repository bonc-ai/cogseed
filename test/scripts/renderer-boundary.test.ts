import { expect, it } from 'vitest';
import { checkRendererBoundary } from '../../src/renderer-next/rendererBoundary';

const root = '/checkout/src/renderer-next';
const pages = ['index.html', 'assets/app.js', 'assets/entry.css'];
it('accepts only approved neighboring styles and the existing sanitizer alongside typed app modules', () => {
  const files = ['tokens.css', 'avatar.css', 'composer-chrome.css', 'ui-components.css',
    'vendor/dompurify/purify.min.js'].map(name => '/checkout/src/renderer/' + name);
  files.push(root + '/src/App.tsx', root + '/node_modules/react/index.js', '/checkout/src/shared/agent.ts');
  expect(() => checkRendererBoundary(root, files, pages)).not.toThrow();
});
it.each([
  '/checkout/src/renderer/modules/ui-form.js',
  '/checkout/src/renderer/index.html?raw',
  '/checkout/src/renderer/chat-stream.css',
  '\0/checkout/src/renderer/modules/state.js?commonjs-proxy',
  '/checkout/src/renderer/vendor/mathjax/tex-chtml.js',
  '/checkout/src/renderer-next/src/components/untyped.jsx',
])('blocks unexpected runtime dependency %s', file => {
  expect(() => checkRendererBoundary(root, [file], pages)).toThrow(/dependency/);
});
it('handles a Windows checkout, including Vite query suffixes', () => {
  const dir = 'C:\\repo\\src\\renderer-next';
  expect(() => checkRendererBoundary(dir, ['C:\\repo\\src\\renderer\\tokens.css'], pages)).not.toThrow();
  expect(() => checkRendererBoundary(dir, ['C:\\repo\\src\\renderer\\modules\\state.js?url'], pages)).toThrow(/dependency/);
});
it.each([['missing', []], ['moved', ['nested/index.html']], ['extra', [...pages, 'legacy.HTM']]] as const)(
  'rejects %s application HTML', (_name, files) => {
    expect(() => checkRendererBoundary(root, [], [...files])).toThrow(/single renderer/);
  });
