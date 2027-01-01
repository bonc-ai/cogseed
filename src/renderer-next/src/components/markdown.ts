import { replyInline } from './assistantProse';
import { documentIcon } from './documentControls';
import { _parseDashboardSpec, _protectedDashboardPlaceholder, renderDashboard,
  _renderDashboardFromJsonBlock, _replaceStandaloneDashboardJsonBlocks } from './dashboard';
import '../../../renderer/vendor/dompurify/purify.min.js';

type Purifier = {
  addHook(name: 'afterSanitizeAttributes', hook: (node: Element) => void): void;
  sanitize(html: string, options: { RETURN_DOM_FRAGMENT: true } & Record<string, unknown>): DocumentFragment;
  sanitize(html: string, options: Record<string, unknown>): string;
};

export function purifier() {
  const instance = (globalThis as typeof globalThis & { DOMPurify?: Purifier }).DOMPurify;
  if (!instance?.sanitize) return undefined;
  if (configured !== instance) {
    instance.addHook('afterSanitizeAttributes', node => {
      if (node.tagName !== 'A') return;
      const href = node.getAttribute('href');
      if (href && !_safeHref(href)) node.removeAttribute('href');
      if (node.getAttribute('target')) node.setAttribute('rel', 'noopener noreferrer');
    });
    configured = instance;
  }
  return instance;
}

export function escapeHtml(str: unknown) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

// Safe resource-URI allow-list. Mirrors DOMPurify's default scheme regex plus the
// app's own privileged schemes (chat-media / chat-app / kb-file, registered
// in main/index.ts) and blob: (attachment object URLs), so media / artifact /
// KB resources survive sanitization. Scheme-less (relative / anchor / path) refs
// pass via the `[^a-z]` / trailing-non-scheme-char branches; javascript: /
// data: / vbscript: / file: do NOT match and are dropped.
const _SAFE_URI_RE = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|chat-media|chat-app|kb-file|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

// Clickable top-level links are intentionally narrower than resource URLs.
// App-private/blob/relative paths may be valid iframe or media sources but
// must never navigate the privileged renderer. Hash anchors stay in-page.
const _SAFE_EXTERNAL_LINK_RE = /^(?:https?|mailto|tel|callto|sms|xmpp):/i;

// Return the href if it is a supported external link or in-page anchor, else
// '' (render as text). Main performs stricter per-protocol validation before
// asking the OS to open any external application.
export function _safeHref(url: string) {
  const u = String(url === null || url === undefined ? '' : url).trim();
  if (!u || /[\u0000-\u001f\u007f]/.test(u)) return '';
  if (u.charAt(0) === '#') return u;
  return _SAFE_EXTERNAL_LINK_RE.test(u) ? u : '';
}


let configured: Purifier | undefined;
export function sanitizeHtml(html: string) {
  const instance = purifier();
  if (!instance) return escapeHtml(html);
  return instance.sanitize(html, { ADD_ATTR: ['target'], ALLOWED_URI_REGEXP: _SAFE_URI_RE });
}

export function sanitizeMathExpressionForMathJax(expr: string) {
  return String(expr || '')
    // `\boldsymbol` lives in a MathJax extension that our offline vendor
    // bundle cannot lazy-load. Use base TeX bold instead so one macro does
    // not make the whole bubble fall back to raw TeX.
    .replace(/\\boldsymbol\b/g, '\\mathbf')
    .replace(/(^|[^\\])_{2,}/g, (match, prefix) => {
      const len = match.length - prefix.length;
      const em = Math.max(1.5, Math.min(4, len * 0.5));
      return `${prefix}\\underline{\\hspace{${em}em}}`;
    });
}
export function renderMarkdown(markdown: string, mode?: 'reply'): string {
  if (mode === 'reply') {
    return replyInline(markdown).map(({ tag, text }) => tag
      ? `<${tag}>${escapeHtml(text)}</${tag}>` : escapeHtml(text)).join('');
  }
  return sanitizeHtml(formatDocument(markdown));
}

// Intermediate markup for parser fixtures and nested directives. Never mount without sanitizing.
export function formatDocument(md: string): string {
  if (!md) return '';

  // Strip YAML frontmatter
  md = md.replace(/^---[\s\S]*?---\n?/, '');

  // ── Phase 1: protect code blocks & :::chart-bar directives ──
  const protectedBlocks: string[] = [];
  const protect = (html: string) => {
    const idx = protectedBlocks.length;
    protectedBlocks.push(html);
    return `\x00BLOCK${idx}\x00`;
  };

  // Dashboard 渲染 deps：Markdown 组件需要递归回完整 markdown 管线
  // （表格/列表/内联码/自动链接），同时剥 :::dashboard 防无限递归
  // （dashboard.js 侧处理）。deps 在 renderMarkdownFull 内闭包取自身，
  // 保持 classic-script 加载序下的循环依赖安全（运行时才解析）。
  const dbDeps = { renderMarkdownFull: formatDocument };

  // Code blocks. Some models wrap a dashboard spec in ```json instead of the
  // `:::dashboard` directive; render only high-confidence dashboard-shaped JSON
  // and keep all other fenced code verbatim.
  md = md.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const dashboard = _renderDashboardFromJsonBlock(lang, code, dbDeps);
    if (dashboard) return protect(dashboard);
    return protect(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
  });

  // :::chart-bar directives
  md = md.replace(/:::chart-bar\s*\n([\s\S]*?)\n\s*:::/g, (_, body) => {
    try {
      const data = JSON.parse(body.trim());
      return protect(renderChartBar(data));
    } catch (e) {
      return protect(`<pre class="code-view"><code>${escapeHtml(body.trim())}</code></pre>`);
    }
  });

  // :::dashboard directives — JSON component tree → recursive HTML render.
  // `_parseDashboardSpec` is strict-first, then attempts bounded repairs for
  // the brace miscounts LLMs reliably produce. Anything it still can't parse
  // falls back to a code-view block so the user sees the raw body instead of
  // a silently-dropped section.
  md = md.replace(/:::dashboard\s*\n([\s\S]*?)\n\s*:::/g, (_, body) => {
    const placeholder = _protectedDashboardPlaceholder(body, protectedBlocks);
    if (placeholder) return placeholder;
    const spec = _parseDashboardSpec(body);
    if (spec !== undefined) return protect(renderDashboard(spec, dbDeps));
    return protect(`<pre class="code-view dashboard-parse-error"><code>${escapeHtml(body.trim())}</code></pre>`);
  });

  // Last-chance recovery for final answers that contain a dashboard JSON block
  // directly in prose (no :::dashboard fence, no ```json fence).
  md = _replaceStandaloneDashboardJsonBlocks(md, protect, dbDeps);

  // Math blocks — protect so markdown phase 2 (emphasis, autolinking, html
  // escapes) doesn't mangle LaTeX before MathJax sees it. Order matters:
  //   1. `$$...$$` and `\[...\]` (display) — multi-line, must match first
  //   2. `\(...\)` (inline, latex-native) — unambiguous, no `$` collision
  //   3. `$...$` (inline, markdown-style) — single line, no nested `$`,
  //      and we skip the case where the `$` is followed by a digit without
  //      a space to avoid eating "$50 / $100" currency mentions. MathJax's
  //      `processEscapes: true` also lets authors write `\$` for literal.
  // We wrap the preserved delimiters in the output so MathJax can still
  // locate them — we're only shielding the inner characters from markdown.
  md = md.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => protect(`$$${sanitizeMathExpressionForMathJax(expr)}$$`));
  md = md.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => protect(`\\[${sanitizeMathExpressionForMathJax(expr)}\\]`));
  md = md.replace(/\\\(([\s\S]+?)\\\)/g, (_, expr) => protect(`\\(${sanitizeMathExpressionForMathJax(expr)}\\)`));
  md = md.replace(/(^|[^\\$])\$(?!\s|\d)([^\$\n]+?)\$(?!\d)/g,
    (_, pre, expr) => pre + protect(`$${sanitizeMathExpressionForMathJax(expr)}$`));

  // Inline code — protect from phase 2 transforms so autolinking / emphasis
  // don't touch its contents.
  md = md.replace(/`([^`]+)`/g, (_, c) => protect(`<code>${escapeHtml(c)}</code>`));

  // ── Phase 2: line-by-line parsing ──
  const lines = md.split('\n');
  const out: string[] = [];
  // Stack of open lists: { type:'ul'|'ol', indent:number, count:number,
  //   siblingOpen:boolean }. Indent is measured in spaces (tabs → 2 spaces).
  type List = { type: string; indent: number; count: number; siblingOpen: boolean };
  const listStack: List[] = [];
  // Remember the last count seen at a given indent so that `<ol>` numbering
  // resumes if broken by a paragraph / hr / heading.
  const olCounts: Record<string, number> = {};
  let inBlockquote = false;
  let tableRows: string[] = [];

  const closeList = (top: List) => {
    if (top.siblingOpen) out.push('</li>');
    out.push(`</${top.type}>`);
    if (top.type === 'ol') olCounts[top.indent] = top.count;
  };
  const flushList = () => {
    while (listStack.length) {
      const top = listStack.pop()!;
      closeList(top);
      if (listStack.length) {
        out.push('</li>');
        listStack[listStack.length - 1].siblingOpen = false;
      }
    }
  };
  const flushBQ = () => { if (inBlockquote) { out.push('</blockquote>'); inBlockquote = false; } };
  const flushTable = () => {
    if (!tableRows.length) return;
    out.push(buildTable(tableRows));
    tableRows = [];
  };
  const resetOl = () => { for (const k of Object.keys(olCounts)) delete olCounts[k]; };

  const openList = (type: string, indent: number) => {
    const resume = type === 'ol' ? (olCounts[indent] || 0) : 0;
    out.push(resume > 0 ? `<ol start="${resume + 1}">` : `<${type}>`);
    listStack.push({ type, indent, count: resume, siblingOpen: false });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Table: detect rows starting and ending with |
    if (/^\|(.+)\|$/.test(line.trim())) {
      flushList(); flushBQ();
      tableRows.push(line.trim());
      continue;
    } else {
      flushTable();
    }

    // Headings
    const hm = line.match(/^(#{1,6})\s+(.*)/);
    if (hm) {
      flushList(); flushBQ();
      resetOl();
      out.push(`<h${hm[1].length}>${inlineFormat(hm[2])}</h${hm[1].length}>`);
      continue;
    }
    // Horizontal rule
    if (/^[-*_]{3,}\s*$/.test(line)) {
      flushList(); flushBQ();
      resetOl();
      out.push('<hr>');
      continue;
    }
    // Blockquote
    const bqm = line.match(/^>\s?(.*)/);
    if (bqm) {
      flushList();
      if (!inBlockquote) { out.push('<blockquote>'); inBlockquote = true; }
      out.push(`<p>${inlineFormat(bqm[1])}</p>`);
      continue;
    } else { flushBQ(); }

    // List line (ul or ol) — indent-aware, nested
    const ulm = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const olm = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (ulm || olm) {
      const raw = ulm || olm!;
      const indent = raw[1].replace(/\t/g, '  ').length;
      const type = ulm ? 'ul' : 'ol';
      let content = ulm ? ulm[2] : olm![3];

      // Task list checkbox prefix
      const tm = content.match(/^\[([ xX])\]\s+(.*)$/);
      let taskHtml = '';
      let liClass = '';
      if (tm) {
        const checked = tm[1].toLowerCase() === 'x';
        taskHtml = `<input type="checkbox" disabled${checked ? ' checked' : ''}> `;
        liClass = ' class="task-item"';
        content = tm[2];
      }

      // Close any lists that are deeper than this line's indent
      while (listStack.length && listStack[listStack.length - 1].indent > indent) {
        const top = listStack.pop()!;
        closeList(top);
        if (listStack.length) {
          out.push('</li>');
          listStack[listStack.length - 1].siblingOpen = false;
        }
      }
      // Same indent but different list type → close and reopen
      if (listStack.length &&
          listStack[listStack.length - 1].indent === indent &&
          listStack[listStack.length - 1].type !== type) {
        const top = listStack.pop()!;
        closeList(top);
      }
      // Open a new list if none at this indent
      if (!listStack.length || listStack[listStack.length - 1].indent < indent) {
        openList(type, indent);
      }

      // Close previous sibling <li> at this level before starting new one
      const top = listStack[listStack.length - 1];
      if (top.siblingOpen) out.push('</li>');
      if (type === 'ol') top.count++;

      out.push(`<li${liClass}>${taskHtml}${inlineFormat(content)}`);
      top.siblingOpen = true;
      continue;
    }

    // Blank line inside a list: treat as soft break — keep list open but
    // close the current item so the next sibling starts cleanly.
    if (!line.trim() && listStack.length) {
      out.push('');
      continue;
    }

    flushList();
    if (!line.trim()) { out.push(''); continue; }
    out.push(`<p>${inlineFormat(line)}</p>`);
  }
  flushList(); flushBQ(); flushTable();

  let html = out.join('\n');
  // Restore protected blocks
  // Loop until all placeholders are resolved. A placeholder created late
  // can wrap an earlier-created one (e.g. inline code `$y$` wraps the math
  // placeholder for $y$); a single forward pass would miss the inner. Also
  // use function replacement so `$$` / `$1` / `$&` in the replacement string
  // aren't interpreted (breaks `$$...$$` display math otherwise).
  for (let guard = 0; guard < 16 && html.includes('\x00BLOCK'); guard++) {
    let changed = false;
    protectedBlocks.forEach((block, idx) => {
      const tok = `\x00BLOCK${idx}\x00`;
      if (html.includes(tok)) {
        html = html.replace(tok, () => block);
        changed = true;
      }
    });
    if (!changed) break;
  }
  // Single sanitize chokepoint: every renderMarkdown caller (chat bubbles,
  // skill detail, KB viewer, agent workflow, streaming finals) gets XSS-safe
  // HTML. Runs after block restore so code/chart/math placeholders are intact.
  return html;
}
function buildTable(rows: string[]) {
  // rows[0] = header, rows[1] = separator (---|---), rows[2..] = data
  const parseCells = (row: string) =>
    row.replace(/^\||\|$/g, '').split('|').map(c => c.trim());

  if (rows.length < 2) {
    return rows.map(r => `<p>${inlineFormat(escapeHtml(r))}</p>`).join('\n');
  }

  const headerCells = parseCells(rows[0]);

  // Check if rows[1] is a separator line (all cells are dashes/colons)
  const sep = parseCells(rows[1]);
  const isSep = sep.every(c => /^:?-+:?$/.test(c));
  const dataStart = isSep ? 2 : 1;

  // Detect alignment from separator
  const aligns = isSep ? sep.map(c => {
    if (c.startsWith(':') && c.endsWith(':')) return 'center';
    if (c.endsWith(':')) return 'right';
    return 'left';
  }) : [];

  let html = '<table><thead><tr>';
  headerCells.forEach((cell, ci) => {
    const a = aligns[ci] ? ` style="text-align:${aligns[ci]}"` : '';
    html += `<th${a}>${inlineFormat(cell)}</th>`;
  });
  html += '</tr></thead><tbody>';

  for (let i = dataStart; i < rows.length; i++) {
    const cells = parseCells(rows[i]);
    html += '<tr>';
    cells.forEach((cell, ci) => {
      const a = aligns[ci] ? ` style="text-align:${aligns[ci]}"` : '';
      html += `<td${a}>${inlineFormat(cell)}</td>`;
    });
    html += '</tr>';
  }
  html += '</tbody></table>';
  return html;
}

// ── Chart bar renderer ──
function renderChartBar(data: unknown) {
  if (!Array.isArray(data) || !data.length) return '';
  const maxVal = Math.max(...data.map(d => d.value || 0), 1);
  let html = '<div class="chart-bar-container">';
  for (const item of data) {
    const pct = Math.round(((item.value || 0) / maxVal) * 100);
    const label = escapeHtml(item.label || '');
    const val = escapeHtml(item.value ?? '');
    const unit = escapeHtml(item.unit || '');
    html += `<div class="chart-bar-row">
      <div class="chart-bar-label">${label}</div>
      <div class="chart-bar-track"><div class="chart-bar-fill" style="width:${pct}%"></div></div>
      <div class="chart-bar-value">${val}${unit}</div>
    </div>`;
  }
  html += '</div>';
  return html;
}

const _VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv)(?:[?#].*)?$/i;
const _AUDIO_EXT_RE = /\.(mp3|wav|ogg|opus|m4a|aac|flac)(?:[?#].*)?$/i;
export function _isVideoSrc(src: string) {
  return _VIDEO_EXT_RE.test(String(src || ''));
}
export function _isAudioSrc(src: string) {
  return _AUDIO_EXT_RE.test(String(src || ''));
}

export function _chatMediaLocalPathFromUrl(src: string) {
  const raw = String(src || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'chat-media:' || u.hostname.toLowerCase() !== 'local') return '';
    const decoded = decodeURIComponent(u.pathname || '');
    if (/^\/[A-Za-z]:[\\/]/.test(decoded)) return decoded.slice(1);
    return decoded;
  } catch (_) {
    return '';
  }
}

function _markdownVideoOpenFloatingLabel() {
  return 'Fullscreen';
}

export function _markdownVideoHtml(src: string, label: string, title: string = '') {
  const t = title ? ` title="${escapeHtml(title)}"` : '';
  const localPath = _chatMediaLocalPathFromUrl(src);
  const openLabel = _markdownVideoOpenFloatingLabel();
  const openButton = localPath
    ? `<button type="button" class="chat-md-video-float" data-chat-md-video-open="1" data-video-src="${escapeHtml(src)}" aria-label="${escapeHtml(openLabel)}" title="${escapeHtml(openLabel)}">${documentIcon('maximize', 'ui-icon chat-md-video-float-svg')}</button>`
    : '';
  return `<span class="chat-md-video-shell" data-chat-video-playback-surface="markdown_bubble"><video class="chat-md-video" width="640" height="360" controls controlslist="nodownload nofullscreen noremoteplayback" disablepictureinpicture disableremoteplayback playsinline preload="metadata" src="${escapeHtml(src)}"${t} aria-label="${escapeHtml(label || 'video')}" data-monitor-resource="chat-markdown-video"></video>${openButton}</span>`;
}

export function _markdownMediaLabel(src: string, label: string, fallback: string) {
  const explicit = String(label || '').trim();
  if (explicit) return explicit;
  const clean = String(src || '').split(/[?#]/)[0];
  const base = clean.split('/').filter(Boolean).pop() || '';
  try { return decodeURIComponent(base) || fallback; }
  catch (_) { return base || fallback; }
}

function _markdownAudioIconHtml() {
  return '<svg class="chat-file-kind-icon is-audio" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V6l9-2v12"></path><circle cx="6.5" cy="18" r="2.5"></circle><circle cx="15.5" cy="16" r="2.5"></circle></svg>';
}

export function _markdownAudioHtml(src: string, label: string, title: string = '') {
  const t = title ? ` title="${escapeHtml(title)}"` : '';
  const name = _markdownMediaLabel(src, label, 'audio');
  return `<span class="chat-md-audio-card"${t} role="group" aria-label="${escapeHtml(name)}">
    <span class="chat-md-audio-icon">${_markdownAudioIconHtml()}</span>
    <span class="chat-md-audio-name">${escapeHtml(name)}</span>
    <audio class="chat-md-audio" controls controlslist="nodownload noremoteplayback" preload="metadata" src="${escapeHtml(src)}" aria-label="${escapeHtml(name)}" data-monitor-resource="chat-markdown-audio"></audio>
  </span>`;
}

export function _markdownImageHtml(src: string, alt: string, title: string = '') {
  const t = title ? ` title="${escapeHtml(title)}"` : '';
  return `<span class="chat-image-shell chat-md-img-shell is-loading"><img class="chat-md-img" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${t} data-monitor-resource="chat-markdown-image"></span>`;
}
const _CHAT_VIDEO_NATIVE_CONTROLS_GUARD_PX = 48;

// Chromium retargets clicks from the closed native media-controls shadow DOM
// to the <video> element. Keep the bottom control strip native so seeking,
// volume, and play-button clicks are not turned into a second surface toggle.
export function _chatVideoNativeControlsHit(clientY: number, rectTop: number, rectBottom: number) {
  const y = Number(clientY);
  const top = Number(rectTop);
  const bottom = Number(rectBottom);
  if (!Number.isFinite(y) || !Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= top) return false;
  const guard = Math.min(_CHAT_VIDEO_NATIVE_CONTROLS_GUARD_PX, bottom - top);
  return y >= bottom - guard && y <= bottom;
}
const _URL_NON_TERMINATOR =
  '\u4e00-\u9fff' +   // CJK Unified Ideographs
  '\u3000-\u303f' +   // CJK Symbols and Punctuation
  '\uff00-\uffef' +   // Halfwidth and Fullwidth Forms (incl. fullwidth ASCII punct)
  '\u3040-\u309f' +   // Hiragana
  '\u30a0-\u30ff' +   // Katakana
  '\uac00-\ud7af';    // Hangul Syllables

// Bare URL autolink. Negative lookbehind keeps us out of:
//   1) URLs already inside an HTML attr (preceded by `"` / `'` / `=`) from
//      earlier phases (markdown links / image src / `<url>` autolinks) —
//      must NOT double-wrap;
//   2) mid-string positions (preceded by URL-internal chars) that look
//      like the tail of a longer URL.
// Termination set excludes ASCII URL-incompatible chars + the CJK ranges
// so the URL ends at the first non-URL boundary.
export const _BARE_URL_RE = new RegExp(
  '(?<![a-zA-Z0-9._\\-:/?=&#%+"\'>])' +
  '(https?:\\/\\/[^\\s<>"\'`)\\]' + _URL_NON_TERMINATOR + ']+)',
  'g'
);

const _BARE_EMAIL_RE = new RegExp(
  '(?<![a-zA-Z0-9._\\-:/?=&#%+"\'>])' +
  '([\\w.+-]+@[\\w.-]+\\.[A-Za-z]{2,})',
  'g'
);

// Replace bare http(s) URLs with `<a>` tags. Trailing ASCII sentence punct
// (`.,;:!?)`) is trimmed off the link and emitted as plain text after it,
// so "see https://x.com." renders with the period outside the link.
export function _linkifyBareUrls(text: string) {
  return text.replace(_BARE_URL_RE, (_, url) => {
    const trail = (url.match(/[.,;:!?)]+$/) || [''])[0];
    const clean = trail ? url.slice(0, -trail.length) : url;
    return `<a href="${clean}" target="_blank" rel="noopener">${clean}</a>${trail}`;
  });
}

export function _linkifyBareEmails(text: string) {
  return text.replace(_BARE_EMAIL_RE, (_, email) => `<a href="mailto:${email}">${email}</a>`);
}

export function inlineFormat(text: string) {
  // Phase 1: media + markdown links + `<url>` / `<email>` autolinks + emphasis.
  const phase1 = text
    // Media: ![alt](src) — dispatch to <video> when src looks like a video
    // file, else <img>. Must run before link syntax.
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
      (_, alt, src, title) => {
        if (_isVideoSrc(src)) {
          // `preload=metadata` so listings don't auto-fetch the whole file;
          // controls visible so user can play/seek.
          return _markdownVideoHtml(src, alt, title);
        }
        if (_isAudioSrc(src)) return _markdownAudioHtml(src, alt, title);
        return _markdownImageHtml(src, alt, title);
      })
    // Markdown links: [text](url "title")
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
      (_, txt, url, title) => {
        if (_isVideoSrc(url)) return _markdownVideoHtml(url, txt, title);
        if (_isAudioSrc(url)) return _markdownAudioHtml(url, txt, title);
        // href: scheme-checked + escaped (blocks javascript:/data: and quote
        // breakout). text stays raw so nested image/emphasis still render;
        // DOMPurify scrubs any raw HTML in the text at the output layer.
        const href = _safeHref(url);
        if (!href) return txt;
        const target = href.charAt(0) === '#' ? '' : ' target="_blank" rel="noopener"';
        return `<a href="${escapeHtml(href)}"${target}${title ? ` title="${escapeHtml(title)}"` : ''}>${txt}</a>`;
      })
    // <url> and <email> autolinks
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g,
      (_, u) => `<a href="${escapeHtml(u)}" target="_blank" rel="noopener">${escapeHtml(u)}</a>`)
    .replace(/<([\w.+-]+@[\w.-]+\.[A-Za-z]{2,})>/g,
      (_, e) => `<a href="mailto:${e}">${e}</a>`)
    // Emphasis
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // Phase 2: bare URL + bare email autolinks. Split out so set-A
  // (real URLs in CJK / ASCII contexts must end at the right boundary) and
  // set-B (URLs inside attrs / already-wrapped links must not be re-wrapped)
  // are pinned by `test/renderer/utils-autolink.test.ts`.
  return _linkifyBareEmails(_linkifyBareUrls(phase1));
}
