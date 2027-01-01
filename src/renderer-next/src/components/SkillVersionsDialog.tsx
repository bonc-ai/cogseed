import { useEffect, useRef, useState } from 'react';
import { Button } from './SharedFormControls';
import { ContactsDialog } from './ContactsDialog';
import type { useI18n } from '../i18n';
import {
  previewSkillRollback, readSkillVersionDiff, readSkillVersionSummary, rollbackSkillVersion,
  type SkillRollbackPreview, type SkillTreeDiff, type SkillVersionSummary,
} from '../api/connections';
import './skill-files.css';

type T = ReturnType<typeof useI18n>['t'];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scopeText(scope: string, t: T): string {
  return scope === 'full_tree'
    ? t('skills.versions_scope_full', '完整目录')
    : t('skills.versions_scope_skill_md', '仅 SKILL.md');
}

export function SkillVersionsDialog({ t, skill, onClose, onRollback }: {
  t: T;
  skill: { id: string; name: string };
  onClose: () => void;
  onRollback?: () => void;
}) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [summary, setSummary] = useState<SkillVersionSummary | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyVersion, setBusyVersion] = useState('');
  const [preview, setPreview] = useState<SkillRollbackPreview | null>(null);
  const [diffView, setDiffView] = useState<{ version: string; diff: SkillTreeDiff } | null>(null);
  const alive = useRef(true);

  async function load() {
    setState('loading');
    setError('');
    setDiffView(null);
    setPreview(null);
    try {
      const result = await readSkillVersionSummary(skill.id);
      if (!alive.current) return;
      setSummary(result);
      setState('ready');
    } catch (cause) {
      if (!alive.current) return;
      setMessage(errorText(cause));
      setState('error');
    }
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, []);

  async function showDiff(version: string) {
    if (busyVersion || !summary?.version) return;
    setBusyVersion(version);
    setError('');
    try {
      const diff = await readSkillVersionDiff(skill.id, summary.version, version);
      if (alive.current) setDiffView({ version, diff });
    } catch (cause) {
      if (alive.current) setError(t('skills.versions_failed', '版本操作失败：{reason}', { reason: errorText(cause) }));
    } finally {
      if (alive.current) setBusyVersion('');
    }
  }

  async function openPreview(version: string) {
    if (busyVersion) return;
    setBusyVersion(version);
    setError('');
    setNotice('');
    try {
      const next = await previewSkillRollback(skill.id, version);
      if (alive.current) setPreview(next);
    } catch (cause) {
      if (alive.current) setError(t('skills.versions_failed', '版本操作失败：{reason}', { reason: errorText(cause) }));
    } finally {
      if (alive.current) setBusyVersion('');
    }
  }

  async function confirmRollback() {
    if (!preview || busyVersion) return;
    setBusyVersion(preview.targetVersion);
    setError('');
    setNotice('');
    try {
      await rollbackSkillVersion(skill.id, preview.targetVersion, {
        ...(preview.currentManifestHash ? { manifestHash: preview.currentManifestHash } : {}),
        ...(preview.currentRevisionId ? { revisionId: preview.currentRevisionId } : {}),
      });
      if (!alive.current) return;
      setPreview(null);
      setNotice(t('skills.versions_done', '已回滚到 v{version}', { version: preview.targetVersion }));
      onRollback?.();
      await load();
    } catch (cause) {
      if (alive.current) setError(t('skills.versions_failed', '版本操作失败：{reason}', { reason: errorText(cause) }));
    } finally {
      if (alive.current) setBusyVersion('');
    }
  }

  return (
    <ContactsDialog title={t('skills.versions_title', '「{name}」的版本历史', { name: skill.name })}
      description={t('skills.versions_hint', '回滚会新建一个版本，不覆盖旧版本。')}
      onClose={() => { if (!busyVersion) onClose(); }}
      initialFocus="[data-skill-versions-close]"
      footer={<>
        <Button size="sm" label={t('skills.versions_refresh', '刷新版本')}
          disabled={state === 'loading' || Boolean(busyVersion)}
          attrs={{ 'data-skill-version-refresh': '' }} onClick={() => { void load(); }} />
        <Button label={t('common.cancel', '取消')} role="secondary" disabled={Boolean(busyVersion)}
          attrs={{ 'data-skill-versions-close': '' }} onClick={onClose} />
      </>}>
      <div data-skill-versions={skill.id}>
        {state === 'loading' && <p role="status">{t('common.loading', '加载中…')}</p>}
        {state === 'error' && <p className="plugin-install-error" role="alert" data-skill-versions-error>{message}</p>}
        {notice && <p role="status" data-skill-version-notice>{notice}</p>}
        {error && <p className="plugin-install-error" role="alert" data-skill-version-error>{error}</p>}
        {state === 'ready' && summary && (
          <>
            {summary.version && <p data-skill-version-current>
              {t('skills.versions_current', '当前版本 v{version}', { version: summary.version })}
            </p>}
            {!summary.versions.length && <p data-skill-versions-empty>
              {t('cognition.skill_versions_empty', '暂无历史版本记录')}
            </p>}
            {summary.versions.length > 0 && (
              <ul className="skill-versions-list">
                {summary.versions.map(entry => (
                  <li key={entry.revisionId || entry.version} data-skill-version={entry.version}>
                    <div className="skill-version-main">
                      <strong>v{entry.version}</strong>
                      {entry.version === summary.version && <span>{t('cognition.skill_home_version', '当前版本')}</span>}
                      {entry.note && <small>{entry.note}</small>}
                      <small>{entry.at}</small>
                    </div>
                    <div className="skill-version-actions">
                      {summary.version && entry.version !== summary.version && (
                        <Button size="sm" label={t('skills.versions_diff', '查看差异')} disabled={Boolean(busyVersion)}
                          attrs={{ 'data-skill-version-diff': entry.version }}
                          onClick={() => { void showDiff(entry.version); }} />
                      )}
                      {entry.canRollback && (
                        <Button size="sm" label={t('skills.versions_rollback', '回滚到此版本')}
                          loading={busyVersion === entry.version}
                          disabled={Boolean(busyVersion)} attrs={{ 'data-skill-version-rollback': entry.version }}
                          onClick={() => { void openPreview(entry.version); }} />
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {diffView && (
              <div className="skill-version-diff" data-skill-version-diff-view={diffView.version}>
                <h4>{t('skills.versions_diff_heading', 'v{current} → v{version}', {
                  current: summary.version || '', version: diffView.version,
                })}</h4>
                <p>{t('skills.versions_diff_counts', '新增 {added} · 修改 {modified} · 删除 {deleted} · 未变 {unchanged}', {
                  added: diffView.diff.added, modified: diffView.diff.modified,
                  deleted: diffView.diff.deleted, unchanged: diffView.diff.unchanged,
                })}</p>
                <ul>{diffView.diff.files.slice(0, 20).map(file => (
                  <li key={file.path}><code>{file.path}</code> — {file.status}</li>
                ))}</ul>
              </div>
            )}
            {preview && (
              <div className="skill-version-preview" data-skill-version-preview>
                <h4>{t('skills.versions_preview_title', '回滚到 v{version}', { version: preview.targetVersion })}</h4>
                <p>{t('skills.versions_preview_scope', '回滚范围：{scope}', { scope: scopeText(preview.rollbackScope, t) })}</p>
                {preview.diff && <p>{t('skills.versions_diff_counts', '新增 {added} · 修改 {modified} · 删除 {deleted} · 未变 {unchanged}', {
                  added: preview.diff.added, modified: preview.diff.modified,
                  deleted: preview.diff.deleted, unchanged: preview.diff.unchanged,
                })}</p>}
                <div className="skill-version-actions">
                  <Button label={t('common.cancel', '取消')} role="secondary" disabled={Boolean(busyVersion)}
                    attrs={{ 'data-skill-version-cancel': '' }} onClick={() => setPreview(null)} />
                  <Button label={t('skills.versions_confirm', '确认回滚')} role="danger"
                    loading={Boolean(busyVersion)} disabled={Boolean(busyVersion)}
                    attrs={{ 'data-skill-version-confirm': '' }} onClick={() => { void confirmRollback(); }} />
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </ContactsDialog>
  );
}
