import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEmployeeCapsules, type Capsule } from '@/api/employeeCapsules';
import { matterList, subscribeMatterChanged } from '@/api/matterClient';
import type { MatterRecord } from '../../../shared/types/matter';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { TeamIcon } from '@/components/icons';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity, type SessionActivity } from '@/hooks/useSessionActivity';
import { usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { formatTime } from '@/utils/taskCenterUtils';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { stripSystemWrapper } from '../../../shared/sessionTitle';

import { TeamBoardPixel, poses, usePixelBoard } from './TeamBoardPixel';

export type MemberStatus = Capsule['status'] | 'completed' | 'idle';

const CLOCK_TICK_MS = 60_000;

/** A question outranks a failure, a failure outranks progress, progress outranks waiting. */
function resolveMemberStatus(activity: SessionActivity | undefined, capsule: Capsule | undefined): MemberStatus {
  if (activity === 'waiting_for_user' || capsule?.status === 'needs_you') return 'needs_you';
  if (activity === 'error' || capsule?.status === 'error') return 'error';
  if (activity === 'running' || capsule?.status === 'working') return 'working';
  if (capsule) return capsule.status;
  return activity === 'completed' ? 'completed' : 'idle';
}

const RECENT_MS = 30 * 60_000;
const key = 'workspaceFiles.directory.teamBoard';

function publicText(raw = '') {
  const text = stripSystemWrapper(raw).trim();
  if (
    /^(?:<|&lt;|\[\s*[{"]|\{\s*"|\$\s+|#!|(?:powershell|pwsh|cmd|bash|node|npm|git|cargo)\s)|agenteam-session-event|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-z]:[\\/]|(?:^|[\s\x60"'(（：])(?:~?\/(?=\S)|\\\\)|\x60\x60\x60/i.test(
      text,
    )
  )
    return '';
  return text;
}

function useBoardMatters(enabled: boolean) {
  const [items, setItems] = useState<MatterRecord[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      // A failed read says nothing about whether a pending question was resolved.
      const next = await matterList().catch(() => null);
      if (request === generation && next !== null) setItems(next);
    };
    const unsubscribe = subscribeMatterChanged(refresh);
    const controller = new AbortController();
    if (isTauriEnvironment()) {
      void listenWithCleanup('matter:changed', refresh, controller.signal);
    }
    void refresh();
    return () => {
      generation++;
      controller.abort();
      unsubscribe();
    };
  }, [enabled]);
  return items;
}

export function TeamBoard(props: React.ComponentProps<typeof TeamBoardContent>) {
  return <TeamBoardContent key={props.teamAgentIds[0]} {...props} />;
}

function TeamBoardContent({
  agentDir,
  teamAgentIds,
  sessionId,
  onOpenSession,
}: {
  agentDir: string;
  teamAgentIds: readonly string[];
  sessionId?: string | null;
  onOpenSession?: (sessionId: string, title: string) => void;
}) {
  const { t } = useTranslation('chat');
  const employees = useEmployees();
  const activity = useSessionActivity();
  const capsules = useEmployeeCapsules(employees);
  const [now, setNow] = useState(() => new Date());

  // Re-evaluate recency and decision expiry without polling the store.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const members = useMemo(() => {
    const team = employees.filter((employee) => teamAgentIds.includes(employee.teamAgentId));
    return [
      ...team.filter((employee) => isLeaderEmployee(employee)),
      ...team.filter((employee) => !isLeaderEmployee(employee)),
    ];
  }, [employees, teamAgentIds]);

  const { sessions } = usePassiveWorkspaceSessions([agentDir]);
  const byId = useMemo(() => new Map(sessions.map((item) => [item.id, item])), [sessions]);
  const matters = useBoardMatters(members.length > 1);
  const storageKey = 'teamBoard.view.' + teamAgentIds[0];
  const [expanded, setExpanded] = useState(false);
  const [list, setList] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === 'list';
    } catch {
      return false;
    }
  });
  function selectView(next: boolean) {
    try {
      localStorage.setItem(storageKey, next ? 'list' : 'desks');
      setList(next);
    } catch {
      setList(false);
    }
  }

  const rows = members.map((employee) => {
    const capsule = capsules[employee.activeSessionId];
    const session = byId.get(employee.activeSessionId);
    const time = session?.lastActiveAt || employee.updatedAt;
    return {
      employee,
      session,
      time,
      age: now.getTime() - Date.parse(time),
      count: capsule?.count ?? 0,
      status: resolveMemberStatus(activity.get(employee.activeSessionId), capsule),
    };
  });
  const recent = new Set(
    rows
      .filter((row) => row.status === 'completed' && row.age >= 0 && row.age <= RECENT_MS)
      .sort((a, b) => a.age - b.age)
      .slice(0, 3),
  );
  const history = rows.filter((row) => row.status === 'idle' || (row.status === 'completed' && !recent.has(row)));
  const active = rows.filter((row) => !history.includes(row));
  // Streaming previews can change many times per frame. Only scene changes reset observation.
  const sceneKey = JSON.stringify([
    list,
    expanded,
    sessionId,
    active.map((row) => row.employee.id),
    ...rows.map(({ employee, session, status }) => [
      employee.id,
      isLeaderEmployee(employee),
      status,
      employee.activeSessionId,
      session?.model || employee.defaultTarget?.model,
    ]),
  ]);
  const { root, wide } = usePixelBoard(sceneKey);

  if (members.length <= 1) {
    return (
      <div
        data-testid="team-board"
        className="flex h-full flex-col items-center justify-center gap-2 px-6 text-sm text-[var(--ink-muted)]"
      >
        <TeamIcon className="h-5 w-5" />
        {t('workspaceFiles.directory.teamBoard.empty')}
      </div>
    );
  }

  const decisions = matters.flatMap((matter) => {
    if (
      !teamAgentIds.includes(matter.teamId) ||
      matter.confidenceTier !== 'confirmed' ||
      matter.status !== 'needs_me' ||
      (matter.snoozedUntilMs ?? 0) > now.getTime()
    )
      return [];
    const decision = (matter.decisions ?? []).find(
      (item) => item.status === 'pending' && (item.expiresAtMs ?? Infinity) > now.getTime(),
    );
    if (!decision) return [];
    const source = decision.sourceSessionId || matter.sourceAnchor?.sessionId;
    const member =
      members.find((person) => person.activeSessionId === source) ??
      members.find(
        (person) =>
          capsules[person.activeSessionId]?.matterId === matter.id &&
          capsules[person.activeSessionId]?.status === 'needs_you',
      ) ??
      members.find((person) => person.id === matter.ownerEmployeeId);
    if (!member) return [];
    return [
      {
        id: matter.id,
        member,
        target: source || member.activeSessionId,
        prompt: publicText(decision.prompt) || publicText(matter.title) || t(`${key}.status.needs_you`),
      },
    ];
  });
  const working = rows.filter((row) => row.status === 'working').length;
  const waiting = new Set(rows.filter((row) => row.status === 'needs_you').map((row) => row.employee.id));
  for (const item of decisions) waiting.add(item.member.id);

  const columns = wide ? 3 : 2;
  const vacancies =
    (columns - (active.filter((row) => !isLeaderEmployee(row.employee)).length % columns)) % columns;
  function personFor({ employee, session, status }: (typeof rows)[number]) {
    return {
      leader: isLeaderEmployee(employee),
      status,
      model: session?.model || employee.defaultTarget?.model,
      current: employee.activeSessionId === sessionId,
    };
  }
  function renderMember(row: (typeof rows)[number], compact: boolean) {
    const { employee, session, status, count, time } = row;
    const person = personFor(row);
    const { leader, current, model } = person;
    const room = !compact && !list;
    const narrow = room && wide && !leader;
    const label = t(`${key}.status.${status}`, { count });
    const preview = publicText(session?.lastMessagePreview);
    const tone = poses[status].tone;
    const textTone = current ? (tone === 'ink-muted' ? 'ink-secondary' : 'ink') : tone;
    const stamp = (
      <time className="text-xs tabular-nums text-[var(--ink-secondary)]">{formatTime(time, now)}</time>
    );
    const icon = model ? <ModelVendorIcon modelId={model} className="size-[18px] shrink-0" /> : null;
    const pixel = (
      <TeamBoardPixel
        person={person}
        kind={compact ? 'guest' : room ? 'room' : 'list'}
        board={room && leader ? active.map((item) => item.status) : undefined}
        narrow={narrow}
      />
    );
    const layout = compact
      ? 'flex flex-col items-center rounded-lg p-1 text-center'
      : room
        ? 'flex flex-col bg-[var(--paper)] text-left'
        : 'flex min-h-14 items-center gap-2 rounded-[10px] px-2 py-1 text-left';
    return (
      <button
        type="button"
        key={employee.id}
        data-member-kind={leader ? 'leader' : 'member'}
        data-member-status={status}
        aria-current={current || undefined}
        onClick={() => {
          if (!current) onOpenSession?.(employee.activeSessionId, employee.name);
        }}
        className={`group min-w-0 text-[var(--ink)] focus-visible:z-10 focus-visible:outline-offset-[-2px] ${layout} ${room && leader ? 'col-span-full' : ''} ${!room ? (current ? 'bg-[var(--selected-bg)]' : 'hover:bg-[var(--hover-bg)]') : ''}`}
      >
        {room ? (
          <span className="relative block w-full overflow-hidden bg-[var(--px-wall)]">
            {pixel}
            {icon && (
              // Qwen's fixed deep blue needs a light surface even in dark mode.
              <span className="absolute left-2 top-2 rounded bg-[var(--paper-elevated)] ring-1 ring-[var(--line)] dark:has-[[data-vendor=qwen]]:bg-[var(--ink)]">
                {icon}
              </span>
            )}
            <span className="absolute right-1 top-1 rounded bg-[var(--px-wall)] px-0.5 leading-4">{stamp}</span>
          </span>
        ) : (
          pixel
        )}
        <span
          className={`block min-w-0 flex-1 text-xs ${room ? `w-full pb-3 pt-2 ${narrow ? 'px-1.5' : 'px-2'} ${current ? 'bg-[var(--selected-bg)]' : 'group-hover:bg-[var(--hover-bg)]'}` : compact ? 'w-full' : ''}`}
        >
          <span className="flex items-center gap-1">
            {list && !compact && icon}
            <span
              title={employee.name}
              className={`min-w-0 flex-1 font-semibold ${compact ? 'line-clamp-2 [overflow-wrap:anywhere]' : narrow ? 'truncate text-[length:calc((var(--text-xs)+var(--text-sm))/2)]' : 'truncate text-sm'}`}
            >
              {employee.name}
            </span>
            {list && !compact && stamp}
          </span>
          <span style={{ color: 'var(--' + textTone + ')' }}>
            {current && tone !== 'ink-muted' && (
              <span
                aria-hidden
                className="mr-1 inline-block size-1.5 rounded-full align-middle"
                style={{ backgroundColor: 'var(--' + tone + ')' }}
              />
            )}
            {label}
          </span>
          {!compact && preview && (
            <span
              title={preview}
              className="mt-0.5 line-clamp-2 text-[var(--ink-secondary)] [overflow-wrap:anywhere]"
            >
              {preview}
            </span>
          )}
        </span>
      </button>
    );
  }

  return (
    <div ref={root} data-testid="team-board" className="flex h-full min-h-0 flex-col">
      <div
        data-testid="team-board-summary"
        className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1 text-xs text-[var(--ink-secondary)]"
      >
        <span>{t(`${key}.members`, { count: members.length })}</span>
        <span>{t(`${key}.working`, { count: working })}</span>
        <span>{t(`${key}.awaiting`, { count: waiting.size })}</span>
        <div className="ml-auto flex rounded-lg bg-[var(--hover-bg)] p-0.5">
          {[false, true].map((next) => (
            <button
              type="button"
              key={String(next)}
              aria-pressed={list === next}
              aria-label={t(next ? `${key}.listView` : `${key}.deskView`)}
              onClick={() => selectView(next)}
              className="focus-visible:outline-2 focus-visible:outline-[var(--ink)] rounded-md px-1.5 py-1 aria-pressed:bg-[var(--selected-bg)] aria-pressed:text-[var(--ink)]"
            >
              {t(next ? `${key}.list` : `${key}.desks`)}
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3">
        {decisions.map(({ id, member, target, prompt }) => (
          <button
            type="button"
            key={id}
            data-testid="board-decision"
            disabled={!onOpenSession || target === sessionId}
            onClick={() => onOpenSession?.(target, member.name)}
            className="focus-visible:outline-2 focus-visible:outline-[var(--ink)] block w-full mb-2 rounded-xl border border-[var(--line)] p-3 text-left text-sm text-[var(--ink)]"
          >
            <span className="flex items-start gap-2 font-medium [overflow-wrap:anywhere]">
              <span aria-hidden className="mt-1.5 size-[7px] shrink-0 rounded-full bg-[var(--error)]" />
              {prompt}
            </span>
            {onOpenSession && target !== sessionId && (
              <span className="ml-[15px] mt-2.5 inline-flex h-8 items-center rounded-lg border border-[var(--line)] px-3 hover:bg-[var(--hover-bg)]">
                {t(`${key}.decide`)}
              </span>
            )}
          </button>
        ))}
        {active.length > 0 && (
          <section
            aria-label={t(`${key}.active`)}
            className={
              list
                ? ''
                : `grid gap-px overflow-hidden rounded-xl border border-[var(--px-trim)] bg-[var(--px-trim)] ${wide ? 'grid-cols-3' : 'grid-cols-2'}`
            }
          >
            {active.map((row) => renderMember(row, false))}
            {!list &&
              Array.from({ length: vacancies }, (_, index) => (
                <span key={index} aria-hidden data-vacant className="bg-[var(--paper)]">
                  <TeamBoardPixel kind="room" />
                </span>
              ))}
          </section>
        )}
        {history.length > 0 && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="focus-visible:outline-2 focus-visible:outline-[var(--ink)] block w-full border-t border-[var(--line)] text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)]"
          >
            {!list && <TeamBoardPixel kind="tea" guests={history.slice(0, 12).map(personFor)} />}
            <span className="flex items-center justify-between py-3">
              <span>{t(`${key}.lounge`)}</span>
              {t(`${key}.history`, { count: history.length })}
              <span aria-hidden>{expanded ? '−' : '+'}</span>
            </span>
          </button>
        )}
        {expanded && (
          <div className="grid grid-cols-3 gap-1 p-1">{history.map((row) => renderMember(row, true))}</div>
        )}
      </div>
    </div>
  );
}
