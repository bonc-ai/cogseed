// ─── Avatar picker (combined icon + color popover) ───────────────────────
//
// Single popover containing two rows: icon grid + color grid. Each
// selection fires the callback and the UI updates immediately to
// reflect the new combination. Reuses `window.positionPickerPopover`
// for layout (the same helper agent/skill/agent picker uses), so the
// visual style stays consistent.
//
// Entry: openAvatarPicker(anchorEl, current, opts, onChange)
//   anchorEl:  the anchor element used for positioning.
//   current:   { icon, color }, used to highlight the current pick.
//   opts:
//     allowCommanderCombo: false — when true, the commander-only crown icon
//                                  is not filtered out. Colors are shared by
//                                  commander and regular agents.
//     hideIcons: false           — when true, only the color row is
//                                  rendered (legacy / constrained callers).
//     colorLabelKey: ''          — optional i18n key for the color row label.
//   onChange:  ({ icon, color }) => void, fires on every selection.

let _avatarPickerEl = null;
let _avatarPickerCurrent = null;
let _avatarPickerOpts = null;
let _avatarPickerOnChange = null;
let _avatarPickerOutsideBound = false;

function _ensureAvatarPickerDom() {
  if (_avatarPickerEl?.isConnected) return _avatarPickerEl;
  const el = document.createElement('div');
  el.id = 'avatar-picker';
  el.className = 'avatar-picker';
  el.style.display = 'none';
  el.hidden = true;
  el.innerHTML = `
    <div class="avatar-picker-section" data-role="icon-section">
      <div class="avatar-picker-label" data-i18n="avatar.icon_label">Icon</div>
      <div class="avatar-picker-grid" data-role="icon-grid"></div>
    </div>
    <div class="avatar-picker-section" data-role="color-section">
      <div class="avatar-picker-label" data-role="color-label" data-i18n="avatar.color_label">Color</div>
      <div class="avatar-picker-grid" data-role="color-grid"></div>
    </div>
  `;
  document.body.appendChild(el);
  _avatarPickerEl = el;
  if (!_avatarPickerOutsideBound) {
    _avatarPickerOutsideBound = true;
    document.addEventListener('click', (e) => {
      if (!_avatarPickerEl || _avatarPickerEl.hidden || _avatarPickerEl.style.display === 'none') return;
      if (_avatarPickerEl.contains(e.target)) return;
      // Don't close if click landed on the anchor that opened us — anchor's
      // own click handler is in charge of toggling closed.
      const anchor = _avatarPickerEl._anchor;
      if (anchor && anchor.contains(e.target)) return;
      closeAvatarPicker();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (_avatarPickerEl && !_avatarPickerEl.hidden && _avatarPickerEl.style.display !== 'none') {
        closeAvatarPicker(true);
        e.preventDefault();
      }
    });
    window.addEventListener('scroll', (event) => {
      if (!_avatarPickerEl?.contains(event.target)) closeAvatarPicker();
    }, true);
    window.addEventListener('resize', () => closeAvatarPicker());
  }
  if (typeof applyDomI18n === 'function') applyDomI18n(el);
  return el;
}

function _renderAvatarPicker() {
  const el = _ensureAvatarPickerDom();
  const allowCommander = !!(_avatarPickerOpts && _avatarPickerOpts.allowCommanderCombo);
  const hideIcons = !!(_avatarPickerOpts && _avatarPickerOpts.hideIcons);
  const iconSection = el.querySelector('[data-role="icon-section"]');
  const iconGrid = el.querySelector('[data-role="icon-grid"]');
  const colorLabel = el.querySelector('[data-role="color-label"]');
  const colorGrid = el.querySelector('[data-role="color-grid"]');
  const focusedIcon = el.contains(document.activeElement) ? document.activeElement?.dataset.icon : null;
  const focusedColor = el.contains(document.activeElement) ? document.activeElement?.dataset.color : null;
  const cur = _avatarPickerCurrent || { icon: '', color: '' };

  if (iconSection) iconSection.style.display = hideIcons ? 'none' : '';

  // Classic scripts share global lexical bindings. Bundled pages load each
  // script in its own scope and must read the same live catalog explicitly.
  const { getCatalog, renderAvatarButtonHtml } = window.cogseedAvatarRenderer;
  const { icons: catalogIcons, colors, commander } = getCatalog();
  const portraits = catalogIcons.filter(i => i.assistant_portrait);
  const icons = portraits.length && !allowCommander ? portraits
    : catalogIcons.filter((i) => allowCommander || i.id !== commander.icon);
  const imageSelected = !!catalogIcons.find(i => i.id === cur.icon)?.assistant_portrait;
  el.querySelector('[data-role="color-section"]').hidden = !hideIcons && imageSelected;

  // i18n.t returns the raw key if no entry exists in either locale, so fall
  // back to the JSON-side English `label` for forward compatibility when a
  // new icon/color is added to avatars.json without a matching locale key.
  const _avatarLabel = (key, fallback) => {
    const r = _avatarPickerOpts?.translate ? _avatarPickerOpts.translate(key) : t(key);
    return r === key ? fallback : r;
  };
  const iconLabel = iconSection?.querySelector('.avatar-picker-label');
  if (iconLabel) iconLabel.textContent = _avatarLabel('avatar.icon_label', 'Avatar');
  if (colorLabel) {
    const key = _avatarPickerOpts?.colorLabelKey || 'avatar.color_label';
    colorLabel.textContent = _avatarLabel(key, _avatarPickerOpts?.colorLabel || 'Color');
  }

  iconGrid.innerHTML = icons.map((i) => {
    const active = i.id === cur.icon ? ' is-active' : '';
    const label = _avatarLabel('avatar.icon.' + i.id, i.label);
    return renderAvatarButtonHtml(i.id, cur.color || 'mint', {
      portraitOnly: true, avatarSize: 48, resolveImage: _avatarPickerOpts?.resolveImage,
      button: { label, role: 'ghost', size: 'sm',
        className: `avatar-picker-cell avatar-picker-icon-cell${active}`,
        attrs: { 'data-icon': i.id, title: label, 'aria-pressed': String(i.id === cur.icon) } },
    });
  }).join('');

  colorGrid.innerHTML = colors.map((c) => {
    const active = c.id === cur.color ? ' is-active' : '';
    const label = _avatarLabel('avatar.color.' + c.id, c.label);
    return uiButton({ label, role: 'ghost', size: 'sm',
      className: `avatar-picker-cell avatar-picker-color-cell avatar-button--portrait-only${active}`,
      attrs: { 'data-color': c.id, title: label, 'aria-pressed': String(c.id === cur.color) },
    });
  }).join('');

  iconGrid.querySelectorAll('[data-icon]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      btn.focus();
      _avatarPickerCurrent = { ..._avatarPickerCurrent, icon: btn.dataset.icon };
      _renderAvatarPicker();
      _avatarPickerOnChange?.({ ..._avatarPickerCurrent });
    });
  });
  colorGrid.querySelectorAll('[data-color]').forEach((btn) => {
    const color = colors.find(c => c.id === btn.dataset.color);
    btn.style.background = color.bg;
    btn.style.color = color.fg;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      btn.focus();
      _avatarPickerCurrent = { ..._avatarPickerCurrent, color: btn.dataset.color };
      _renderAvatarPicker();
      _avatarPickerOnChange?.({ ..._avatarPickerCurrent });
    });
  });
  if (focusedIcon) Array.from(iconGrid.querySelectorAll('[data-icon]'))
    .find(btn => btn.dataset.icon === focusedIcon)?.focus();
  if (focusedColor) Array.from(colorGrid.querySelectorAll('[data-color]'))
    .find(btn => btn.dataset.color === focusedColor)?.focus();
}

function openAvatarPicker(anchorEl, current, opts, onChange) {
  if (!anchorEl) return;
  _avatarPickerCurrent = { icon: current?.icon || '', color: current?.color || '' };
  _avatarPickerOpts = opts || {};
  _avatarPickerOnChange = typeof onChange === 'function' ? onChange : null;
  const el = _ensureAvatarPickerDom();
  const dialog = anchorEl.closest('[role="dialog"]');
  (dialog || document.body).appendChild(el);
  el.hidden = false;
  el.toggleAttribute('data-ui-modal-popover', !!dialog);
  el.dataset.open = 'true';
  if (anchorEl.id) el.dataset.triggerId = anchorEl.id;
  el._anchor = anchorEl;
  _renderAvatarPicker();
  if (typeof window.positionPickerPopover === 'function') {
    window.positionPickerPopover(el, anchorEl);
  } else {
    const rect = anchorEl.getBoundingClientRect();
    el.style.display = 'flex';
    const margin = 12;
    const width = el.getBoundingClientRect().width;
    const left = Math.min(
      Math.max(rect.left, margin),
      Math.max(margin, window.innerWidth - width - margin),
    );
    el.style.left = left + 'px';
    const height = el.getBoundingClientRect().height;
    const below = rect.bottom + 8;
    const above = rect.top - height - 8;
    const top = below + height <= window.innerHeight - margin ? below
      : above >= margin ? above : window.innerHeight - height - margin;
    el.style.top = Math.max(margin, top) + 'px';
  }
  const choice = _avatarPickerOpts.hideIcons ? '[data-color]' : '[data-icon]';
  (el.querySelector(choice + '[aria-pressed="true"]') || el.querySelector(choice))?.focus();
}

function closeAvatarPicker(returnFocus = false) {
  const anchor = _avatarPickerEl?._anchor;
  if (_avatarPickerEl) {
    _avatarPickerEl.style.display = 'none';
    _avatarPickerEl.hidden = true;
    _avatarPickerEl.dataset.open = 'false';
    _avatarPickerEl._anchor = null;
  }
  _avatarPickerOnChange = null;
  _avatarPickerCurrent = null;
  _avatarPickerOpts = null;
  if (returnFocus && anchor?.isConnected) anchor.focus();
}

function isAvatarPickerOpenFor(anchorEl) {
  return !!(_avatarPickerEl
    && !_avatarPickerEl.hidden
    && _avatarPickerEl.style.display !== 'none'
    && _avatarPickerEl._anchor === anchorEl);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.cogseedAvatarPicker = { openAvatarPicker, closeAvatarPicker, isAvatarPickerOpenFor,
    refresh: () => { if (_avatarPickerEl && !_avatarPickerEl.hidden) _renderAvatarPicker(); },
  };
  window.addEventListener('i18n-change', () => {
    if (!_avatarPickerEl) return;
    if (typeof applyDomI18n === 'function') applyDomI18n(_avatarPickerEl);
    if (_avatarPickerEl.style.display !== 'none') _renderAvatarPicker();
  });
}
