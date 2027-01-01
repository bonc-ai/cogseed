import { forwardSummary } from '../../src/renderer-next/src/components/forwardSummary';
import { expect, it } from 'vitest';
import { replyInline, assistantProse, assistantReplyBlocks, fileSourceCandidate } from '../../src/renderer-next/src/components/assistantProse';
import { isBrowserOutput } from '../../src/shared/personal-bot-thread-contract';

it('uses the browser for HTML and web bundles but not for PDF or misleading names', () => {
  expect(isBrowserOutput({ kind: 'web', name: '报告' })).toBe(true);
  for (const name of ['报告.HTML', 'report.htm']) expect(isBrowserOutput({ kind: 'file', name })).toBe(true);
  for (const name of ['report.pdf', 'story.html.txt', 'html', 'index.html.exe']) {
    expect(isBrowserOutput({ kind: 'file', name })).toBe(false);
  }
});

it('only considers a single finished source for deduplication on a file request', () => {
  const source = '<html>Test</html>';
  const blocks = assistantReplyBlocks('已生成\n```html\n' + source + '\n```');
  expect(fileSourceCandidate(blocks, '帮我生成 HTML 文件')?.source).toBe(source);
  for (const request of [undefined, '文件和源码都给我', '生成网页并展示代码', 'Export the file and show the source', '解释一下']) {
    expect(fileSourceCandidate(blocks, request)).toBeUndefined();
  }
  for (const request of ['只生成 HTML 文件，不要展示源码', '生成网页，不用贴代码', '不要输出源码，直接生成文件', 'Create the file without showing the source']) {
    expect(fileSourceCandidate(blocks, request)?.source).toBe(source);
  }
  expect(fileSourceCandidate([...blocks, ...blocks], '生成网页')).toBeUndefined();
  expect(fileSourceCandidate(assistantReplyBlocks('```html\n' + source, true), '生成网页')).toBeUndefined();
});

it('splits inline prose that follows the closing html tag', () => {
  expect(assistantReplyBlocks('<html><body>test</body></html> 文件已生成。')).toEqual([
    { kind: 'code', language: 'html', source: '<html><body>test</body></html>', pending: false },
    { kind: 'text', text: '文件已生成。' },
  ]);
  expect(assistantReplyBlocks('<!DOCTYPE html>\n<html>ok</html> 完成。\n查看文件即可。')).toEqual([
    { kind: 'code', language: 'html', source: '<!DOCTYPE html>\n<html>ok</html>', pending: false },
    { kind: 'text', text: '完成。' },
    { kind: 'text', text: '查看文件即可。' },
  ]);
});
it('keeps factual punctuation and code untouched while presenting a plain reply', () => {
  const code = '```py\n# comment\nx = 2 ** 3\n```';
  const literal = '温度 -3°C，减少 2.5%，C#，a*b，`**literal**` https://example.org/#tag [[ontology:md:doc]]';
  expect(assistantProse('## **结论**\n- 核对完成。\n'+literal+'\n'+code)).toEqual('结论\n核对完成。\n'+literal+'\n'+code);
  expect(assistantProse('- 12.5\n**未完成\n```\n# text')).toEqual('- 12.5\n**未完成\n```\n# text');
});

it('removes decorative prefixes and separators without losing numbers, sources or operators', () => {
  expect(assistantProse('### ✨ **核对结果**\n---\n- **A02**：86.50 [S1][S2]\n• 增长 2.5%\n🔹 温度 -3°C\n120 + 86.50 = 206.50'))
    .toBe('核对结果\nA02：86.50 [S1][S2]\n增长 2.5%\n温度 -3°C\n120 + 86.50 = 206.50');
  expect(assistantProse('✅ A01\n❌ A02\n- 12.5\nA | B\nfile_name.md')).toBe('✅ A01\n❌ A02\n- 12.5\nA | B\nfile_name.md');
});

it('keeps text around a model HTML table and extracts only visible cell content', () => {
  const html = '<table class="a"><thead><tr><th>票号</th><th>金额（元）</th></tr></thead>' +
    '<tbody><tr><td><b>A02</b><br/>A&amp;B<img src="bad"></td><td onclick="bad()">86.50<script>bad()</script></td></tr></tbody></table>';
  expect(assistantReplyBlocks('合计 568.00 元。\n\n' + html + '\n\n无缺项。')).toEqual([
    { kind: 'text', text: '合计 568.00 元。' },
    { kind: 'table', headers: ['票号', '金额（元）'], rows: [['A02\nA&B', '86.50']] },
    { kind: 'text', text: '无缺项。' },
  ]);
});

it('handles streamed table fragments, interrupted output and adjacent tables', () => {
  const partial = '<table><tr><td>A02</td><td>86.50</td></tr><tr><td>A03</td><td>240</t';
  expect(assistantReplyBlocks('已核对\n<tab', true)).toEqual([{ kind: 'text', text: '已核对' }]);
  expect(assistantReplyBlocks(partial, true)).toEqual([{ kind: 'table', rows: [['A02', '86.50']] }]);
  expect(assistantReplyBlocks(partial)).toEqual([{ kind: 'table', rows: [['A02', '86.50'], ['A03', '240']] }]);
  expect(assistantReplyBlocks('<table><tr><td>甲</td></tr></table><table><tr><td>乙</td></tr></table>'))
    .toEqual([{ kind: 'table', rows: [['甲']] }, { kind: 'table', rows: [['乙']] }]);
});

it('renders pipe tables with escapes, code, references and no obligatory outer pipes', () => {
  const text = '项目 | 结果\n:--- | ---:\nA\\|B | **86.50**\n`x | y` | [[ontology:md:doc]]\n余款 -20 元';
  expect(assistantReplyBlocks(text)).toEqual([
    { kind: 'table', headers: ['项目', '结果'], rows: [['A|B', '86.50'], ['`x | y`', '[[ontology:md:doc]]']] },
    { kind: 'text', text: '余款 -20 元' },
  ]);
  expect(assistantReplyBlocks('| 票号 | 金额 |\n|---|--', true)).toEqual([{ kind: 'table', headers: ['票号', '金额'], rows: [] }]);
});

it('leaves literal examples, code and commands alone', () => {
  const text = 'HTML `<table><tr><td>1</td></tr></table>`\n```html\n<table><tr><td>1</td></tr></table>\n|A|B|\n|---|---|\n```\ncat a | grep b\n1 < 2 && 3 > 2\n    <table>example</table>';
  expect(assistantReplyBlocks(text)).toEqual([
    { kind: 'text', text: 'HTML `<table><tr><td>1</td></tr></table>`' },
    { kind: 'code', language: 'html', source: '<table><tr><td>1</td></tr></table>\n|A|B|\n|---|---|', pending: false },
    { kind: 'text', text: 'cat a | grep b\n1 < 2 && 3 > 2\n    <table>example</table>' },
  ]);
});

it('folds live fences before the closing marker without leaking source into prose or tables', () => {
  const source = '<html>\r\n  <script>alert(1)</script>\r\n```\r\n</html>';
  const prefix = '已生成 `story.html`\r\n````html\r\n';
  for (let length = 0; length <= source.length; length++) {
    expect(assistantReplyBlocks(prefix + source.slice(0, length), true)).toMatchObject([
      { kind: 'text', text: '已生成 `story.html`' }, { kind: 'code', language: 'html', pending: true },
    ]);
  }
  expect(assistantReplyBlocks(prefix + source + '\r\n````\r\n完成。\n~~~python\nprint(42)\n~~~')).toEqual([
    { kind: 'text', text: '已生成 `story.html`' }, { kind: 'code', language: 'html', source, pending: false },
    { kind: 'text', text: '完成。' }, { kind: 'code', language: 'python', source: 'print(42)', pending: false },
  ]);
  expect(assistantReplyBlocks('```js\nlet value = 1;')).toEqual([
    { kind: 'code', language: 'js', source: 'let value = 1;', pending: false },
  ]);
  const document = '<!DOCTYPE html>\n<html><body><table><tr><td>1</td></tr></table></body></html>';
  expect(assistantReplyBlocks(document + '\n使用说明')).toEqual([
    { kind: 'code', language: 'html', source: document, pending: false }, { kind: 'text', text: '使用说明' },
  ]);
  for (const text of ['请查看 `story.html`', '```inline```', '    ```example', '1 < 2', '这是 <html> 标签']) {
    expect(assistantReplyBlocks(text)).toEqual([{ kind: 'text', text }]);
  }
});

it('keeps a live pipe table readable at every split and never presents a partial amount', () => {
  const table = '| 编号 | 金额 |\n| --- | ---: |\n| A02 | 86.50 |';
  for (let offset = 1; offset < table.length; offset++) {
    const blocks = assistantReplyBlocks(table.slice(0, offset), true);
    expect(JSON.stringify(blocks)).not.toMatch(/\||---|86/);
  }
  expect(assistantReplyBlocks(table, true)).toEqual([{ kind: 'table', headers: ['编号', '金额'], rows: [['A02', '86.50']] }]);
  expect(assistantReplyBlocks('**核对中', true)).toEqual([{ kind: 'text', text: '核对中' }]);
});

it('normalizes prose markup, keeps table captions and does not strip code examples', () => {
  const html = '<p><strong>结论</strong><br>金额已核实。</p><table><caption>明细</caption><tr><td>86.50</td></tr></table><p>见 [S1]</p>';
  expect(assistantReplyBlocks(html)).toEqual([
    { kind: 'text', text: '结论\n金额已核实。' },
    { kind: 'table', caption: '明细', rows: [['86.50']] },
    { kind: 'text', text: '见 [S1]' },
  ]);
  expect(assistantProse('示例 `<p>原文</p>`\n```\n<p>原文</p>\n```')).toBe('示例 `<p>原文</p>`\n```\n<p>原文</p>\n```');
});

it('keeps the conclusion after a missing close tag and ignores hidden fake rows', () => {
  const html = '<table><!--<tr><td>100</td></tr>--><tr><td>90</td></tr>\n合计 90 元';
  expect(assistantReplyBlocks(html)).toEqual([
    { kind: 'table', rows: [['90']] }, { kind: 'text', text: '合计 90 元' },
  ]);
  expect(assistantReplyBlocks('讨论 <table> 标签。')).toEqual([{ kind: 'text', text: '讨论 <table> 标签。' }]);
});

it('uses one table for a repeated list and retains the original qualifiers and conclusion', () => {
  const list = '核对结果\n\n- A01：120\n- A02：86.50（出现两次，为重复项）\n\n合计 206.50 元。';
  const table = '<table><tr><th>票号</th><th>金额</th></tr><tr><td>A01</td><td>120</td></tr><tr><td>A02</td><td>86.50</td></tr></table>';
  const expected = [
    { kind: 'text', text: '核对结果' },
    { kind: 'table', headers: ['票号', '金额'], rows: [['A01', '120'], ['A02', '86.50\n（出现两次，为重复项）']] },
    { kind: 'text', text: '合计 206.50 元。' },
  ];
  expect(assistantReplyBlocks(list + '\n' + table)).toEqual(expected);
  expect(assistantReplyBlocks(list + '\n' + table, true)).toEqual(expected);
  const ended = assistantReplyBlocks(list + '\n\n' + table + '\n\n说明。');
  expect(ended.at(-1)).toEqual({ kind: 'text', text: '合计 206.50 元。\n\n说明。' });
  const live = assistantReplyBlocks(list + '\n' + table.slice(0, table.indexOf('A02')), true);
  expect(live[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('A02：86.50') });
});

it('consolidates exact matches across assistants without hiding changed, incomplete or quoted records', () => {
  const table = '\n| 项目 | 进度 |\n| --- | --- |\n| 甲 | 待核实 |\n| 乙 | 已完成 |';
  const items = '- 甲：待核实\n- 乙：已完成';
  const expected = { kind: 'table', headers: ['项目', '进度'], rows: [['甲', '待核实'], ['乙', '已完成']] };
  expect(assistantReplyBlocks(items + table)).toEqual([expected]);
  expect(assistantReplyBlocks('```\n' + items + '\n```' + table)).toEqual([
    { kind: 'code', language: '', source: items, pending: false }, expected,
  ]);
  for (const original of [items.replace('已完成', '未完成'), items + ' [S1]', items + '\n- 丙：中止',
    items.replace('甲', '乙'), '甲：待核实\n乙：已完成']) {
    expect(assistantReplyBlocks(original + table)[0]).toEqual({ kind: 'text', text: assistantProse(original) });
  }
});

it('keeps literal examples, interrupted fences and markup inside code separate from visible error text', () => {
  const error = '<span style="color:var(--danger)">请重试</span>';
  const source = [error, '`' + error + '`', '~~~~ts', '```', error, '~~~~', '```js', 'const x = 1;'].join('\n');
  const blocks = assistantReplyBlocks(source, true, true);
  expect(blocks).toEqual([
    { kind: 'text', text: '请重试\n`' + error + '`' },
    { kind: 'code', language: 'ts', source: '```\n' + error, pending: false },
    { kind: 'code', language: 'js', source: 'const x = 1;', pending: true },
  ]);
});

it('distinguishes math from emphasis across streaming, final prose and code', () => {
  const math = '2 * 3 * 4 = 24，a*b*c，2 ** 3 ** 2，a**b**c，(x)*(y)*(z)';
  for (const live of [true, false]) {
    expect(assistantProse('**结果** ' + math, live)).toBe('结果 ' + math);
    expect(replyInline(assistantProse('**结果** ' + math, live, true)).map(part => part.text).join('')).toBe('结果 ' + math);
  }
  expect(replyInline('**结果** 3 < 5 *文字* ~~作废~~ `<b>**示例**</b>`').filter(part => part.tag)
    .map(part => [part.tag, part.text])).toEqual([['strong','结果'],['em','文字'],['del','作废'],['code','<b>**示例**</b>']]);
  expect(replyInline('`a**b**c https://a/aa*b*c').map(part => part.text).join('')).toBe('`a**b**c https://a/aa*b*c');
});

it('counts the exact forwardable text and retains facts even above the requested limit', () => {
  const request = '转发摘要，最多3字';
  expect(forwardSummary(request, '版本一：收到款项。\n版本二：收到👍🏽')).toMatchObject({ text: '收到👍🏽', count: 3 });
  expect(forwardSummary(request, '最终版：共98字。（约5字）\n字数：99字')).toMatchObject({ text: '共98字。', count: 5, limit: 3 });
  expect(forwardSummary('给我 1 个版本的转发摘要，≤100 字',
    '版本一（98 字）：报销处理中。\n版本二：报销已到账。\n自检：98 字，符合要求。')).toMatchObject({
    text: '报销已到账。', count: 6, limit: 100,
  });
  for (const other of [undefined, '要两版转发摘要', '分析摘要', '100字以内写首诗']) {
    expect(forwardSummary(other, '版本一：甲\n版本二：乙')).toBeUndefined();
  }
  for (const other of ['表头|数值', '`code`', '资料[[ontology:md:id]]', '保留说明。\n最终版：乙']) {
    expect(forwardSummary(request, other)).toBeUndefined();
  }
});
