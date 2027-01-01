export function hasDroppedFiles(transfer: Pick<DataTransfer, 'types'> | null | undefined): boolean {
  const types = transfer?.types;
  if (!types) return false;
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] === 'Files') return true;
  }
  return false;
}

export function readDroppedFiles(transfer: Pick<DataTransfer, 'files'> | null | undefined): File[] {
  if (!transfer?.files) return [];
  return Array.from(transfer.files).filter(Boolean);
}

export function leftDropBoundary(currentTarget: EventTarget | null, relatedTarget: EventTarget | null): boolean {
  if (!currentTarget || !relatedTarget) return true;
  const contains = (currentTarget as { contains?: (other: unknown) => boolean }).contains;
  if (typeof contains !== 'function') return true;
  if (typeof Node === 'function' && !(relatedTarget instanceof Node)) return true;
  return !contains.call(currentTarget, relatedTarget);
}
