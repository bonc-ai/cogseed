import type { KbNode } from '../api/kb';
import type { KbBatchItem } from '../api/kbBatch';

// Resolve against the complete active library, independent of filtering and collapsed rows.
// A stale selection or incomplete subtree must not turn into a smaller submission.
export function resolveLibrarySelection(tree: KbNode[], selected: KbBatchItem[], spaceId?: string) {
  if (!selected.length) return [];
  const roots = new Map<string, KbNode>();
  const wanted = new Set(selected.map(item => item.path));
  function index(nodes: KbNode[]) {
    for (const node of nodes) {
      if (wanted.has(node.path)) roots.set(node.path, node);
      if (node.children) index(node.children);
    }
  }
  index(tree);

  for (const item of selected) {
    const node = roots.get(item.path);
    if (!node || node.type !== item.type) return null;
  }

  // A directory is one library item. It is valid only when the complete tree
  // is available, so a partial snapshot can never silently omit descendants.
  const folders = selected.flatMap(item => {
    const node = roots.get(item.path)!;
    return node.type === 'dir' && complete(node) ? [node.path] : [];
  });
  function complete(node: KbNode): boolean {
    if (node.type === 'file') return true;
    return node.children !== undefined && node.children.every(complete);
  }
  function hasFiles(node: KbNode): boolean {
    if (node.type === 'file') return true;
    return node.children?.some(hasFiles) ?? false;
  }
  function covered(path: string) {
    return folders.some(folder => folder !== path && path.startsWith(folder + '/'));
  }

  const out: { path: string; spaceId?: string; kind: 'file' | 'dir' }[] = [];
  const seen = new Set<string>();
  for (const item of selected) {
    const node = roots.get(item.path)!;
    if (!complete(node)) return null;
    if (covered(node.path)) continue;
    const key = node.type + '\0' + node.path;
    if (seen.has(key)) continue;
    seen.add(key);
    if (node.type === 'dir' && !hasFiles(node)) continue;
    out.push({ path: node.path, spaceId, kind: node.type });
  }
  return out;
}
