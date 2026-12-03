/** 近重复判据：同类型、正文不同但字面高度重叠，只用于提醒。 */
export function nearDuplicateScore(left: string, right: string): number {
  const bigrams = (text: string): Set<string> => {
    const flat = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const out = new Set<string>();
    for (let index = 0; index + 2 <= flat.length; index += 1) out.add(flat.slice(index, index + 2));
    return out;
  };
  const a = bigrams(left);
  const b = bigrams(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / Math.min(a.size, b.size);
}
