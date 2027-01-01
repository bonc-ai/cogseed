// Storage and file export validate the full tree, including collapsed nodes.
export const MINDMAP_ARCHIVE_MAX_NODES = 120;

type MindNode = { label: string; children: MindNode[]; source?: string };
type MindmapLayout = 'mind' | 'org';

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[char] || char));
}

type Positioned = { node: MindNode; path: string; x: number; y: number; collapsed: boolean; children: Positioned[] };

function positionTree(node: MindNode, layout: MindmapLayout, collapsed: Record<string, boolean>, path = 'root'): Positioned {
  const isCollapsed = !!collapsed[path];
  const children = isCollapsed ? [] : node.children.map((child, index) => positionTree(child, layout, collapsed, path + ':' + index));
  if (layout === 'org') {
    const leafWidth = children.length ? children.reduce((total, child) => total + subtreeWidth(child), 0) : 180;
    const offset = -leafWidth / 2 + (children.length ? 0 : 90);
    let cursor = offset;
    for (const child of children) {
      const width = subtreeWidth(child);
      child.x = cursor + width / 2; child.y = 96;
      cursor += width;
    }
    return { node, path, x: 0, y: 0, collapsed: isCollapsed, children };
  }
  const sides = path === 'root' ? [1, -1] : [Number(path.split(':')[1]) % 2 ? -1 : 1];
  for (const side of sides) {
    const group = children.filter((_, i) => path !== 'root' || (i % 2 ? -1 : 1) === side);
    let cursor = -group.reduce((sum, child) => sum + subtreeHeight(child), 0) / 2;
    for (const child of group) {
      const height = subtreeHeight(child);
      child.x = side * 250;
      child.y = cursor + height / 2;
      cursor += height;
    }
  }
  return { node, path, x: 0, y: 0, collapsed: isCollapsed, children };
}
function subtreeWidth(node: Positioned): number {
  return node.children.length ? node.children.reduce((total, child) => total + subtreeWidth(child), 0) : 210;
}
function subtreeHeight(node: Positioned): number {
  return node.children.length ? node.children.reduce((total, child) => total + subtreeHeight(child), 0) : 64;
}

function walkTree(node: Positioned, level = 0, offsetX = 0, offsetY = 0): Array<Positioned & { level: number }> {
  const current = { ...node, x: node.x + offsetX, y: node.y + offsetY, level };
  return [current, ...node.children.flatMap(child => walkTree(child, level + 1, current.x, current.y))];
}

export function mindmapNodes(root: MindNode, layout: MindmapLayout, collapsed: Record<string, boolean>) {
  return walkTree(positionTree(root, layout, collapsed));
}

export function mindmapSvg(root: MindNode, layout: MindmapLayout, collapsed: Record<string, boolean> = {}): string {
  const nodes = mindmapNodes(root, layout, collapsed);
  const extentX = Math.max(...nodes.map(n => Math.abs(n.x))) + 118;
  const minX = -extentX, minY = Math.min(...nodes.map(n => n.y)) - 42;
  const width = extentX * 2, height = Math.max(...nodes.map(n => n.y)) + 42 - minY;
  const colors = ['#137958','#7955cb','#3774d8','#bf6115','#b84589','#138493'];
  const color = (path: string) => colors[Number(path.split(':')[1]) % colors.length] ?? '#087553';
  const edges = nodes.flatMap(({ x, y, children }) => children.map(child => {
    const endX = x + child.x, endY = y + child.y;
    const mx = x + child.x / 2, my = y + child.y / 2;
    const controls = layout === 'org' ? `${x} ${my} ${endX} ${my}` : `${mx} ${y} ${mx} ${endY}`;
    return `<path d="M${x} ${y} C${controls} ${endX} ${endY}" stroke="${color(child.path)}" fill="none" stroke-width="1.6"/>`;
  })).join('');
  const bodies = nodes.map(({x,y,path,node,level}) => {
    const ink = color(path);
    const title = escapeXml(node.label);
    const lines = Array.from(node.label).slice(0,24);
    if (Array.from(node.label).length > 24) lines[23] = '…';
    const badge = collapsed[path] ? '+' + countDescendants(node) : '−';
    return `<g transform="translate(${x},${y})" data-mindmap-node="${path}">
      <title>${title}</title><rect x="-90" y="-24" width="180" height="48" rx="12" fill="${level ? '#fff' : ink}" stroke="${ink}" />
      <text text-anchor="middle" font-size="13" font-weight="500" fill="${level ? ink : '#fff'}">
        <tspan x="0" y="${lines.length > 12 ? -3 : 5}">${escapeXml(lines.slice(0,12).join(''))}</tspan>
        <tspan x="0" y="14">${escapeXml(lines.slice(12).join(''))}</tspan>
      </text>
      ${node.children.length ? `<g data-fold="${path}" transform="translate(${x < 0 ? -92 : 92},0)"><circle r="12" fill="white" stroke="${ink}"/><text y="4" text-anchor="middle" fill="${ink}" font-size="11">${badge}</text></g>` : ''}
    </g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${width} ${height}" width="${width}" height="${height}" class="kb-mindmap-svg"><g>${edges}${bodies}</g></svg>`;
}

function countDescendants(node: MindNode): number {
  return node.children.reduce((total, child) => total + 1 + countDescendants(child), 0);
}

export function mindmapMarkdown(root: MindNode): string {
  const render = (node: MindNode, level: number): string => `${'#'.repeat(Math.min(6, level))} ${node.label}\n`
    + node.children.map(child => render(child, level + 1)).join('');
  return render(root, 1);
}
