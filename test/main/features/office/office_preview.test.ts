import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const renderOfficePagePng = vi.fn();
vi.mock('../../../../src/main/features/office/office_render', () => ({
  renderOfficePagePng: (...args: unknown[]) => renderOfficePagePng(...args),
}));

import { buildOfficePreview } from '../../../../src/main/features/office/office_preview';
import { makeMinimalPptx } from '../../../fixtures/make-minimal-office';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-office-preview-test-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  renderOfficePagePng.mockReset();
});

describe('buildOfficePreview', () => {
  it('embeds a rendered slide image for presentations', async () => {
    const pptx = path.join(dir, 'deck.pptx');
    const png = path.join(dir, 'page.png');
    fs.writeFileSync(pptx, makeMinimalPptx({ slides: [['标题', '正文']] }));
    fs.writeFileSync(png, Buffer.from('fake-png'));
    renderOfficePagePng.mockResolvedValue({ path: png, bytes: 8 });
    const preview = await buildOfficePreview({ absPath: pptx, kind: 'presentation', title: 'deck.pptx', compact: true });
    expect(preview.renderedBy).toBe('officecli');
    expect(preview.slideCount).toBe(1);
    expect(preview.renderedPages).toBe(1);
    expect(preview.html).toContain('data:image/png;base64,');
  });

  it('falls back to text with an explicit notice when rendering is unavailable', async () => {
    const pptx = path.join(dir, 'deck.pptx');
    fs.writeFileSync(pptx, Buffer.from('not-a-real-pptx'));
    renderOfficePagePng.mockResolvedValue({ error: 'engine_missing' });
    const preview = await buildOfficePreview({ absPath: pptx, kind: 'presentation', title: 'deck.pptx' });
    expect(preview.renderedBy).toBe('text');
    expect(preview.fallbackReason).toBe('engine_missing');
    expect(preview.html).toContain('没有可直接提取');
  });
});
