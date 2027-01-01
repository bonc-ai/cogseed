export function extensionOf(name: unknown): string {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const index = base.lastIndexOf('.');
  return index >= 0 ? base.slice(index).toLowerCase() : '';
}
