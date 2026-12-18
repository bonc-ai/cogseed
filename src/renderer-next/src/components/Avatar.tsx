import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties, type RefObject } from 'react';
import { z } from 'zod';
import '../../../renderer/avatar.css';
import { invokeContract } from '../api/bridge';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Button } from './SharedFormControls';

type Identity = { agent_id: string; icon?: string; color?: string; runtime?: unknown };
export type Portrait = { icon: string; color: string };

export function externalIdentity(identity: Identity) {
  const runtime = identity.runtime as { kind?: string } | undefined;
  return runtime?.kind === 'cli' || runtime?.kind === 'p3394-gateway';
}

const resources = import.meta.glob<string>([
  '../../../resources/avatars/**/*.webp',
  '../../../resources/icons/logo.png',
], { eager: true, query: '?url', import: 'default' });
export const brandAvatar = resources['../../../resources/icons/logo.png'];

const catalogSchema = z.object({
  icons: z.array(z.object({
    id: z.string(), label: z.string(), svg: z.string().optional(), imageUrl: z.string().optional(),
    assistant_portrait: z.boolean().optional(), external_cli: z.string().optional(),
  })).min(1),
  colors: z.array(z.object({ id: z.string(), bg: z.string(), fg: z.string(), label: z.string() })).min(1),
  commander_default: z.object({ icon: z.string(), color: z.string() }).optional(),
});
type Catalog = z.output<typeof catalogSchema>;
let catalog: Catalog | undefined;
let request: Promise<boolean> | undefined;
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

// Catalog data is a platform resource. No user identity or selected portrait is cached here.
export function loadAvatarCatalog(): Promise<boolean> {
  if (catalog) return Promise.resolve(true);
  request ??= invokeContract({ channel: 'avatars.getCatalog', result: z.object({ catalog: catalogSchema }) }, undefined)
    .then(result => {
      catalog = result.catalog;
      listeners.forEach(notify => notify());
      return true;
    }).catch(() => false).finally(() => { request = undefined; });
  return request;
}

export function useAvatarCatalog() {
  const ready = useSyncExternalStore(subscribe, () => Boolean(catalog));
  useEffect(() => { void loadAvatarCatalog(); }, []);
  return ready;
}

function fallbackColor(seed: string, source: Catalog) {
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) hash = (hash << 5) + hash + seed.charCodeAt(i);
  const colors = source.colors.filter(row => row.id !== (source.commander_default?.color ?? 'gold'));
  // Keep the historical stride when the portrait pool grows.
  return colors[Math.floor((hash >>> 0) / 15) % colors.length];
}

export function portraitAvailable(id: string) {
  const path = catalog?.icons.find(row => row.id === id)?.imageUrl;
  return Boolean(path && resources[`../../${path}`]);
}

export function PortraitImage({ icon, color, seed = 'default', size }: {
  icon?: string; color?: string; seed?: string; size: number;
}) {
  const art = catalog?.icons.find(item => item.id === icon) ?? catalog?.icons.find(item => item.id === 'bot');
  const paint = catalog?.colors.find(item => item.id === color) ?? (catalog && fallbackColor(seed, catalog));
  const style = { '--avatar-bg': paint?.bg, '--avatar-fg': paint?.fg, width: size, height: size } as CSSProperties;
  const image = art?.imageUrl && resources[`../../${art.imageUrl}`];
  // Keep historical SVGs in image context, outside the application DOM.
  const vector = art?.svg?.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')
    .replaceAll('currentColor', paint?.fg ?? 'currentColor');
  const innerSize = Math.round(size * 0.55);
  return <span className="avatar-circle" style={style} aria-hidden="true">
    {image ? <img className="avatar-img" src={image} width={size} height={size} alt="" draggable={false} />
      : vector ? <img src={'data:image/svg+xml,' + encodeURIComponent(vector)} width={innerSize} height={innerSize}
        alt="" draggable={false} /> : <Icon name="bot" />}
  </span>;
}

export function Avatar({ identity, size, catalogLoaded }: { identity: Identity; size: number; catalogLoaded: boolean }) {
  const cli = (identity.runtime as { cli?: string } | undefined)?.cli;
  const icon = externalIdentity(identity) && cli
    ? catalog?.icons.find(row => row.external_cli === cli)?.id ?? identity.icon : identity.icon;
  return catalogLoaded
    ? <span className="bot-avatar" aria-hidden="true">
      <PortraitImage icon={icon} color={identity.color} seed={identity.agent_id} size={size} />
    </span>
    : <span className="bot-avatar bot-avatar--fallback" aria-hidden="true" style={{ width: size, height: size }}>
      <Icon name="bot" />
    </span>;
}

export function AvatarPicker({ t, anchor, open, portrait, onChange, onDismiss }: {
  t: ReturnType<typeof useI18n>['t']; anchor: RefObject<HTMLButtonElement | null>; open: boolean;
  portrait: Portrait; onChange: (portrait: Portrait) => void; onDismiss: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const picker = host.current;
    const trigger = anchor.current;
    if (!open || !picker || !trigger) return;
    const place = () => {
      const box = trigger.getBoundingClientRect();
      const { width, height } = picker.getBoundingClientRect();
      const below = box.bottom + 8;
      const above = box.top - height - 8;
      const top = below + height <= innerHeight - 12 ? below : above >= 12 ? above : innerHeight - height - 12;
      picker.style.left = Math.max(12, Math.min(box.left, innerWidth - width - 12)) + 'px';
      picker.style.top = Math.max(12, top) + 'px';
    };
    place();
    (picker.querySelector<HTMLButtonElement>('[aria-pressed=true]') ?? picker.querySelector('button'))?.focus();
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !picker.contains(event.target) && !trigger.contains(event.target)) onDismiss();
    };
    window.addEventListener('resize', place);
    document.addEventListener('click', outside, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('click', outside, true);
    };
  }, [open, anchor, onDismiss]);
  const portraits = catalog?.icons.filter(row => row.assistant_portrait) ?? [];
  const list = portraits.length ? portraits : catalog?.icons.filter(row => row.id !== catalog?.commander_default?.icon);
  return <div ref={host} className="avatar-picker" id="avatar-picker" hidden={!open} data-ui-modal-popover="" data-open={open}>
    <div className="avatar-picker-section" data-role="icon-section">
      <div className="avatar-picker-label">{t('avatar.icon_label', 'Avatar')}</div>
      <div className="avatar-picker-grid" data-role="icon-grid">
        {list?.map(item => {
          const label = t('avatar.icon.' + item.id, item.label);
          const active = item.id === portrait.icon;
          return <Button key={item.id} label={label} size="sm" role="ghost" pressed={active}
            leading={<PortraitImage icon={item.id} color={portrait.color} size={48} />}
            className={'avatar-button avatar-button--portrait-only avatar-picker-cell avatar-picker-icon-cell' + (active ? ' is-active' : '')}
            attrs={{ title: label, 'data-icon': item.id }} onClick={() => onChange({ ...portrait, icon: item.id })} />;
        })}
      </div>
    </div>
    <div className="avatar-picker-section" data-role="color-section" hidden={portraits.some(row => row.id === portrait.icon)}>
      <div className="avatar-picker-label">{t('avatar.color_label', 'Color')}</div>
      <div className="avatar-picker-grid" data-role="color-grid">
        {catalog?.colors.map(item => <Button key={item.id} role="ghost" size="sm" label={t('avatar.color.' + item.id, item.label)}
          className={'avatar-picker-cell avatar-picker-color-cell avatar-button--portrait-only' + (item.id === portrait.color ? ' is-active' : '')}
          pressed={item.id === portrait.color} style={{ background: item.bg, color: item.fg }} attrs={{ 'data-color': item.id }}
          onClick={() => onChange({ ...portrait, color: item.id })} />)}
      </div>
    </div>
  </div>;
}
