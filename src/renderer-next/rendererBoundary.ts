import type { Plugin } from 'vite';

const sharedFiles = new Set([
  'tokens.css', 'avatar.css', 'ui-components.css', 'composer-chrome.css',
  'vendor/dompurify/purify.min.js', 'vendor/qrcode-generator/qrcode.js',
]);

function normalized(path: string) {
  return path.replaceAll('\\', '/').replace(/^\0+/, '').split(/[?#]/, 1)[0];
}

// Check both the module graph (including tree-shaken and lazy imports) and
// CSS dependencies. Vite inlines @imports and only lists them as watch files.
export function checkRendererBoundary(root: string, files: Iterable<string>, outputs: string[]) {
  const source = normalized(root).replace(/\/$/, '');
  const classic = source.slice(0, source.lastIndexOf('/')) + '/renderer/';
  const violations = new Set<string>();
  for (const raw of files) {
    const path = normalized(raw);
    if (path.startsWith(classic) && !sharedFiles.has(path.slice(classic.length))) {
      violations.add(path.slice(classic.length));
    }
    if (path.startsWith(source + '/src/') && /\.[cm]?jsx?$/i.test(path)) {
      violations.add(path.slice(source.length + 1));
    }
  }
  if (violations.size) throw new Error('Unexpected renderer dependency: ' + [...violations].sort().join(', '));
  const pages = outputs.filter(file => /\.html?$/i.test(file));
  if (pages.length !== 1 || pages[0] !== 'index.html') {
    throw new Error('Expected a single renderer index.html, got ' + JSON.stringify(pages));
  }
}

export function rendererBoundary(): Plugin {
  let root: string;
  return {
    name: 'cogseed-renderer-boundary',
    apply: 'build',
    enforce: 'post',
    configResolved(config) { root = config.root; },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        checkRendererBoundary(root, [...this.getModuleIds(), ...this.getWatchFiles()], Object.keys(bundle));
      },
    },
  };
}
