import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertIcon, WarningIcon, HistoryIcon, PlusIcon, UserIcon, EditIcon, LockIcon, LockOpenIcon } from '@/components/icons';
import { profile, sections, type Profile, type Data, type Run } from './memoryModel';
import { parseDisplay, Reading, visible } from './memoryDisplay';
import { stripComments } from './memoryProfileDiff';
import type { Root } from 'mdast';
import { Avatar } from './MemoryViews';

const order = [
  'preferences',
  'background',
  'communication',
  'working_style',
  'writing_style',
  'observations',
  'sources',
  'basic',
];
function clean(raw = '') {
  return stripComments(raw)
    .split(/^---+\s*$/m)[0]
    .split('\n')
    .filter(
      (line) =>
        !/^\s*(?:[-*]\s*)?(?:\*\*[^*]+\*\*\s*)?\*?[（(][^)）]*(?:not yet|known|preference|timezone|should you|待填写|未填写|你的课题、工作习惯)[^)）]*[)）]\*?\s*$/i.test(
          line,
        ) && !/^\*\*Keep this current\./.test(line),
    )
    .join('\n')
    .trim();
}
function teamSections(body: string, t: (k: string) => string) {
  return stripComments(body)
    .split(/^##[ \t]+(.+?)[ \t]*$/gm)
    .flatMap((title, i, parts) => {
      if (i % 2 === 0) return [];
      const tree = parseDisplay(clean(parts[i + 1]), t, true);
      return visible(tree).trim() ? [{ title: visible(parseDisplay(title, t)), tree }] : [];
    });
}
function preview(tree: Root): Root {
  const children: Root['children'] = [];
  let remaining = 2;
  for (const node of tree.children) {
    if (!remaining) break;
    if (node.type === 'list') {
      const items = node.children.slice(0, remaining);
      children.push({ ...node, children: items });
      remaining -= items.length;
    } else {
      children.push(node);
      remaining--;
    }
  }
  return { ...tree, children };
}
function Toggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  const { t } = useTranslation('launcher');
  return (
    <button className="x-link" aria-expanded={open} onClick={toggle}>
      {t(open ? 'memory.ui.foldProfile' : 'memory.ui.expandProfile')}
    </button>
  );
}
export function TeamReading({ item, inspect }: { item: Profile; inspect?: () => void }) {
  const { t } = useTranslation('launcher');
  const [open, set] = useState(false);
  const parts = teamSections(item.body, t);
  const more = parts.some(({ tree }) => visible(preview(tree)) !== visible(tree));
  return (
    <article className="mcard x-copy">
      {inspect && (
        <header>
          <Avatar id={item.workspaceIds?.[0]} />
          <button className="mem-copy x-name" onClick={inspect}>
            {item.teamName}
          </button>
          <span className="chip-tag ro">{t('memory.ui.readonly')}</span>
        </header>
      )}
      <div className="x-cols">
        {parts.map(({ title, tree }, i) => (
          <section key={i}>
            <h4>{title}</h4>
            <Reading tree={open || !inspect ? tree : preview(tree)} />
          </section>
        ))}
      </div>
      {inspect && more && <Toggle open={open} toggle={() => set(!open)} />}
    </article>
  );
}
function Chapter({ tree }: { tree: Root }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, set] = useState(false);
  const [long, measure] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    const resize = () => measure(el.scrollHeight > 220);
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tree]);
  return (
    <>
      <div ref={ref} className={'x-clip ' + (open ? 'open' : long ? 'cut' : '')}>
        <Reading tree={tree} />
      </div>
      {long && <Toggle open={open} toggle={() => set(!open)} />}
    </>
  );
}
export function Me({
  data,
  edit,
  editing,
  run,
  inspect,
  merge,
  retry,
  dirty,
}: {
  data: Data;
  edit: (k: string) => void;
  editing: string;
  run: Run;
  inspect: (p: Profile) => void;
  merge: (p: Profile) => void;
  retry: () => void;
  dirty: (v: boolean) => void;
}) {
  const { t } = useTranslation('launcher');
  const p = data.profiles.find((x) => x.global);
  const bar = (
    <div className="mcard toolbar-card">
      <h2>{t('memory.ui.me')}</h2>
    </div>
  );
  if (!p)
    return (
      <>
        {bar}
        <section className="mcard empty-card err-accent">
          <span className="empty-glyph"><AlertIcon className="h-5 w-5" /></span>
          <p className="empty-title">{t('memory.ui.profileFailed')}</p>
          <button className="btn" onClick={retry}>
            {t('memory.retry')}
          </button>
        </section>
      </>
    );
  const readonly = !!(p.conflict || p.rolledBack);
  const copies = data.profiles.filter((x) => !x.global && teamSections(x.body, t).length);
  const cards = order.map((k) => ({ k, tree: parseDisplay(clean(p.sections?.[k]), t, true) }));
  const filled = cards.filter(({ tree, k }) => visible(tree).trim() || (!readonly && k === editing));
  const chips = cards.filter((c) => !filled.includes(c) && (filled.length || c.k !== 'preferences'));
  const dims = !readonly && !!chips.length && (
    <div className="x-dims">
      {chips.map(({ k }) => (
        <button key={k} className="x-dim" onClick={() => edit(k)}>
          <PlusIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('memory.ui.' + sections[k])}
        </button>
      ))}
    </div>
  );
  return (
    <div className="sec-block">
      {bar}
      {readonly && (
        <div className="mcard warn-accent x-note">
          {p.conflict ? <WarningIcon className="h-4 w-4" /> : <HistoryIcon className="h-4 w-4" />}
          <b>{t(p.conflict ? 'memory.ui.profileConflict' : 'memory.ui.profileRolled')}</b>
          <div className="sp" />
          <button
            className="btn"
            onClick={() => (p.conflict ? merge(p) : void run(() => profile(p, 'resume')))}
          >
            {t(p.conflict ? 'memory.ui.compare' : 'memory.ui.resumeProfile')}
          </button>
        </div>
      )}
      {!filled.length ? (
        !readonly && (
          <section className="mcard x-cold">
            <span className="empty-glyph">
              <UserIcon className="h-5 w-5" />
            </span>
            <p className="empty-title">{t('memory.ui.emptyProfile')}</p>
            <button className="btn pri" onClick={() => edit('preferences')}>
              {t('memory.ui.fillProfile')}
            </button>
            {dims}
          </section>
        )
      ) : (
        <>
          <div className="sec-hd">
            <h3>{t('memory.ui.globalProfile')}</h3>
          </div>
          <div className="prof-card-grid">
            {filled.map(({ k, tree }) => {
              const locked = p.lockedSections?.includes(k) ?? false;
              const title = t('memory.ui.' + sections[k]);
              const active = !readonly && editing === k;
              return (
                <article key={k} className={'mcard prof-card x-prof' + (active ? ' editing' : '')}>
                  <div className="prof-hd">
                    <h4>{title}</h4>
                    {locked && (
                      <span className="chip-tag ro">
                        <LockIcon className="h-3 w-3" />
                        {t('memory.ui.locked')}
                      </span>
                    )}
                    <div className="sp" />
                    {!readonly && !active && (
                      <>
                        <button className="ib sm" aria-label={t('memory.ui.edit')} onClick={() => edit(k)}>
                          <EditIcon className="h-4 w-4" />
                        </button>
                        <button
                          className="ib sm"
                          aria-label={t(locked ? 'memory.ui.unlock' : 'memory.ui.lock')}
                          onClick={() => void run(() => profile(p, 'lock', { section: k, locked: !locked }))}
                        >
                          {locked ? <LockOpenIcon className="h-4 w-4" /> : <LockIcon className="h-4 w-4" />}
                        </button>
                      </>
                    )}
                  </div>
                  {active ? (
                    <Editor
                      title={title}
                      initial={visible(tree).trim() ? p.sections[k] : ''}
                      dirty={dirty}
                      cancel={() => edit('')}
                      save={(text) => void run(() => profile(p, 'edit', { section: k, text, locked }))}
                    />
                  ) : (
                    <Chapter tree={tree} />
                  )}
                </article>
              );
            })}
          </div>
          {dims}
        </>
      )}
      {!!copies.length && (
        <section className="sec-block">
          <div className="sec-hd">
            <h3>
              {t('memory.ui.copies')} <span className="cnt">{copies.length}</span>
            </h3>
          </div>
          <div className="card-stack">
            {copies.map((item) => (
              <TeamReading key={item.identity} item={item} inspect={() => inspect(item)} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
function Editor({
  title,
  initial,
  dirty,
  cancel,
  save,
}: {
  title: string;
  initial: string;
  dirty: (v: boolean) => void;
  cancel: () => void;
  save: (v: string) => void;
}) {
  const { t } = useTranslation('launcher');
  const [value, set] = useState(initial);
  const invalid = /^#/m.test(value);
  return (
    <>
      <textarea
        rows={7}
        autoFocus
        aria-label={title}
        className="inp"
        value={value}
        onChange={(e) => {
          set(e.target.value);
          dirty(e.target.value !== initial);
        }}
      />
      {invalid && <span role="alert">{t('memory.ui.noHeading')}</span>}
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={cancel}>
          {t('memory.ui.cancel')}
        </button>
        <button
          className="btn pri"
          data-save
          disabled={!value.trim() || invalid || value === initial}
          onClick={() => save(value)}
        >
          {t('memory.ui.save')}
        </button>
      </div>
    </>
  );
}
