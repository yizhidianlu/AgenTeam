import { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  PlusIcon,
  ScaleIcon,
  SearchIcon,
  TeamIcon,
} from '@/components/icons';
import type { Project } from '@/config/types';
import { moveMenuFocus } from './ReviewSelect';
import type { PeerReviewSetupCardProps } from './PeerReviewSetupCard';
import { otherReviewTeams, type AdvisoryTeamCandidate } from './peerReviewConfig';

export function TeamSelector({
  team,
  candidates,
  onTeam,
  onPickerOpen,
  disabled,
  adapt,
}: PeerReviewSetupCardProps & { team: AdvisoryTeamCandidate; disabled: boolean; adapt?: () => void }) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    onPickerOpen?.(true);
    wrap.current?.querySelector<HTMLButtonElement>('[role=menuitem]')?.focus();
    const outside = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('mousedown', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      onPickerOpen?.(false);
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }, [open, onPickerOpen]);
  const kind = (c: AdvisoryTeamCandidate) => (
    <span className="t-kind">
      {t(c.isAdvisoryTemplate ? 'peerReview.setup.template' : 'peerReview.setup.adapted')}
    </span>
  );
  return (
    <div className="pr-team-sec">
      <div className="pr-team-row">
        <span className="pr-team-lbl">{t('peerReview.setup.advisory')}</span>
        <div className="pr-select-wrap" ref={wrap}>
          <button
            type="button"
            className="pr-team-btn"
            aria-label={t('peerReview.setup.team')}
            ref={trigger}
            disabled={disabled}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={() => setOpen(!open)}
            onKeyDown={(e) => {
              if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
                e.preventDefault();
                setOpen(true);
              }
            }}
          >
            <TeamIcon className="size-4" />
            <b>{team.name}</b>
            {kind(team)}
            <ChevronDownIcon className="chev size-3.5" />
          </button>
          {open && (
            <div className="pr-menu pr-team-pop" role="menu" onKeyDown={moveMenuFocus}>
              {candidates.map((c) => (
                <button
                  type="button"
                  role="menuitem"
                  key={c.teamId}
                  onClick={() => {
                    setOpen(false);
                    onTeam(c.teamId);
                    trigger.current?.focus();
                  }}
                >
                  <TeamIcon className="size-4" />
                  <span className="truncate">{c.name}</span>
                  {kind(c)}
                  {team.teamId === c.teamId && (
                    <span className="ck inline-flex shrink-0">
                      <CheckIcon className="size-3.5" />
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {adapt && (
        <div className="pr-adapt-bar">
          <button type="button" className="pr-adapt-link" disabled={disabled} onClick={adapt}>
            <PlusIcon className="size-3.5" />
            {t('peerReview.setup.adapt')}
            <ChevronRightIcon className="size-3" />
          </button>
        </div>
      )}
    </div>
  );
}

export function EmptyTeams({ adapt, create }: { adapt?: () => void; create: () => void }) {
  const { t } = useTranslation('chat');
  const Icon = adapt ? ScaleIcon : TeamIcon;
  return (
    <div className="pr-empty-box">
      <div className="pr-empty-ic">
        <Icon className="size-5" />
      </div>
      <p>{t(adapt ? 'peerReview.setup.noneEnabled' : 'peerReview.setup.none')}</p>
      <button type="button" className="pr-sec-btn" onClick={adapt ?? create}>
        <PlusIcon className="size-3.5" />
        {t(adapt ? 'peerReview.setup.adapt' : 'peerReview.setup.newTeam')}
      </button>
    </div>
  );
}

export function TeamSearch({
  projects,
  picked,
  pick,
  busy,
  employees,
}: {
  projects: Project[];
  picked: Project | null;
  pick: (p?: Project | null) => void;
  busy: boolean;
  employees: PeerReviewSetupCardProps['employees'];
}) {
  const { t } = useTranslation('chat');
  const [query, setQuery] = useState('');
  const filtered = otherReviewTeams(projects, query);
  const name = (p: Project) => (
    <>
      <TeamIcon className="size-4" />
      <b className="truncate">{p.displayName || p.name}</b>
      {p.displayName && p.displayName !== p.name && (
        <span className="alias truncate">{picked ? '（' + p.name + '）' : p.name}</span>
      )}
    </>
  );
  return (
    <div className="pr-adapt-panel">
      <div className="pr-sub-hd">
        <button type="button" className="tx-b" disabled={busy} onClick={() => pick()}>
          <ArrowLeftIcon className="size-3.5" />
          {t('peerReview.setup.back')}
        </button>
        <span className="sub-t">{t('peerReview.setup.adapt')}</span>
      </div>
      {picked ? (
        <div className="pr-picked-bar">
          {name(picked)}
          <span className="sp" />
          <button type="button" className="tx-b" disabled={busy} onClick={() => pick(null)}>
            {t('peerReview.setup.change')}
          </button>
        </div>
      ) : (
        <>
          <div className="pr-search-box">
            <SearchIcon className="size-4" />
            <input
              autoComplete="off"
              value={query}
              placeholder={t('peerReview.setup.placeholder')}
              aria-label={t('peerReview.setup.search')}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button type="button" aria-label={t('peerReview.setup.clear')} onClick={() => setQuery('')}>
                <CloseIcon className="size-3.5" />
              </button>
            )}
          </div>
          <div
            className="pr-team-list"
            role="listbox"
            aria-label={t('peerReview.setup.list')}
            onKeyDown={moveMenuFocus}
          >
            {filtered.map((p) => (
              <button
                type="button"
                key={p.id}
                role="option"
                aria-selected={false}
                className="pr-team-opt"
                onClick={() => pick(p)}
              >
                {name(p)}
                <span className="cnt">
                  {t('peerReview.setup.members', {
                    count:
                      employees?.filter((e) => e.teamAgentId === p.id || e.teamAgentId === p.agentId)
                        .length ?? 0,
                  })}
                </span>
              </button>
            ))}
            {!filtered.length && <div className="pr-no-hit">{t('peerReview.setup.noHit')}</div>}
          </div>
        </>
      )}
    </div>
  );
}
