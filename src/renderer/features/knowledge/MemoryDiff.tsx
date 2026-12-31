import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { profileDiff, visibleRows } from './memoryProfileDiff';
import './MemoryDiff.css';

function display(line?: string) {
  return line
    ?.replace(/^- /, '• ')
    .split(/(\*\*[^*]+\*\*)/g)
    .map((part, i) => (i % 2 ? <strong key={i}>{part.slice(2, -2)}</strong> : part));
}

export function MemoryDiff({
  current,
  incoming,
  compact,
}: {
  current?: string | null;
  incoming?: string | null;
  compact?: boolean;
}) {
  const { t } = useTranslation('launcher');
  const [expanded, setExpanded] = useState(false);
  const { rows, counts, status } = useMemo(
    () => profileDiff(current ?? '', incoming ?? ''),
    [current, incoming],
  );
  const focus = useMemo(() => visibleRows(rows), [rows]);
  const summary =
    status === 'changed'
      ? (['added', 'modified', 'removed'] as const)
          .filter((key) => counts[key])
          .map((key) => t('memory.ui.diff.' + key, { count: counts[key] }))
          .join(' · ')
      : t('memory.ui.diff.' + status);
  const first = rows.find((r) => r.kind !== 'same');
  const gridRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    grid.scrollTop = 0;
    if (expanded) return;

    // Keep the dialog and its actions still. Only scroll past context that hides a change.
    const change = grid.querySelector(':scope > .added, :scope > .removed')?.getBoundingClientRect();
    const header = grid.querySelector(':scope > strong')?.getBoundingClientRect();
    if (change && header && change.bottom > grid.getBoundingClientRect().bottom) {
      grid.scrollTop = Math.max(0, change.top - header.bottom);
    }
  }, [expanded, rows]);

  if (compact)
    return (
      <div className="memory-diff-summary">
        <strong>{summary}</strong>
        <div className="clamp2">{display(first?.right ?? first?.left)}</div>
      </div>
    );
  return (
    <section className="memory-diff">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{summary}</strong>
        {focus.includes(null) && (
          <button className="btn sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {t(expanded ? 'memory.ui.diff.fold' : 'memory.ui.diff.expand')}
          </button>
        )}
      </div>
      {(expanded || first) && (
        <div ref={gridRef} className="memory-diff-grid">
          <strong>{t('memory.ui.old')}</strong>
          <strong>{t('memory.ui.incoming')}</strong>
          {(expanded ? rows : focus).map((row, i) =>
            row ? (
              <Fragment key={i}>
                <div className={row.left && row.kind !== 'same' ? 'removed' : ''}>
                  {row.left && row.kind !== 'same' && '− '}
                  {display(row.left)}
                </div>
                <div className={row.right && row.kind !== 'same' ? 'added' : ''}>
                  {row.right && row.kind !== 'same' && '+ '}
                  {display(row.right)}
                </div>
              </Fragment>
            ) : (
              <div className="col-span-2 text-center" key={i}>
                …
              </div>
            ),
          )}
        </div>
      )}
    </section>
  );
}
