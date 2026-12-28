import { invoke } from '@tauri-apps/api/core';
import { getMailSettings, type MailSettingsState } from '@/config/services/mailAccountService';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { useConfigDataOptional } from '@/config/useConfigData';
import { useEffect, useState } from 'react';
import CustomSelect from '@/components/CustomSelect';
import {
  center,
  profile,
  sections,
  sources,
  type AI,
  type Data,
  type Row,
  type Run,
  type Team,
} from './memoryModel';
import { plugins } from './memoryNavigation';
import { knowledgeClient } from './knowledgeClient';
export function Avatar({ id }: { id?: string }) {
  const config = useConfigDataOptional();
  return (
    <WorkspaceIcon
      icon={config?.projects.find((p) => p.id === id)?.icon}
      size={22}
      className="mr-2 shrink-0"
    />
  );
}
export function Me({
  data,
  edit,
  editing,
  run,
}: {
  data: Data;
  edit: (k: string) => void;
  editing: string;
  run: Run;
}) {
  const p = data.profiles.find((x) => x.global);
  return (
    <>
      <h2>我</h2>
      {p &&
        Object.entries(sections).map(([k, title]) => {
          const locked = p.lockedSections?.includes(k) ?? false;
          return (
            <article className="group" key={k}>
              <div className="flex items-center justify-between">
                <strong>{title}</strong>
                {!p.conflict && !p.rolledBack && (
                  <div className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      onClick={() => void run(() => profile(p, 'lock', { section: k, locked: !locked }))}
                    >
                      {locked ? '解锁' : '锁定'}
                    </button>
                    <button onClick={() => edit(k)}>编辑</button>
                  </div>
                )}
              </div>
              {editing === k ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const text = new FormData(e.currentTarget).get('text');
                    void run(() => profile(p, 'edit', { section: k, text, locked: true }));
                  }}
                >
                  <textarea autoFocus name="text" defaultValue={p.sections[k]} />
                  <button>保存</button>
                  <button type="button" onClick={() => edit('')}>
                    取消
                  </button>
                </form>
              ) : (
                <p>{p.sections[k] || '—'}</p>
              )}
            </article>
          );
        })}
      <h2>各团队画像副本</h2>
      {data.profiles
        .filter((x) => !x.global)
        .map((x) => (
          <details key={x.identity}>
            <summary>
              <Avatar id={x.workspaceIds?.[0]} />
              {x.teamName} · 03-USER.md · 只读副本
            </summary>
            <p>{x.body}</p>
          </details>
        ))}
    </>
  );
}
export function AiView({ id }: { id: string }) {
  const [ai, set] = useState<AI>();
  const [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void center<AI>('ai_view', { workspaceId: id }).then(
      (v) => {
        if (active) set(v);
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, [id]);
  const s = ai?.searchable;
  return (
    <>
      <h2>AI 视角</h2>
      <small>修改后新会话生效</small>
      {error && <p role="alert">读取失败</p>}
      <h2>开工即读</h2>
      {ai?.startupBlocks.map((b) => (
        <article key={b.path}>
          <small>{b.path}</small>
          <p>{b.content}</p>
        </article>
      ))}
      {s && (
        <>
          <h2>按需可搜</h2>
          <p>
            专题 {s.topics.length} · 日志 {s.journals.length} · 本团队编目 {s.catalog.length}
          </p>
          <p>绑定知识库 {s.boundKnowledgeBases.length}</p>
          {s.boundKnowledgeBases.map((b, i) => (
            <p key={i}>
              {b.name} · {b.readySourceCount}
            </p>
          ))}
          {s.externalSources.map((f) => (
            <article key={f.sourceId}>
              {sources[f.sourceId]} · {f.authorized ? '已授权' : '未授权'} ·{' '}
              {f.authorized ? f.readableCount : 0}
              {f.viaKnowledgeBases?.map((k) => (
                <p key={k.name}>通过知识库 · {k.name}</p>
              ))}
            </article>
          ))}
        </>
      )}
    </>
  );
}
export function EditEntry({
  item,
  run,
  teams,
  canChangeScope,
}: {
  item: Row;
  run: Run;
  teams: Team[];
  canChangeScope: boolean;
}) {
  const [text, set] = useState(item.text);
  const [locked, lock] = useState(true);
  const [scope, change] = useState('');
  const [target, copy] = useState('');
  const file = item.origin === 'team_file';
  return (
    <>
      <h2>编辑</h2>
      <p>
        归属 · {item.teamName || teams.find((t) => t.value === item.owner)?.label || item.owner || '资料库'}
      </p>
      {file ? (
        <>
          <CustomSelect
            value={target}
            placeholder="选择其他团队"
            options={teams.filter((t) => t.value !== item.owner)}
            onChange={copy}
          />
          <button
            disabled={!target}
            onClick={() =>
              void run(() =>
                center('copy_to_team', {
                  id: item.id,
                  revision: item.revision,
                  targetWorkspaceId: target.slice(5),
                }),
              )
            }
          >
            复制到其他团队…
          </button>
        </>
      ) : (
        canChangeScope && (
          <CustomSelect
            value={scope}
            onChange={change}
            placeholder="保留当前范围"
            options={[
              { value: 'user', label: '用户级' },
              { value: 'private', label: '仅自己' },
              { value: 'library', label: '原资料库权限' },
            ]}
          />
        )
      )}
      <textarea value={text} onChange={(e) => set(e.target.value)} />
      <label>
        <input type="checkbox" checked={locked} onChange={(e) => lock(e.target.checked)} />
        锁定
      </label>
      <button
        className="mem-primary"
        disabled={!text.trim()}
        onClick={() =>
          void run(async () => {
            await center('edit', {
              id: item.id,
              revision: item.revision,
              text,
              locked,
            });
            if (scope) await center('scope', { id: item.id, scope });
          })
        }
      >
        保存
      </button>
    </>
  );
}
export function FeedHeader({
  data,
  source,
  settings,
  run,
}: {
  data: Data;
  source: string;
  settings: () => void;
  run: Run;
}) {
  const f = data.feeds.find((x) => x.id === source);
  const allowed = data.access.grants[source]?.teamIds ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2>{sources[source]}</h2>
        {f && (
          <>
            <span className="text-xs">
              <i
                className="sdot"
                style={{
                  background: f.enabled ? 'var(--success)' : 'var(--ink-subtle)',
                }}
              />
              {f.enabled ? '流入中' : '已暂停'}
            </span>
            <button onClick={() => void run(() => knowledgeClient.setFeedEnabled(f.id, !f.enabled))}>
              {f.enabled ? '暂停' : '恢复'}
            </button>
            <button onClick={settings}>来源设置</button>
          </>
        )}
      </div>
      {f && (
        <small>
          可查询 ·{' '}
          {data.teams
            .filter((t) => allowed.includes(t.value.slice(5)))
            .map((t) => t.label)
            .join('、') || '暂无团队'}
        </small>
      )}
    </>
  );
}
export function Grants({ data, source, run }: { data: Data; source: string; run: Run }) {
  const allowed = data.access.grants[source]?.teamIds ?? [];
  return (
    <>
      <h2>来源设置</h2>
      {data.teams.map((team) => {
        const id = team.value.slice(5),
          checked = allowed.includes(id);
        return (
          <article key={id} className="flex justify-between">
            {team.label}
            <button
              className="settings-switch"
              role="switch"
              aria-label={team.label}
              aria-checked={checked}
              onClick={() =>
                void run(() =>
                  center('set_source_grant', {
                    sourceId: source,
                    teamIds: checked ? allowed.filter((i) => i !== id) : [...allowed, id],
                  }),
                )
              }
            />
          </article>
        );
      })}
      {data.access.knowledgeBases
        ?.filter((b) => b.includedFeeds.includes(source))
        .map((b) => (
          <p key={b.name}>
            知识库授权 · {b.name} · {b.teamIds.length} 个团队
          </p>
        ))}
      <button onClick={plugins}>连接与账号 → 插件中心 ↗</button>
    </>
  );
}
export function SearchResults({
  data,
  query,
  tab,
  inspect,
}: {
  data: Data;
  query: string;
  tab: number;
  inspect: (r: Row) => void;
}) {
  const [all, toggle] = useState(false);
  const [hits, set] = useState<Awaited<ReturnType<typeof knowledgeClient.search>>['hits']>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const ids = (await knowledgeClient.list()).map((b) => b.id);
        const result = ids.length ? (await knowledgeClient.search(ids, [query])).hits : [];
        if (active) set(result);
      } catch {
        if (active) fail(true);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);
  const matches = data.rows.filter((r) =>
    (r.title + ' ' + r.text).toLowerCase().includes(query.toLowerCase()),
  );
  const groups = [
    matches.filter((r) => !['plaud', 'record'].includes(r.feed ?? '')),
    hits,
    matches.filter((r) => ['plaud', 'record'].includes(r.feed ?? '')),
  ];
  return (
    <>
      <button aria-pressed={!all} onClick={() => toggle(false)}>
        当前分区 ({groups[tab].length})
      </button>
      <button aria-pressed={all} onClick={() => toggle(true)}>
        全部 ({groups.reduce((n, g) => n + g.length, 0)})
      </button>
      {groups.map(
        (group, i) =>
          (all || tab === i) && (
            <section key={i}>
              <h2>{['智能体记忆', '用户知识库', '外部插件'][i]}</h2>
              {failed && i === 1 && '检索失败'}
              {group.map((r, j) => (
                <article key={j}>
                  {'snippet' in r ? (
                    <>
                      <strong>{r.title}</strong>
                      <p>{r.snippet}</p>
                      <small>{r.reference}</small>
                    </>
                  ) : (
                    <button onClick={() => inspect(r)}>{r.title}</button>
                  )}
                </article>
              ))}
            </section>
          ),
      )}
    </>
  );
}

export function MailView({ source }: { source: string }) {
  const [state, set] = useState<MailSettingsState>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void getMailSettings().then(
      (s) => {
        if (active) set(s);
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const account = state?.accounts?.find((a) => a.name === sources[source]);
  return (
    <>
      <p>服务器实时直查 · 未存本地</p>
      <small>
        {failed
          ? '连接状态不可用'
          : !state
            ? '读取中…'
            : account?.reauthorizationRequired
              ? '需重新授权'
              : account?.enabled
                ? '已启用'
                : '未启用'}
      </small>
      <button onClick={plugins}>插件中心 ↗</button>
      {state?.accessPolicy && (
        <p>同团队委派读取 · {state.accessPolicy.allowSameTeamDelegation ? '已允许' : '已关闭'}</p>
      )}
      <h2>已收录</h2>
      <small>暂无可显示的手动收录记录</small>
    </>
  );
}
export function FeedActions({ row, run }: { row: Row; run: Run }) {
  const [bases, set] = useState<Team[]>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void knowledgeClient.list().then(
      (bs) => {
        if (active) set(bs.map((b) => ({ value: b.id, label: b.name })));
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  return (
    <>
      <button onClick={() => void run(() => center('scope', { id: row.id, scope: 'private' }))}>
        仅自己
      </button>
      {failed ? (
        '知识库读取失败'
      ) : (
        <CustomSelect
          value=""
          options={bases}
          placeholder="存入知识库"
          onChange={(v) => void run(() => knowledgeClient.pinSource(v, row.id))}
        />
      )}
    </>
  );
}
export function NewEntry({ run, team }: { run: Run; team?: Team }) {
  const [text, set] = useState('');
  const [message, report] = useState('');
  return (
    <>
      <h2>新建记忆 · {team?.label}</h2>
      <textarea aria-label="新建记忆" value={text} onChange={(e) => set(e.target.value)} />
      <button
        disabled={!text.trim() || !team}
        onClick={async () => {
          const preview = await center<import('./memoryModel').Preview>('external_preview', { text }).catch(
            () => undefined,
          );
          const item = preview?.items[0];
          if (
            !item ||
            preview?.items.length !== 1 ||
            item.duplicateOf ||
            item.flags.length ||
            preview.filteredSensitiveCount ||
            preview.failures.length
          ) {
            report('请填写一条未重复且不含敏感信息的记忆');
            return;
          }
          await run(async () => {
            const staged = await center<import('./memoryModel').Preview>('external_stage', { text });
            const created = staged.items[0];
            if (!created || created.id !== item.id || created.duplicateOf || created.flags.length)
              throw Error();
            await center('candidate_approve', { id: created.id, owner: team?.value });
          });
        }}
      >
        保存到本团队
      </button>
      <p role="status">{message}</p>
    </>
  );
}

export function Original({ kb, id, revision }: { kb: string; id: string; revision: string }) {
  const [raw, set] = useState<string>();
  const [failed, fail] = useState(false);
  return (
    <>
      <button
        onClick={async () => {
          try {
            const text = await invoke<string | null>('memory_vault_read', { kb, source: id, revision });
            if (text === null) fail(true);
            else set(text);
          } catch {
            fail(true);
          }
        }}
      >
        查看原文
      </button>
      {failed && <small>原文不可用</small>}
      {raw && <p>{raw}</p>}
    </>
  );
}
