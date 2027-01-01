const heading = /^(?:#{1,4}\s*)?(?:\*\*)?(?:【)?(最终版|定稿|最终摘要|转发摘要|摘要|可直接转发|版本[一二三四五\d]|第[一二三四五\d]版)(?:】)?(?:\s*[（(](?:共|约)?\s*\d+\s*字[）)])?(?:\*\*)?(?:[：:]\s*|$)(?:\*\*)?/;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Only format a final, unambiguous short reply. Leave the transcript untouched. */
export function forwardSummary(request: string | undefined, response: string) {
  if (!request || !/(?:摘要|转发文案|转发给|简短总结)/.test(request)
    || /(?:[多两二三四五六七八九2-9]个?(?:版本|版|种|份|条)|备选|不同风格|分别|不要摘要|无需摘要|原文|逐字|解释|分析|对比)/.test(request)
    || response.length > 4096 || /[`|｜<>]|\[\[|\]\(|^\s*[-*]\s/m.test(response)) return;
  const limitText = request.match(/(?:不超过|最多|控制在|≤|上限为?)\s*(\d{1,4})\s*字|(\d{1,4})\s*字(?:以?内|以下)/);
  const limit = limitText ? Number(limitText[1] || limitText[2]) : undefined;
  if (!limit && !/短摘要|转发|简短|一句话/.test(request)) return;

  const parts: { label: string; lines: string[] }[] = [{ label: '', lines: [] }];
  for (const line of response.trim().split(/\r?\n/)) {
    const match = line.trim().match(heading);
    if (match) parts.push({ label: match[1], lines: [line.trim().slice(match[0].length)] });
    else parts[parts.length - 1].lines.push(line);
  }
  const options = parts.flatMap(({ label, lines }) => {
    const text = lines.join('\n').trim()
      .replace(/\n(?:字数统计|字数说明|字数|自检结果|自检)[：:]\s*(?:共|约)?\s*\d+\s*字(?:[，,]\s*(?:符合要求|未超限|未超过\s*\d+\s*字))?[。.]?$/, '')
      .replace(/[（(](?:共|约)?\s*\d+\s*字[）)]$/, '').trim();
    if (!text) return [];
    return [{ text, label, count: Array.from(segmenter.segment(text)).length, limit }];
  });
  if (!options.length || options.some(row => /\*\*|^#|^版本[一二三\d]/m.test(row.text))) return;
  if (options.length > 1 && !options[0].label && !/^(?:以下|这里|这是).{0,32}[：:]$/.test(options[0].text)) return;
  const drafts = options.filter(row => row.label).reverse();
  return drafts.find(row => /最终|定稿/.test(row.label))
    ?? drafts.find(row => !limit || row.count <= limit) ?? drafts[0] ?? options[0];
}
