import { expect, it } from 'vitest';
import { extensionOf } from '../../src/renderer-next/src/components/fileOperationPolicy';

it('classifies files by the last name segment, without guessing from the containing directory', () => {
  expect(extensionOf('report.txt/README')).toBe('');
  expect(extensionOf('folder\\report.MD')).toBe('.md');
  expect(extensionOf('report.tar.gz')).toBe('.gz');
});
