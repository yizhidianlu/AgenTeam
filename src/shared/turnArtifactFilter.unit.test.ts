import { expect, it } from 'vitest';
import { turnEditPaths } from './turnFileEdits';

it('filters secrets and internal work before reporting turn edits', () => {
  const files = ['impl-prompt.md', '.env', 'secret.xlsx', 'memory/a.md', '../foo.md', 'report.xlsx'];
  expect(turnEditPaths(files.map(file => ({
    type: 'tool_use', name: 'Write', input: { file_path: '/ws/' + file },
  })), '/ws')).toEqual(['report.xlsx']);
});
