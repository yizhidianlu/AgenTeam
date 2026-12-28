import { useState } from 'react';
import CustomSelect from '@/components/CustomSelect';
import { open } from '@tauri-apps/plugin-dialog';
import { copyPlainText } from '@/utils/clipboard';
import {
  center,
  profile,
  sections,
  type Data,
  type Preview,
  type Profile,
  type Row,
  type Run,
} from './memoryModel';
// Official provider marks from the bundled model-icons collection.
import claude from '@/assets/model-icons/claude-color.svg';
import gemini from '@/assets/model-icons/gemini-color.svg';
import doubao from '@/assets/model-icons/doubao-color.svg';
import qwen from '@/assets/model-icons/qwen-color.svg';
import openai from '@/assets/model-icons/openai.svg';
const models: Record<string, string> = {
  ChatGPT: openai,
  Claude: claude,
  Gemini: gemini,
  通义: qwen,
  豆包: doubao,
  其他: '',
};
export function ImportWizard({ run }: { run: Run }) {
  const [source, choose] = useState('');
  const [text, set] = useState('');
  const [path, file] = useState('');
  const [preview, show] = useState<Preview>();
  const [message, report] = useState('');
  const input = path ? { filePath: path } : { text };
  const fresh = preview?.items.filter((i) => !i.duplicateOf) ?? [];
  async function attempt(task: () => Promise<void>) {
    report('');
    try {
      await task();
    } catch {
      report('读取失败，请检查内容后重试');
    }
  }
  return (
    <>
      <h2>{!source ? '① 选择来源' : !preview ? '② 导入内容' : '③ 预览确认'}</h2>
      {!source ? (
        <div className="grid grid-cols-2 gap-3">
          {Object.entries(models).map(([name, icon]) => (
            <button className="flex items-center gap-3" key={name} onClick={() => choose(name)}>
              {icon && <img width={22} alt="" src={icon} />}
              {name}
            </button>
          ))}
        </div>
      ) : preview ? (
        <>
          <p>
            新增 {fresh.length} · 重复 {preview.items.length - fresh.length} · 可疑{' '}
            {preview.items.filter((i) => i.flags.length).length} · 敏感过滤{' '}
            {preview.filteredSensitiveCount ?? 0} · 失败 {preview.failures?.length ?? 0}
          </p>
          {preview.items.map((item, index) => (
            <article key={index}>
              {item.flags.length > 0 && <span className="mem-warn">⚠ 可疑</span>}
              {item.duplicateOf && '重复 · '}
              {item.text}
            </article>
          ))}
          <button onClick={() => show(undefined)}>返回</button>
          <button
            disabled={!fresh.length}
            className="mem-primary"
            onClick={() => void run(() => center('external_stage', input))}
          >
            加入待确认
          </button>
        </>
      ) : (
        <>
          <button
            onClick={() => {
              choose('');
              file('');
              set('');
              report('');
            }}
          >
            返回
          </button>
          {source}
          {source === 'Claude' && (
            <button
              onClick={() =>
                void attempt(async () => {
                  const p = await open({
                    multiple: false,
                    filters: [{ name: 'Claude', extensions: ['zip', 'json', 'md'] }],
                  });
                  if (typeof p === 'string') file(p);
                })
              }
            >
              导出文件
            </button>
          )}
          {path ? (
            <p>
              {path}
              <button onClick={() => file('')}>改用粘贴</button>
            </p>
          ) : (
            <>
              <button
                onClick={() =>
                  void attempt(async () => {
                    await copyPlainText(await center<string>('external_prompt_template'));
                    report('已复制');
                  })
                }
              >
                复制提取提示词
              </button>
              <textarea
                aria-label="粘贴记忆"
                placeholder="粘贴记忆"
                value={text}
                onChange={(e) => set(e.target.value)}
              />
            </>
          )}
          <button
            className="mem-primary"
            disabled={!path && !text.trim()}
            onClick={() => void attempt(async () => show(await center<Preview>('external_preview', input)))}
          >
            预览
          </button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </>
  );
}
export function queue(data: Data) {
  const global = data.profiles.find((p) => p.global);
  return [
    ...data.candidates.map((c) => ({
      id: c.id,
      text: c.text,
      kind: '外部 AI',
      unsafe: c.flags.length > 0,
      decide: (yes: boolean, owner: string) =>
        center(yes ? 'candidate_approve' : 'candidate_dismiss', {
          id: c.id,
          owner,
        }),
    })),
    ...data.rows
      .filter((r) => r.state === 'pending')
      .map((r) => ({
        id: r.id,
        text: r.text || r.title,
        kind: '来源',
        unsafe: false,
        decide: (yes: boolean, owner: string) => center(yes ? 'approve' : 'dismiss', { id: r.id, owner }),
      })),
    ...(global && !global.rolledBack && !global.conflict
      ? data.proposals.map(({ operationId, section, text }) => ({
          id: operationId,
          text: sections[section] + ' · ' + text,
          kind: '画像',
          unsafe: false,
          decide: (yes: boolean) =>
            profile(global, yes ? 'approve' : 'reject', {
              operationId,
              section,
            }),
        }))
      : []),
  ];
}
export function conflicts(data: Data) {
  return [...data.rows.filter((r) => r.state === 'conflict'), ...data.profiles.filter((p) => p.conflict)];
}
export function Review({
  data,
  run,
  merge,
  inspect,
  filter,
  setFilter,
}: {
  data: Data;
  run: Run;
  merge: (r: Row | Profile) => void;
  inspect: (value: string) => void;
  filter: string;
  setFilter: (v: string) => void;
}) {
  const [owners, assign] = useState<Record<string, string>>({});
  const [selected, select] = useState<string[]>([]);
  const rows = queue(data).filter((i) => filter === '全部' || filter === i.kind);

  const sourceById = new Map(data.rows.map((r) => [r.id, r.feed]));
  function optionsFor(i: (typeof rows)[number]) {
    const feed = i.kind === '来源' ? sourceById.get(i.id) : undefined;
    if (feed === 'record' || feed === 'plaud') {
      const allowed = data.access.grants[feed]?.teamIds ?? [];
      return data.teams.filter((team) => allowed.includes(team.value.slice(5)));
    }
    const user = { value: 'user', label: '用户级' };
    return i.kind === '画像' ? [user] : [user, ...data.teams];
  }
  const picked = rows.filter((i) => !i.unsafe && selected.includes(i.id));
  const valid = (i: (typeof rows)[number]) =>
    !i.unsafe && optionsFor(i).some((t) => t.value === owners[i.id]);

  return (
    <>
      <h2>待确认</h2>
      <div className="mem-pills">
        {['全部', '画像', '外部 AI', '来源', '冲突'].map((k) => (
          <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
            {k}
          </button>
        ))}
      </div>
      {rows.map((i) => (
        <article key={i.id}>
          <div className="flex gap-2">
            {i.unsafe ? (
              <span className="mem-warn">⚠ 可疑</span>
            ) : (
              <input
                type="checkbox"
                aria-label={'选择 ' + i.text}
                checked={selected.includes(i.id)}
                onChange={(e) =>
                  select(e.target.checked ? [...selected, i.id] : selected.filter((id) => id !== i.id))
                }
              />
            )}
            <p>{i.text}</p>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            {!i.unsafe && (
              <>
                <div
                  className={owners[i.id] ? '' : 'rounded-lg border border-dashed border-[var(--ink-muted)]'}
                >
                  <CustomSelect
                    ariaLabel="选择归属"
                    value={owners[i.id] ?? ''}
                    placeholder={optionsFor(i).length ? '选择归属' : '请先授权团队'}
                    options={optionsFor(i)}
                    onChange={(v) => assign({ ...owners, [i.id]: v })}
                  />
                </div>
                <button
                  disabled={!valid(i)}
                  className="mem-primary"
                  onClick={() => void run(() => i.decide(true, owners[i.id]))}
                >
                  收录
                </button>
              </>
            )}
            <button onClick={() => void run(() => i.decide(false, ''))}>忽略</button>
            <button onClick={() => inspect(i.text)}>查看</button>
          </div>
        </article>
      ))}
      {['全部', '冲突'].includes(filter) &&
        conflicts(data).map((c) => (
          <article key={'identity' in c ? c.identity : c.id}>
            {'identity' in c ? c.teamName || '我' : c.title} <span className="mem-warn">有冲突</span>
            <button onClick={() => merge(c)}>对照合并</button>
          </article>
        ))}
      <button
        disabled={!picked.length || !picked.every(valid)}
        onClick={() =>
          void run(async () => {
            const batches = new Map<string, string[]>();
            for (const i of picked) {
              const owner = owners[i.id];
              if (i.kind === '外部 AI') batches.set(owner, [...(batches.get(owner) ?? []), i.id]);
              else await i.decide(true, owner);
            }
            for (const [owner, ids] of batches) await center('candidate_batch_approve', { ids, owner });
            select([]);
          })
        }
      >
        收录所选
      </button>
    </>
  );
}
export function Merge({ item, run }: { item: Profile | Row; run: Run }) {
  const current = 'identity' in item ? item.body : item.lockedText;
  const next = 'identity' in item ? item.external : item.text;
  const [text, set] = useState(current ?? '');
  function resolve(resolution: string) {
    void run(() =>
      center('resolve_conflict', {
        ...('identity' in item
          ? {
              identity: item.identity,
              expected: item.expected,
              version: item.version,
            }
          : { id: item.id, revision: item.revision }),
        resolution,
        text,
      }),
    );
  }
  return (
    <>
      <h2>对照合并</h2>
      <div className="grid grid-cols-2 gap-4">
        <div>
          当前<p>{current}</p>
        </div>
        <div>
          新内容<p>{next}</p>
        </div>
      </div>
      <label>
        合并结果
        <textarea value={text} onChange={(e) => set(e.target.value)} />
      </label>
      <button onClick={() => resolve('keep_locked')}>保留当前</button>
      <button disabled={!next} onClick={() => resolve('accept_external')}>
        用新的
      </button>
      <button disabled={!text.trim()} className="mem-primary" onClick={() => resolve('merge')}>
        保存合并
      </button>
    </>
  );
}
