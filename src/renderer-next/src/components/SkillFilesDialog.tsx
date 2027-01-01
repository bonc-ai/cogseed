import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Field } from './SharedFormControls';
import { ContactsDialog } from './ContactsDialog';
import type { useI18n } from '../i18n';
import {
  readCustomSkillFile, readCustomSkillTree, writeCustomSkillFile, type SkillTreeNode,
} from '../api/connections';
import './skill-files.css';

type T = ReturnType<typeof useI18n>['t'];

function flatten(tree: SkillTreeNode[]): SkillTreeNode[] {
  const out: SkillTreeNode[] = [];
  for (const node of tree) {
    if (node.type === 'file') out.push(node);
    else if (node.children?.length) out.push(...flatten(node.children));
  }
  return out;
}

export function SkillFilesDialog({ t, skill, initialFile, onClose, onSaved }: {
  t: T;
  skill: { id: string; name: string };
  initialFile?: string;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [files, setFiles] = useState<SkillTreeNode[]>([]);
  const [message, setMessage] = useState('');
  const [file, setFile] = useState('');
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const alive = useRef(true);

  async function loadFile(path: string) {
    if (!path || reading || saving) return;
    setReading(true);
    setError('');
    setNotice('');
    try {
      const result = await readCustomSkillFile(skill.id, path);
      if (!alive.current) return;
      if (result.ok === false) {
        setError(result.error || t('skills.files_load_failed', '无法读取技能文件。'));
        return;
      }
      setFile(path);
      setContent(result.content ?? '');
      setOriginal(result.content ?? '');
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (alive.current) setReading(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        const result = await readCustomSkillTree(skill.id);
        if (!alive.current) return;
        if (result.ok === false) {
          setMessage(result.error || t('skills.files_load_failed', '无法读取技能文件。'));
          setState('error');
          return;
        }
        const list = flatten(result.tree);
        setFiles(list);
        setState('ready');
        const first = (initialFile ? list.find(item => item.path === initialFile) : undefined)
          ?? list.find(item => item.path === 'SKILL.md')
          ?? list[0];
        if (first) await loadFile(first.path);
      } catch (cause) {
        if (!alive.current) return;
        setMessage(cause instanceof Error ? cause.message : String(cause));
        setState('error');
      }
    })();
    return () => { alive.current = false; };
    // The file tree belongs to the skill opened when this dialog mounts.
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || saving || reading || content === original) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await writeCustomSkillFile(skill.id, file, content);
      if (!alive.current) return;
      setOriginal(content);
      setNotice(t('skills.files_saved', '已保存'));
      onSaved?.();
    } catch (cause) {
      if (alive.current) setError(t('skills.files_save_failed', '保存失败：{reason}', {
        reason: cause instanceof Error ? cause.message : String(cause),
      }));
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  const dirty = content !== original;
  return (
    <ContactsDialog title={t('skills.files_title', '编辑「{name}」的文件', { name: skill.name })}
      description={t('skills.files_hint', '修改只写入本机自建技能目录。')}
      onClose={() => { if (!saving) onClose(); }}
      initialFocus="[data-skill-files-close]"
      footer={<>
        {state === 'ready' && file && (
          <Button label={t('skills.files_save', '保存文件')} role="primary" submitForm="skill-files-form"
            loading={saving} disabled={saving || reading || !dirty}
            attrs={{ 'data-skill-file-save': '' }} />
        )}
        <Button label={t('common.cancel', '取消')} role="secondary" disabled={saving}
          attrs={{ 'data-skill-files-close': '' }} onClick={onClose} />
      </>}>
      <div data-skill-files={skill.id}>
        {state === 'loading' && <p role="status">{t('common.loading', '加载中…')}</p>}
        {state === 'error' && <p className="plugin-install-error" role="alert">{message}</p>}
        {state === 'ready' && !files.length && <p>{t('skills.files_empty', '没有可编辑的文件')}</p>}
        {state === 'ready' && files.length > 0 && (
          <div className="skill-files-layout">
            <nav className="skill-files-list" aria-label={t('skills.files_list_label', '技能文件')}>
              {files.map(item => (
                <Button key={item.path} size="sm" label={item.path}
                  role={item.path === file ? 'primary' : 'secondary'}
                  disabled={reading || saving || (dirty && item.path !== file)}
                  attrs={{ 'data-skill-file': item.path }}
                  onClick={() => { void loadFile(item.path); }} />
              ))}
            </nav>
            <form id="skill-files-form" className="skill-files-content" onSubmit={event => { void save(event); }}>
              <label htmlFor="skill-files-textarea">{file || t('skills.files_empty', '没有可编辑的文件')}</label>
              <Field id="skill-files-textarea" kind="textarea" value={content} disabled={reading || saving || !file}
                onChange={setContent} attrs={{ rows: 12, 'data-skill-file-content': '' }} />
              {dirty && <p>{t('skills.files_dirty_hint', '有未保存的修改，保存后才能切换文件。')}</p>}
              {notice && <p role="status" data-skill-file-saved>{notice}</p>}
              {error && <p className="plugin-install-error" role="alert" data-skill-file-error>{error}</p>}
            </form>
          </div>
        )}
      </div>
    </ContactsDialog>
  );
}
