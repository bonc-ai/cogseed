import { describe, expect, it } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { checkWrittenOutputs, selectVisibleProducedFiles, validateProducedFiles } from '../../../src/main/features/produced_files';

describe('produced file presentation', () => {
  it('keeps an ordinary ambiguous deliverable when there is no export signal', () => {
    expect(selectVisibleProducedFiles(['/workspace/report.md'])).toEqual(['/workspace/report.md']);
    expect(selectVisibleProducedFiles(['/workspace/tool.py'])).toEqual(['/workspace/tool.py']);
  });

  it('shows document exports instead of their source and rendering assets', () => {
    expect(selectVisibleProducedFiles([
      '/workspace/report.md',
      '/workspace/assets/chart.png',
      '/workspace/report.docx',
      '/workspace/report.pdf',
    ])).toEqual([
      '/workspace/report.docx',
      '/workspace/report.pdf',
    ]);
  });

  it('shows a rendered video and subtitle instead of composition assets', () => {
    expect(selectVisibleProducedFiles([
      '/workspace/composition.html',
      '/workspace/frame.png',
      '/workspace/final.mp4',
      '/workspace/final.srt',
    ])).toEqual([
      '/workspace/final.mp4',
      '/workspace/final.srt',
    ]);
  });

  it('shows final images instead of generated metadata', () => {
    expect(selectVisibleProducedFiles([
      '/workspace/metadata.json',
      '/workspace/cover.png',
      '/workspace/cover.webp',
    ])).toEqual([
      '/workspace/cover.png',
      '/workspace/cover.webp',
    ]);
  });

  it('removes obvious process paths and technical files', () => {
    expect(selectVisibleProducedFiles([
      '/workspace/tmp/render.json',
      '/workspace/preview-slide.png',
      '/workspace/run.log',
      '/workspace/result.csv',
    ])).toEqual(['/workspace/result.csv']);
  });

  it('does not treat a process-like workspace ancestor as a file role', () => {
    expect(selectVisibleProducedFiles([
      '/Users/test/work/project/result.json',
      'C:\\Users\\example\\temp\\project\\report.md',
    ])).toEqual([
    '/Users/test/work/project/result.json',
      'C:\\Users\\example\\temp\\project\\report.md',
    ]);
  });

  it('deduplicates exact paths while preserving the original order', () => {
    expect(selectVisibleProducedFiles([
      '/workspace/a.json',
      '/workspace/a.json',
      '/workspace/b.json',
    ])).toEqual(['/workspace/a.json', '/workspace/b.json']);
  });

  it('lets an explicit current-turn declaration override every heuristic', () => {
    expect(selectVisibleProducedFiles([
      '/workspace/source.md',
      '/workspace/manifest.json',
      '/workspace/export.pdf',
    ], [
      '/workspace/manifest.json',
      '/workspace/source.md',
      '/workspace/not-produced.zip',
    ])).toEqual([
      '/workspace/manifest.json',
      '/workspace/source.md',
    ]);
  });

  it('distinguishes no declaration from an explicit empty declaration', () => {
    const paths = [
      '/workspace/script.md',
      '/workspace/shotlist.json',
    ];

    expect(selectVisibleProducedFiles(paths)).toEqual(paths);
    expect(selectVisibleProducedFiles(paths, [])).toEqual([]);
  });
});

describe('produced file validation', () => {
  it('distinguishes usable, empty, missing, and fallback-only outputs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-produced-'));
    const ready = path.join(dir, 'report.pdf');
    const empty = path.join(dir, 'empty.txt');
    const fallbackOnly = path.join(dir, 'archive.zip');
    fs.writeFileSync(ready, 'pdf');
    fs.writeFileSync(empty, '');
    fs.writeFileSync(fallbackOnly, 'zip');

    const results = validateProducedFiles([
      ready,
      empty,
      path.join(dir, 'missing.docx'),
      fallbackOnly,
    ], [{
      type: 'event',
      event: { stream: 'tool', data: { name: 'html_to_pdf', phase: 'end', output_path: ready } },
    }]);

    expect(results.map((item) => ({
      name: path.basename(item.path),
      status: item.status,
      preview: item.preview,
      failure: item.failure_code,
    }))).toEqual([
      { name: 'report.pdf', status: 'ready', preview: 'available', failure: undefined },
      { name: 'empty.txt', status: 'invalid', preview: 'failed', failure: 'empty' },
      { name: 'missing.docx', status: 'invalid', preview: 'failed', failure: 'missing' },
      { name: 'archive.zip', status: 'ready', preview: 'fallback_only', failure: undefined },
    ]);
    expect(results[0]).toMatchObject({ exists: true, non_empty: true, bytes: 3 });
    expect(results[0].evidence.producer_tool).toBe('html_to_pdf');
    expect(results[1].fallbacks).toEqual(['open', 'reveal']);
    expect(results[2].fallbacks).toEqual([]);
    expect(results[3].fallbacks).toEqual(['open', 'reveal']);
  });
});

describe('written output content checks', () => {
  it('detects missing values in the middle of long material', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-check-'));
    try {
      const file = path.join(dir, 'data.csv');
      const rows = '已核实,120.00\n'.repeat(32000);
      fs.writeFileSync(file, rows + '发票,未获取\n' + rows);
      expect((await checkWrittenOutputs([file]))[0].failure_code).toBe('incomplete_content');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
  it.each(['金额：未获取', '| 价格 | **未获取到** |', 'name,not retrieved', '{"金额":"待补充"}', '  ', '未获取。'])('withholds incomplete output %s', async text => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-check-'));
    try {
      const file = path.join(dir, 'report.md');
      fs.writeFileSync(file, text);
      expect((await checkWrittenOutputs([file]))[0]).toMatchObject({ status: 'invalid', failure_code: 'incomplete_content' });
      fs.writeFileSync(file, '说明：未获取授权时请先登录。\n金额：120.00\n```\n金额：未获取\n```');
      expect((await checkWrittenOutputs([file]))[0].status).toBe('ready');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
});

describe('structured output validation', () => {
  it.each([
    ['simple.json', '{"金额":"未获取"}', 'incomplete_content'],
    ['nested.json', '{"invoice":{"amount":"未获取"}}', 'incomplete_content'],
    ['escaped.json', String.raw`{"amount":"\u672a\u83b7\u53d6"}`, 'incomplete_content'],
    ['value.csv', '甲,未获取', 'incomplete_content'],
    ['quoted.csv', '"说明,未获取",120.00', undefined],
    ['normal.md', '说明：未获取授权时请先登录。', undefined],
    ['fenced.md', '```\n金额：未获取\n```', undefined],
    ['long.json', JSON.stringify({ data: 'a'.repeat(1100000) }), 'validation_incomplete'],
    ['invoice.jsonl', '{"amount":0}\n{"rows":[{"amount":null}]}', 'incomplete_content'],
    ['blank.json', '[{"金额":" "}]', 'incomplete_content'],
    ['valid.json', '{\n"amount":0,\n"备注":"未获取"\n}', undefined],
    ['broken.json', '{"amount":', 'validation_incomplete'],
    ['multiline.csv', '\uFEFF备注,金额\r\n"含""引号""的说明,\r\n未获取",120.00\r\n未获取,0', undefined],
    ['blank.csv', '备注,金额\n"说明,未获取",', 'incomplete_content'],
    ['truncated.csv', '备注,金额\n有效', 'incomplete_content'],
    ['split.csv', '备注,金额\n"' + 'x'.repeat(65530) + '\n说明","未获取"', 'incomplete_content'],
    ['punctuation.json', '{"invoice":{"amount":"未获取。"}}', 'incomplete_content'],
    ['punctuation.csv', '备注,金额\r\n"未获取。","未获取！"', 'incomplete_content'],
    ['note.csv', '备注,金额\r\n"未获取。",120', undefined],
    ['boundary.csv', '"' + 'a'.repeat(1048571) + '\r\nb"\r\n', undefined],
    ['oversized.csv', '"' + 'a'.repeat(1048572) + '\r\nb"', 'validation_incomplete'],
    ['broken.csv', '备注,金额\n"多行\n说明,120', 'validation_incomplete'],
    ['blank.tsv', '备注\t金额\n\t\n', 'incomplete_content'],
    ['skip-empty.tsv', '备注\t金额\n\n\r\n说明\t120', undefined],
    ['tab.tsv', 'notes\tamount\n"memo\t未获取"\t0', undefined],
    ['guide.md', '说明：未获取授权时请先登录。\n\n~~~~md\n金额：未获取\n~~~~', undefined],
  ])('checks %s without confusing prose and values', async (name, text, failure) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-check-'));
    try {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      const [row] = await checkWrittenOutputs([file]);
      expect(row.status).toBe(failure ? 'invalid' : 'ready');
      expect(row.failure_code).toBe(failure);
    } finally { fs.rmSync(dir, { recursive: true }); }
  });
});
