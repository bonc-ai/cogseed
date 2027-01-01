import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { appearanceModes, getAppearance, isAppearanceMode, setAppearance } from '../appearance';
import { invokeContract } from '../api/bridge';
import { ensureRendererLocale, type useI18n } from '../i18n';
import { BotSettingsConfiguration } from './BotSettingsConfiguration';
import {
  BotSettingsAbout, BotSettingsAccount, BotSettingsData, BotSettingsGeneral, BotSettingsUsage,
} from './BotSettingsPanels';
import { BotSettingsSecurity } from './SecuritySettings';
import { SettingsActionError, SettingsRow, SettingsSection } from './DesktopSettingsControls';
import { Button, SharedField } from './SharedFormControls';
import './bot-settings.css';

const tabs = [
  ['data', 'Data'],
  ['configuration', 'Configuration'],
  ['account', 'Account'],
  ['usage', 'Account and usage'],
  ['general', 'General'],
  ['appearance', 'Appearance'],
  ['security', 'Security and trust'],
  ['about', 'About'],
] as const;
type SettingsTab = typeof tabs[number][0];
const settingsIcons: Record<string, string> = {
  general: 'settings', appearance: 'palette', account: 'user', about: 'info',
  configuration: 'cpu', usage: 'activity', workspace: 'space', 'run-center': 'monitor',
  contacts: 'users', kb: 'book-open', recall: 'brain-circuit', connections: 'plug',
  data: 'database', security: 'shield-check', 'auto-tasks': 'clock',
};
const settingsGroups = [
  { key: 'general', label: 'General', items: ['general', 'appearance', 'account', 'about'] },
  { key: 'models', label: 'Models and usage', items: ['configuration', 'usage'] },
  { key: 'assistants', label: 'Assistants and tasks', items: ['workspace', 'run-center', 'contacts'] },
  { key: 'resources', label: 'Resources and tools', items: ['kb', 'recall', 'connections'] },
  { key: 'system', label: 'Data and security', items: ['data', 'security'] },
] as const;
const uiLanguage = z.enum(['zh', 'en', 'ja', 'pt']);
const names: Record<z.infer<typeof uiLanguage>, string> = {
  zh: '简体中文',
  en: 'English',
  ja: '日本語',
  pt: 'Português',
};

function SettingsLanguage({ lang, t }: ReturnType<typeof useI18n>) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const title = t('settings.language.title', 'Language');

  async function saveLanguage(value: string) {
    const parsed = uiLanguage.safeParse(value);
    if (!parsed.success || parsed.data === lang || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      await ensureRendererLocale(parsed.data);
      const result = await invokeContract({
        channel: 'config.setUiLanguage',
        result: z.object({ uiLanguage }),
      }, { uiLanguage: parsed.data });
      if (result.uiLanguage !== parsed.data) {
        setError(true);
        return;
      }
      document.documentElement.lang = result.uiLanguage;
      window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: result.uiLanguage } }));
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return <>
    <SettingsRow title={title}>
      <SharedField kind="select" id="bot-settings-language" ariaLabel={title} value={lang} disabled={saving}
        attrs={{ 'data-bot-language': '', 'aria-busy': saving ? 'true' : undefined }}
        options={uiLanguage.options.map(value => ({ value, label: names[value] }))}
        onChange={value => void saveLanguage(value)} />
    </SettingsRow>
    {error && <SettingsActionError t={t} language />}
  </>;
}

function SettingsAppearance({ t }: Pick<ReturnType<typeof useI18n>, 't'>) {
  const [mode, setMode] = useState(getAppearance);
  const [saveFailed, setSaveFailed] = useState(false);
  const label = t('settings.appearance.theme', 'Theme');
  const labels = {
    light: t('settings.appearance.light', 'Light'),
    dark: t('settings.appearance.dark', 'Dark'),
    system: t('settings.appearance.system', 'Follow system'),
  };

  return <SettingsSection>
    <SettingsRow title={label}>
      <SharedField kind="select" id="bot-appearance-theme" ariaLabel={label} value={mode}
        options={appearanceModes.map(value => ({ value, label: labels[value] }))}
        onChange={value => {
          if (!isAppearanceMode(value)) return;
          setSaveFailed(!setAppearance(value));
          setMode(value);
        }} />
    </SettingsRow>
    {saveFailed && <SettingsActionError t={t} />}
  </SettingsSection>;
}

export function BotSettings({ lang, t, onNavigate, onBack, tab, onTabChange, initialSkillId, visible, area, areas, children }: ReturnType<typeof useI18n> & {
  onNavigate: (module: string) => void;
  onBack: () => void;
  tab?: string;
  onTabChange: (tab: SettingsTab) => void;
  initialSkillId?: string;
  visible: boolean;
  area?: string;
  areas: readonly { value: string; label: string }[];
  children: ReactNode;
}) {
  const selected = tabs.find(([value]) => value === tab)?.[0] ?? 'general';
  const activeArea = areas.find(item => item.value === area);
  const title = t('settings.title', 'Settings');
  const settingsItems = tabs.map(([value, fallback]) => ({
    value,
    label: t(`settings.tab.${value}`, fallback),
    attrs: {
      id: `bot-settings-tab-${value}`,
      'aria-controls': 'bot-settings-panel',
      'data-bot-settings-tab': value,
    },
  }));
  const items = [...settingsItems, ...areas.map(({ value, label }) => ({
    value, label, attrs: {
      id: `bot-settings-tab-${value}`,
      'aria-controls': 'bot-settings-panel',
      'data-settings-destination': value,
    },
  }))];
  const active = activeArea?.value ?? selected;
  const navigation = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = navigation.current;
    if (!visible || !nav) return;
    const reveal = () => nav.querySelector<HTMLElement>('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    reveal();
    const narrow = window.matchMedia('(max-width: 700px)');
    narrow.addEventListener('change', reveal);
    return () => narrow.removeEventListener('change', reveal);
  }, [active, visible]);

  return <section hidden={!visible} className="desktop-settings" aria-labelledby="bot-settings-title">
    <header className="desktop-settings-header">
      <Button role="ghost" size="sm" icon="chevron-left" label={t('settings.back_to_app', 'Back to app')}
        className="desktop-settings-back" attrs={{ 'data-bot-settings-back': '' }} onClick={onBack} />
      <h1 id="bot-settings-title">{title}</h1>
    </header>
    <div className="module-layout desktop-settings-layout">
      {visible && <nav ref={navigation} className="settings-group-nav" aria-label={title}>
        {settingsGroups.map(group => {
          const members = items.filter(item => (group.items as readonly string[]).includes(item.value));
          if (!members.length) return null;
          return <div className="settings-nav-group" key={group.key}>
            <h2>{t(`settings.group.${group.key}`, group.label)}</h2>
            {members.sort((a, b) => (group.items as readonly string[]).indexOf(a.value) - (group.items as readonly string[]).indexOf(b.value))
              .map(item => <Button key={item.value} role="ghost" size="sm" icon={settingsIcons[item.value]} label={item.label}
                attrs={{ ...item.attrs, 'aria-current': active === item.value ? 'page' : undefined }} onClick={() => {
                  const preference = tabs.find(([key]) => key === item.value);
                  if (preference) onTabChange(preference[0]);
                  else onNavigate(item.value);
                }} />)}
          </div>;
        })}
        {items.filter(item => !settingsGroups.some(group => (group.items as readonly string[]).includes(item.value)))
          .map(item => <Button key={item.value} role="ghost" size="sm" icon={settingsIcons[item.value]} label={item.label}
            attrs={{ ...item.attrs, 'aria-current': active === item.value ? 'page' : undefined }} onClick={() => onNavigate(item.value)} />)}
      </nav>}
      <section className={activeArea ? 'desktop-settings-area' : 'module-content desktop-settings-panel'} id="bot-settings-panel"
        role="region" tabIndex={0} data-bot-settings-panel={active} aria-labelledby={`bot-settings-tab-${active}`}>
        {visible && !activeArea && <>
          <h2>{settingsItems.find(item => item.value === selected)?.label}</h2>
          {selected === 'data' && <BotSettingsData t={t} lang={lang} onNavigate={onNavigate} />}
          {selected === 'configuration' && <BotSettingsConfiguration t={t} onNavigate={onNavigate} />}
          {selected === 'account' && <BotSettingsAccount t={t} />}
          {selected === 'usage' && <BotSettingsUsage t={t} onNavigate={onNavigate} onConfigure={() => onTabChange('configuration')} />}
          {selected === 'general' && <BotSettingsGeneral t={t} language={<SettingsLanguage lang={lang} t={t} />} />}
          {selected === 'appearance' && <SettingsAppearance t={t} />}
          {selected === 'security' && <BotSettingsSecurity t={t} initialSkillId={initialSkillId} />}
          {selected === 'about' && <BotSettingsAbout t={t} />}
        </>}
        {children}
      </section>
    </div>
  </section>;
}
