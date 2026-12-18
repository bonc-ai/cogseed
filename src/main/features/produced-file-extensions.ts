import { ALLOWED_EXTENSIONS } from './chat_attachments';

/** AI 产出文件宽扩展名：附件上传白名单之外，工作区产物额外放行的常见格式
 *  （旧 Office / 矢量图 / 压缩包 / 电子书 / 网页等），保证「产出的都能落位」。 */
const PRODUCED_EXTRA_EXTS: ReadonlySet<string> = new Set([
  '.doc', '.xls', '.ppt',
  '.svg',
  '.zip', '.rar', '.7z', '.tar', '.gz',
  '.epub', '.pages', '.key', '.numbers',
  '.html', '.htm',
]);

export function isProducedExt(ext: string): boolean {
  return ALLOWED_EXTENSIONS.has(ext) || PRODUCED_EXTRA_EXTS.has(ext);
}
