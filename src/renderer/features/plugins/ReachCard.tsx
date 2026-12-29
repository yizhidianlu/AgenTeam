import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface Preference {
  active: boolean;
  consent: boolean;
  daily_remaining: number;
  monthly_remaining: number;
}

interface Row extends Preference {
  team_id: string;
}

export function useReachCatalog(generation?: number) {
  const [catalog, setCatalog] = useState<{
    generation: number;
    rows: Row[];
    error?: boolean;
  }>();
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    if (generation === undefined) return;
    try {
      const rows = await invoke<Row[]>("cmd_reach_catalog", { generation });
      if (sequence.current === request)
        setCatalog({ generation, rows: rows ?? [] });
    } catch {
      if (sequence.current === request)
        setCatalog({ generation, rows: [], error: true });
    }
  }, [generation]);
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refresh();
    });
    const invalidate = () => {
      sequence.current += 1;
    };
    return () => {
      cancelled = true;
      invalidate();
    };
  }, [refresh]);
  async function toggle(teamId: string, active: boolean) {
    await invoke("cmd_reach_toggle", { generation, teamId, active });
    await refresh();
  }
  return {
    rows: catalog && catalog.generation === generation ? catalog.rows : [],
    error: catalog?.generation === generation && catalog?.error,
    refresh,
    toggle,
  };
}

export function ReachCard({
  team,
  state,
  update,
  refresh,
}: {
  team: string;
  state: Preference;
  update: (active: boolean) => Promise<void>;
  refresh?: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function toggle() {
    setBusy(true);
    setFailed(false);
    try {
      await update(!state.active);
      setConfirming(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="space-y-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-4 text-sm text-[var(--ink)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1 break-words">
          <h3 className="font-semibold">Agent Reach Cloud</h3>
          <p>
            {team} · {state.active ? "已开启" : "未开启"}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button type="button" disabled={busy} onClick={refresh}>
            刷新授权
          </button>
          <button
            type="button"
            disabled={busy || confirming}
            className="rounded-lg border border-[var(--line)] px-3 py-1.5"
            onClick={() =>
              state.active || state.consent
                ? void toggle()
                : setConfirming(true)
            }
          >
            {state.active ? "关闭" : "开启"}
          </button>
        </div>
      </div>
      <p>
        本人剩余 · 今日 {state.daily_remaining} 次 · 本月{" "}
        {state.monthly_remaining} 次
      </p>
      <p className="text-xs">系统 Codex 不支持组织插件</p>
      {confirming && (
        <div
          role="dialog"
          aria-label="开启 Agent Reach Cloud"
          className="space-y-3 rounded-lg bg-[var(--paper-inset)] p-3"
        >
          <p>搜索词或公开链接将发送至云端，调用会使用组织额度。</p>
          <div className="flex flex-wrap justify-end gap-4">
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              className="font-semibold"
              onClick={toggle}
            >
              确认开启
            </button>
          </div>
        </div>
      )}
      {failed && <p role="alert">设置失败，请刷新授权</p>}
    </article>
  );
}
