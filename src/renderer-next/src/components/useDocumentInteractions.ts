import { useEffect } from 'react';
import type { useI18n } from '../i18n';
import { hasDroppedFiles } from '../utils/fileDrop';
import { _safeHref, _chatVideoNativeControlsHit } from './markdown';
import { documentIcon } from './documentControls';

export function useDocumentInteractions(t: ReturnType<typeof useI18n>['t']) {
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    function media(event: Event) {
      const node = event.target;
      if (!(node instanceof HTMLElement)) return;
      const failed = event.type === 'error';
      const video = node.matches('video.chat-md-video');
      if (!video && !node.matches('img.chat-md-img,img.chat-msg-attach-thumb')) return;
      const shell = node.closest('.chat-image-shell');
      if (failed && !node.matches('.chat-msg-attach-thumb')) {
        const label = video ? t('chat.video_missing_placeholder', 'Video missing') : t('chat.image_missing_placeholder', 'Image missing');
        const alt = node.getAttribute(video ? 'aria-label' : 'alt');
        const chip = document.createElement('span');
        chip.className = video ? 'chat-md-video-missing' : 'chat-md-img-missing';
        chip.setAttribute('role', 'img');
        chip.title = alt ? label + ': ' + alt : label;
        chip.setAttribute('aria-label', chip.title);
        const icon = document.createElement('span');
        icon.className = chip.className + '-icon';
        icon.innerHTML = documentIcon(video ? 'play-triangle' : 'image', 'ui-icon ' + chip.className + '-svg');
        const text = document.createElement('span');
        text.className = chip.className + '-text';
        text.textContent = label;
        chip.append(icon, text);
        (shell ?? node).replaceWith(chip);
        chip.dispatchEvent(new CustomEvent('chat-image-settled', { bubbles: true }));
      } else if (!video) {
        shell?.classList.remove('is-loading');
        shell?.classList.toggle('is-error', failed);
        shell?.classList.toggle('is-loaded', !failed);
        node.dispatchEvent(new CustomEvent('chat-image-settled', { bubbles: true }));
      }
    }
    document.addEventListener('load', media, { capture: true, signal });
    document.addEventListener('error', media, { capture: true, signal });
    document.addEventListener('click', event => {
      if (!(event.target instanceof Element)) return;
      const surface = event.target.closest('[data-chat-video-playback-surface]');
      const video = surface?.querySelector('video');
      if (!video) return;
      if (event.target.closest('[data-chat-md-video-open]')) {
        event.preventDefault();
        void video.requestFullscreen().catch(() => undefined);
        return;
      }
      if (event.target.closest('a,button,input,select,textarea,label,[role=button],[contenteditable=true]')) return;
      const bounds = video.getBoundingClientRect();
      if (event.target === video && video.controls && _chatVideoNativeControlsHit(event.clientY, bounds.top, bounds.bottom)) return;
      event.preventDefault();
      event.stopPropagation();
      if (video.paused || video.ended) void video.play().catch(() => undefined);
      else video.pause();
    }, { capture: true, signal });
    document.addEventListener('click', event => {
      if (!(event.target instanceof Element)) return;
      const link = event.target.closest('a[href]');
      if (!link) return;
      event.preventDefault();
      const href = _safeHref(link.getAttribute('href') ?? '');
      if (!href) return;
      if (href.startsWith('#')) {
        try {
          const id = decodeURIComponent(href.slice(1));
          if (id) (document.getElementById(id) ?? document.getElementsByName(id)[0])?.scrollIntoView({ block: 'start' });
        } catch { /* malformed fragment */ }
        return;
      }
      void window.cogseed?.invoke('auth.openExternal', { url: href }).catch(() => undefined);
    }, { signal });
    function preventUnhandledFileDrop(event: DragEvent) {
      if (event.defaultPrevented || !hasDroppedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.type === 'dragover' && event.dataTransfer) {
        event.dataTransfer.dropEffect = 'none';
      }
    }
    document.addEventListener('dragover', preventUnhandledFileDrop, { signal });
    document.addEventListener('drop', preventUnhandledFileDrop, { signal });
    return () => controller.abort();
  }, [t]);
}
