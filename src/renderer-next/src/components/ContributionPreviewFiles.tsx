import { useState } from 'react';
import { Button } from './SharedFormControls';
import type { useI18n } from '../i18n';
import { readContributionFile, type ContributionPreviewFile } from '../api/contribution';

type T = ReturnType<typeof useI18n>['t'];

export function ContributionPreviewFiles({ t, token, files }: {
  t: T;
  token: string;
  files: ContributionPreviewFile[];
}) {
  const [viewing, setViewing] = useState<{ path: string; content: string | null; binary: boolean; size: number } | null>(null);
  const [busyPath, setBusyPath] = useState('');
  const [error, setError] = useState('');

  async function open(path: string) {
    if (busyPath || !token) return;
    setBusyPath(path);
    setError('');
    try {
      const result = await readContributionFile(token, path);
      setViewing({ path, content: result.content, binary: result.binary, size: result.size });
    } catch {
      setError(t('skills.contribute_file_read_failed', '无法读取该文件，请重新发起预览。'));
    } finally {
      setBusyPath('');
    }
  }

  return (
    <div data-contribution-files>
      <ul className="skill-contribution-file-list">
        {files.map(file => (
          <li key={file.path}>
            <code>{file.path}</code>
            <span>{file.size} B</span>
            <Button size="sm" label={t('skills.contribute_view_file', '查看文件')}
              loading={busyPath === file.path} disabled={Boolean(busyPath)}
              attrs={{ 'data-contribution-file': file.path }}
              onClick={() => { void open(file.path); }} />
          </li>
        ))}
      </ul>
      {error && <p className="plugin-install-error" role="alert" data-contribution-file-error>{error}</p>}
      {viewing && (
        <div data-contribution-file-preview>
          <strong>{viewing.path}</strong>
          {viewing.binary
            ? <p>{t('skills.contribute_binary_file', '二进制文件（{size} 字节）', { size: viewing.size })}</p>
            : <pre className="skill-contribution-file-content">{viewing.content ?? ''}</pre>}
        </div>
      )}
    </div>
  );
}
