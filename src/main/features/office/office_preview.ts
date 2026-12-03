/**
 * Shared Office preview builder. Presentation previews render real slide
 * images through OfficeCLI; if the engine is unavailable, the text extractor
 * is kept with an explicit "text only" notice instead of pretending the deck
 * has no design.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  officeEmptyBodyHtml,
  officeFragmentHasText,
  wrapOfficePreviewHtml,
  type OfficePreviewKind,
} from '../../util/office-preview';
import { pptxBufferToHtml, pptxSlideCount, xlsxBufferToHtml } from '../../util/extract-office';
import { docxBufferToHtml } from '../../util/extract-docx';
import { renderOfficePagePng } from './office_render';

export interface OfficePreviewResult {
  html: string;
  kind: OfficePreviewKind;
  renderedBy: 'officecli' | 'text';
  fallbackReason?: 'engine_missing' | 'render_failed' | 'render_empty';
  slideCount?: number;
  renderedPages?: number;
}

const MAX_PAGES = 40;
const MAX_TOTAL_RENDER_BYTES = 12 * 1024 * 1024;

function textOnlyNotice(kind: OfficePreviewKind): string {
  return kind === 'presentation'
    ? '<p class="office-muted">当前只提取了文字层，没有渲染背景和图形。请用右上角「在系统中打开」或交付的 PDF 查看完整版面。</p>'
    : '';
}

export async function buildOfficePreview(input: {
  absPath: string;
  kind: OfficePreviewKind;
  title: string;
  compact?: boolean;
  signal?: AbortSignal;
}): Promise<OfficePreviewResult> {
  if (input.kind !== 'presentation') {
    const buf = fs.readFileSync(input.absPath);
    const fragment = input.kind === 'word'
      ? await docxBufferToHtml(buf)
      : input.kind === 'spreadsheet' ? xlsxBufferToHtml(buf) : '';
    const body = officeFragmentHasText(fragment) ? fragment : officeEmptyBodyHtml(input.kind, buf);
    return {
      html: wrapOfficePreviewHtml(input.kind, input.title, body, { compact: input.compact }),
      kind: input.kind,
      renderedBy: 'text',
    };
  }

  const buf = fs.readFileSync(input.absPath);
  const totalSlides = pptxSlideCount(buf);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-office-preview-'));
  const pages: Array<{ page: number; data: string }> = [];
  let renderedBytes = 0;
  let fallbackReason: OfficePreviewResult['fallbackReason'];
  try {
    const count = input.compact ? 1 : Math.min(MAX_PAGES, totalSlides || MAX_PAGES);
    for (let page = 1; page <= count; page += 1) {
      const rendered = await renderOfficePagePng({ absPath: input.absPath, page, outDir: dir, signal: input.signal });
      if ('error' in rendered) {
        fallbackReason = rendered.error === 'engine_missing' ? 'engine_missing'
          : rendered.error === 'render_empty' ? 'render_empty' : 'render_failed';
        break;
      }
      if (rendered.bytes > 2 * 1024 * 1024) {
        fallbackReason = 'render_failed';
        break;
      }
      pages.push({ page, data: fs.readFileSync(rendered.path).toString('base64') });
      renderedBytes += rendered.bytes;
      if (renderedBytes >= MAX_TOTAL_RENDER_BYTES) break;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (pages.length) {
    const slides = pages.map((page) => (
      `<section class="office-slide" aria-label="Slide ${page.page}">`
      + `<img src="data:image/png;base64,${page.data}" alt="Slide ${page.page}" />`
      + '</section>'
    )).join('');
    const more = totalSlides > pages.length
      ? `<p class="office-muted">预览显示前 ${pages.length} 页（共 ${totalSlides} 页）；完整版面请用右上角「打开 PDF」或「在系统中打开」。</p>`
      : '';
    return {
      html: wrapOfficePreviewHtml(input.kind, input.title, `<div class="office-presentation">${slides}</div>${more}`, { compact: input.compact }),
      kind: input.kind,
      renderedBy: 'officecli',
      slideCount: totalSlides,
      renderedPages: pages.length,
    };
  }

  const fragment = (() => {
    try {
      return pptxBufferToHtml(buf);
    } catch {
      return '';
    }
  })();
  const body = officeFragmentHasText(fragment) ? `${textOnlyNotice(input.kind)}${fragment}` : officeEmptyBodyHtml(input.kind, buf);
  return {
    html: wrapOfficePreviewHtml(input.kind, input.title, body, { compact: input.compact }),
    kind: input.kind,
    renderedBy: 'text',
    ...(fallbackReason ? { fallbackReason } : { fallbackReason: 'render_failed' }),
  };
}
