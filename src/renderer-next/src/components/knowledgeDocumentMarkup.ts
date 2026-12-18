import { escapeHtml, purifier, renderMarkdown } from './markdown';

export const imageData = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i;
export const attachmentPath = /^notes\/attachments\/[^/\\]+$/;

// Saved rich notes start with editor markup. Markdown code and inline tags
// elsewhere in a document are still interpreted by the Markdown renderer.
const noteHtmlStart = /^\s*<(?:h[1-6]|p|div|ul|ol|li|blockquote|pre|table|hr|br|span|strong|b|em|i|u|s|strike|a|img|font)(?=[\s/>])/i;

export function noteMarkup(content: string, mode: 'editor' | 'preview' = 'editor'): string {
  const html = noteHtmlStart.test(content) ? content : renderMarkdown(content);
  const sanitizer = purifier();
  if (!sanitizer) return escapeHtml(content);
  const clean = sanitizer.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      'a', 'b', 'blockquote', 'br', 'code', 'div', 'em', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
      'i', 'img', 'li', 'ol', 'p', 'pre', 's', 'span', 'strike', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
    ],
    ALLOWED_ATTR: ['align', 'alt', 'color', 'colspan', 'data-attach-path', 'href', 'rowspan', 'size', 'src', 'style'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  for (const image of clean.querySelectorAll('img')) {
    if (!imageData.test(image.getAttribute('src') ?? '')) image.remove();
  }
  for (const styled of clean.querySelectorAll<HTMLElement>('[style]')) {
    const { backgroundColor, color, fontSize, textAlign, fontWeight, fontStyle, textDecoration } = styled.style;
    styled.removeAttribute('style');
    Object.assign(styled.style, { backgroundColor, color, fontSize, textAlign, fontWeight, fontStyle, textDecoration });
    if (!styled.style.length) styled.removeAttribute('style');
  }
  for (const attachment of clean.querySelectorAll<HTMLElement>('[data-attach-path]')) {
    const path = attachment.dataset.attachPath;
    if (!path || !attachmentPath.test(path)) {
      attachment.removeAttribute('data-attach-path');
      continue;
    }
    const link = document.createElement('a');
    link.href = '#';
    link.dataset.attachPath = path;
    link.textContent = attachment.textContent?.trim() || path.split('/').at(-1) || '';
    attachment.replaceWith(link);
  }
  if (mode === 'preview') {
    for (const link of clean.querySelectorAll('a')) {
      if (!/^https?:\/\//i.test(link.getAttribute('href') ?? '')) link.removeAttribute('href');
      link.removeAttribute('data-attach-path');
    }
  }
  const wrapper = document.createElement('div');
  wrapper.append(clean);
  return wrapper.innerHTML || '<p><br></p>';
}
