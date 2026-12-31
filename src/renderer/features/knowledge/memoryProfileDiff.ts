import { diffArrays } from 'diff';

export function stripComments(text: string) {
  let start = 0;
  let result = '';
  while (start < text.length) {
    const open = text.indexOf('<!--', start);
    if (open < 0) break;
    const close = text.indexOf('-->', open + 4);
    if (close < 0) break;
    result += text.slice(start, open);
    start = close + 3;
    if ((!open || text[open - 1] === '\n') && text[start] === '\n') start++;
  }
  return result + text.slice(start);
}

function lines(text: string) {
  return stripComments(text.replace(/\r\n?/g, '\n'))
    .split('\n')
    .map((s) => s.trimEnd())
    .filter(Boolean);
}

export type DiffRow = {
  left?: string;
  right?: string;
  kind: 'added' | 'removed' | 'modified' | 'same';
};

export function profileDiff(current = '', incoming = '') {
  const left = lines(current);
  const right = lines(incoming);
  const rows: DiffRow[] = [];
  const counts = { added: 0, removed: 0, modified: 0 };
  let deleted: string[] = [];
  let inserted: string[] = [];
  function flush() {
    for (let i = 0; i < Math.max(deleted.length, inserted.length); i++) {
      const kind = i >= deleted.length ? 'added' : i >= inserted.length ? 'removed' : 'modified';
      rows.push({ left: deleted[i], right: inserted[i], kind });
      counts[kind]++;
    }
    deleted = [];
    inserted = [];
  }
  // Bound work for unrelated documents. On exhaustion show the complete replacement.
  const parts = diffArrays(left, right, { maxEditLength: 1024, timeout: 60 });
  if (!parts) {
    deleted = left;
    inserted = right;
  } else {
    for (const part of parts) {
      if (part.removed) deleted = part.value;
      else if (part.added) inserted = part.value;
      else {
        flush();
        for (const line of part.value) rows.push({ left: line, right: line, kind: 'same' });
      }
    }
  }
  flush();
  const status = rows.some((row) => row.kind !== 'same')
    ? 'changed'
    : current === incoming
      ? 'same'
      : 'format';
  return { rows, counts, status };
}

export function visibleRows(rows: DiffRow[]) {
  const result: (DiffRow | null)[] = [];
  rows.forEach((row, i) => {
    if (rows.slice(Math.max(0, i - 2), i + 3).some((r) => r.kind !== 'same')) result.push(row);
    else if (result.at(-1) !== null) result.push(null);
  });
  return result;
}
