// ─── Avatar (icon + color) for AI actors ─────────────────────────────────
//
// The avatar catalog (agent icons + colors + commander default) is a
// per-platform runtime resource fetched through `avatars.getCatalog` at
// startup and cached locally. Every render helper reads the cache —
// **no SVG or hex is hardcoded in the renderer**.
//
// Default fallback: when an agent has no usable icon, use `bot`; derive only
// its color from `agent_id`. The same agent_id gets the same color everywhere.
//
// Rendering goes through renderAvatarHtml(...). The DOM and
// .avatar-circle CSS are shared, so cards, detail pages, chat rows,
// and the settings page all use the same helper.

let AVATAR_ICONS = [];
let AVATAR_COLORS = [];
let COMMANDER_DEFAULT = { icon: 'crown', color: 'gold' }; // fallback, overwritten once the IPC fetch lands
const LEGACY_AVATAR_COLOR_STRIDE = 15;

let _avatarCatalogReady = false;
let _avatarCatalogPromise = null;

/** Fetch and cache the catalog before rendering. Returns whether it is ready. */
async function initAvatarCatalog() {
  if (_avatarCatalogReady) return true;
  if (_avatarCatalogPromise) return _avatarCatalogPromise;
  _avatarCatalogPromise = (async () => {
    try {
      const res = await window.cogseed.invoke('avatars.getCatalog');
      const cat = res?.catalog;
      if (cat && Array.isArray(cat.icons) && cat.icons.length && Array.isArray(cat.colors) && cat.colors.length) {
        AVATAR_ICONS = cat.icons;
        AVATAR_COLORS = cat.colors;
        if (cat.commander_default && cat.commander_default.icon && cat.commander_default.color) {
          COMMANDER_DEFAULT = { icon: cat.commander_default.icon, color: cat.commander_default.color };
        }
        _avatarCatalogReady = true;
        // A later picker retry can also recover pages whose boot read failed.
        window.dispatchEvent?.(new Event('avatar-catalog-ready'));
      }
    } catch (_) {
      // Leave the catalog empty so a subsequent request can try again.
    }
    return _avatarCatalogReady;
  })();
  try {
    return await _avatarCatalogPromise;
  } finally {
    _avatarCatalogPromise = null;
  }
}

function _isCommanderCombo(icon, color) {
  return icon === COMMANDER_DEFAULT.icon || color === COMMANDER_DEFAULT.color;
}

/** External selectors share the catalog's runtime identity mapping with Main. */
function externalAvatarIcon(cli) {
  return AVATAR_ICONS.find(icon => icon.external_cli === cli)?.id;
}

// Simple djb2 hash — sufficient to spread agent_id across the
// non-commander icon / color pools.
function _hash(str) {
  let h = 5381;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) + s.charCodeAt(i);
  return h >>> 0;
}

/** Resolve the unified generic icon plus a stable color from a seed.
 *  Missing/unknown agent icons must not turn into a random role icon; `bot`
 *  is the single fallback. Keep the historical icon-count stride for colors so
 *  existing seed-derived colors do not change after catalog additions. */
function avatarFromSeed(seed) {
  const colors = AVATAR_COLORS.filter((c) => c.id !== COMMANDER_DEFAULT.color);
  const fallbackIcon = AVATAR_ICONS.find((i) => i.id === 'bot');
  if (!fallbackIcon || !colors.length) return { icon: '', color: '' };
  const h = _hash(seed);
  return {
    icon: fallbackIcon.id,
    color: colors[Math.floor(h / LEGACY_AVATAR_COLOR_STRIDE) % colors.length].id,
  };
}

/** Resolve any (iconId, colorId) to renderable visual data. Unknown or missing
 *  icons use the generic `bot`; unknown or missing colors remain stable by
 *  fallbackSeed. */
function resolveAvatar(iconId, colorId, fallbackSeed) {
  let resolvedIcon = AVATAR_ICONS.find((i) => i.id === iconId);
  let resolvedColor = AVATAR_COLORS.find((c) => c.id === colorId);
  if (!resolvedIcon || !resolvedColor) {
    const fb = avatarFromSeed(fallbackSeed || 'default');
    if (!resolvedIcon) resolvedIcon = AVATAR_ICONS.find((i) => i.id === fb.icon);
    if (!resolvedColor) resolvedColor = AVATAR_COLORS.find((c) => c.id === fb.color);
  }
  if (!resolvedIcon || !resolvedColor) {
    // catalog hasn't been fetched yet (edge case) — return an empty
    // shell so the render layer at least doesn't crash.
    return { icon: '', color: '', iconSvg: '', iconImage: '', bg: '#e5e7eb', fg: '#475569' };
  }
  return {
    icon: resolvedIcon.id,
    color: resolvedColor.id,
    iconSvg: resolvedIcon.svg,
    iconImage: resolvedIcon.imageUrl || '',
    bg: resolvedColor.bg,
    fg: resolvedColor.fg,
  };
}

/** Swap the visual data of an existing .avatar-circle element in
 *  place, without replacing the node (keeps click listeners). */
function applyAvatarToElement(el, iconId, colorId, seed) {
  if (!el) return;
  const a = resolveAvatar(iconId, colorId, seed || '');
  el.style.setProperty('--avatar-bg', a.bg);
  el.style.setProperty('--avatar-fg', a.fg);
  const sizeMatch = el.style.width && el.style.width.match(/(\d+)/);
  const sizePx = sizeMatch ? parseInt(sizeMatch[1], 10) : 28;
  const innerSize = Math.round(sizePx * 0.55);
  // 图片图标（品牌 logo 等）占满整个头像圆：原图常带透明留白，缩小后图形过小
  const imgSize = a.iconImage ? sizePx : innerSize;
  el.innerHTML = a.iconImage
    ? `<img class="avatar-img" src="${a.iconImage}" width="${imgSize}" height="${imgSize}" alt="" draggable="false" />`
    : a.iconSvg
      ? a.iconSvg.replace('<svg ', `<svg width="${innerSize}" height="${innerSize}" `)
      : '';
}

/** Generate an avatar HTML fragment. Used by cards, the detail view,
 *  chat rows, and the settings page.
 *  opts: { size=28, seed='', clickable=false, extraClass='', dataAttrs={}, letter='' }
 *  `resolveImage` resolves bundled asset URLs when the caller has a different document root.
 *  `letter` is a fallback for glyph-only identities; product images always win. */
function renderAvatarHtml(iconId, colorId, opts = {}) {
  const a = resolveAvatar(iconId, colorId, opts.seed || '');
  const image = a.iconImage && opts.resolveImage ? opts.resolveImage(a.iconImage) : a.iconImage;
  const size = opts.size || 28;
  const cls = ['avatar-circle'];
  if (opts.clickable) cls.push('is-clickable');
  if (opts.extraClass) cls.push(opts.extraClass);
  const data = Object.entries(opts.dataAttrs || {})
    .map(([k, v]) => `data-${k}="${String(v).replace(/"/g, '&quot;')}"`)
    .join(' ');
  const innerSize = Math.round(size * 0.55);
  // 图片图标占满整个头像圆(原图自带透明留白)
  const imgSize = image ? size : innerSize;
  let inner;
  if (opts.letter && !image) {
    // 字母头像：名称前两字母，字号随头像尺寸缩放
    const fontSize = Math.round(size * 0.42);
    inner = `<span class="avatar-letter" style="font-size:${fontSize}px;line-height:1">${String(opts.letter).slice(0, 2)}</span>`;
  } else {
    inner = image
      ? `<img class="avatar-img" src="${image}" width="${imgSize}" height="${imgSize}" alt="" draggable="false" />`
      : a.iconSvg
        ? a.iconSvg.replace('<svg ', `<svg width="${innerSize}" height="${innerSize}" `)
        : '';
  }
  return `<span class="${cls.join(' ')}" style="--avatar-bg:${a.bg};--avatar-fg:${a.fg};width:${size}px;height:${size}px" ${data}>${inner}</span>`;
}

/** Shared image-bearing action. Button behavior and accessible name stay with
 * uiButton; this seam owns only avatar content and optional visual label hiding. */
function renderAvatarButtonHtml(iconId, colorId, opts = {}) {
  const button = opts.button || {};
  const html = uiButton({ ...button,
    className: [button.className, 'avatar-button', opts.portraitOnly ? 'avatar-button--portrait-only' : ''].filter(Boolean).join(' '),
  });
  return html.replace('<span class="ui-button__label">',
    renderAvatarHtml(iconId, colorId, { size: opts.avatarSize || 32, seed: opts.seed || '', resolveImage: opts.resolveImage })
      + '<span class="ui-button__label">');
}

// Keep the existing classic globals and a small explicit bridge for the local
// candidate bundle, where top-level functions have module scope.
if (typeof window !== 'undefined') {
  window.cogseedAvatarRenderer = {
    initAvatarCatalog, renderAvatarHtml, renderAvatarButtonHtml, externalAvatarIcon,
    getCatalog: () => ({ icons: AVATAR_ICONS, colors: AVATAR_COLORS, commander: COMMANDER_DEFAULT }),
  };
}
