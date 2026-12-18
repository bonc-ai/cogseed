import { Button, Checkbox } from './SharedFormControls';
import { useState } from 'react';
import type { useI18n } from '../i18n';
import { accountSettings } from '../api/desktopSettings';
import { brandAvatar } from './Avatar';
import welcomeMascot from '../../../resources/icons/cogseed-squirrel-perch.png';
import './bot-login.css';

type T = ReturnType<typeof useI18n>['t'];
type Screen = 'checking' | 'welcome' | 'failed';
export function BotLegalLinks({ t, joined = false }: { t: T; joined?: boolean }) {
  const [failed, setFailed] = useState(false);

  async function openDocument(document: 'terms' | 'privacy') {
    setFailed(false);
    try { await accountSettings.openLegal(document); }
    catch { setFailed(true); }
  }

  return <>
    <span className="bot-legal-links">
      <span><Button role="ghost" size="sm" label={t('onboarding.legal_terms')}
        attrs={{ 'data-bot-login-action': 'terms' }} onClick={() => void openDocument('terms')} /></span>
      {joined && t('onboarding.legal_consent_and')}
      <span><Button role="ghost" size="sm" label={t('onboarding.legal_privacy')}
        attrs={{ 'data-bot-login-action': 'privacy' }} onClick={() => void openDocument('privacy')} /></span>
    </span>
    {failed && <span role="alert">{t('rendererNext.loginLegalFailed')}</span>}
  </>;
}

export function BotLogin({ t, screen, loginAvailable, loginFailed, onRetry, onContinue }: {
  t: T; screen: Screen; loginAvailable: boolean; loginFailed: boolean;
  onRetry: () => void; onContinue: () => Promise<void>;
}) {
  const [consented, setConsented] = useState(false);
  const [opening, setOpening] = useState<'idle' | 'browser' | 'waiting'>('idle');
  const [loginError, setLoginError] = useState(false);
  const [entering, setEntering] = useState(false);
  const [enterFailed, setEnterFailed] = useState(false);
  const consentLabel = [
    t('onboarding.legal_consent_prefix'), t('onboarding.legal_terms'),
    t('onboarding.legal_consent_and'), t('onboarding.legal_privacy'),
  ].join(' ');

  async function handleAction(action: 'login' | 'continue' | 'retry') {
    if (action === 'retry') {
      onRetry();
    } else if (action === 'continue' && consented && !entering) {
      setEntering(true);
      setEnterFailed(false);
      try { await onContinue(); }
      catch {
        setEntering(false);
        setEnterFailed(true);
      }
    } else if (action === 'login' && consented && loginAvailable && opening !== 'browser') {
      setLoginError(false);
      setOpening('browser');
      try {
        await accountSettings.login();
        setOpening('waiting');
      } catch {
        setLoginError(true);
        setOpening('idle');
      }
    }
  }

  const waiting = opening === 'waiting' && !loginFailed;
  const controls = screen === 'welcome' ? <>
    <Button role="primary" label={t('rendererNext.enterWorkbench')} disabled={!consented} loading={entering}
      attrs={{ 'data-bot-login-action': 'continue' }} onClick={() => void handleAction('continue')} />
    {loginAvailable && <Button role="ghost" label={t(opening === 'browser' ? 'hub.account.signing_in'
      : waiting ? 'rendererNext.loginOpenAgain' : 'hub.account.sign_in')} disabled={!consented} loading={opening === 'browser'}
      attrs={{ 'data-bot-login-action': 'login' }} onClick={() => void handleAction('login')} />}
  </> : screen === 'failed' && <Button label={t('rendererNext.retry')}
    attrs={{ 'data-bot-login-action': 'retry' }} onClick={() => void handleAction('retry')} />;

  return <main className="bot-login" data-bot-login={screen}>
    <div className="window-drag-bar" aria-hidden="true" />
    <section className="bot-login-card" aria-labelledby="bot-login-title">
      <div className="bot-login-art" aria-hidden="true"><img src={welcomeMascot} alt="" /></div>
      <div className="bot-login-body">
        <header className="bot-login-heading">
          <img className="bot-login-mark" src={brandAvatar} alt="" />
          <h1 id="bot-login-title">CogSeed BOT</h1>
          <p>{t('rendererNext.onboardingIntro', '无需登录即可在本机使用。登录后可使用云同步和社区功能。')}</p>
        </header>
        {screen === 'checking' && <p role="status">{t('rendererNext.onboardingChecking')}</p>}
        {(screen === 'failed' || enterFailed) && <p role="alert">{t('rendererNext.onboardingFailed')}</p>}
        {loginAvailable && waiting && <p role="status">{t('rendererNext.loginWaiting')}</p>}
        {loginAvailable && (loginError || loginFailed) && <p role="alert">{t('hub.account.error_start')}</p>}
        <div className="bot-login-legal">
          {screen === 'welcome' && <label>
            <span><Checkbox id="bot-legal-consent" label={consentLabel} value={consented} onChange={setConsented} /></span>
            {t('onboarding.legal_consent_prefix')}
          </label>}
          <BotLegalLinks t={t} joined={screen === 'welcome'} />
        </div>
        {controls && <div className="bot-login-controls">{controls}</div>}
      </div>
    </section>
  </main>;
}
