import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

// Tauri may also reject with internal errors containing paths or URLs.
const safeMessages = new Set([
  "账号状态已变更，请点击“刷新授权”后重试",
  "登录状态已过期，请重新登录账号",
  "请先登录账号",
  "未获组织授权，请刷新或联系管理员",
  "当前组织未开启该插件或无可用权限，请刷新授权",
  "连接组织服务超时或网络异常，请检查网络后重试",
  "网络出口受限",
  "保存本地插件设置失败，请重试",
  "组织授权状态未知，请刷新",
  "组织服务返回异常，请稍后重试",
  "组织授权刷新失败，请稍后重试",
]);

function diagnostic(error: unknown) {
  const message = error instanceof Error ? error.message : error;
  return typeof message === "string" && safeMessages.has(message)
    ? message
    : "设置失败，请刷新授权";
}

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
  const owner = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    if (generation === undefined) return;
    try {
      const rows = await invoke<Row[]>("cmd_reach_catalog", { generation });
      if (sequence.current === request)
        setCatalog({ generation, rows: rows ?? [] });
    } catch (error) {
      console.warn("[ReachCard] catalog failed:", diagnostic(error));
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
      owner.current += 1;
      invalidate();
    };
  }, [refresh]);
  async function toggle(teamId: string, active: boolean) {
    if (generation === undefined) throw new Error("请先登录账号");
    const account = owner.current;
    await invoke("cmd_reach_toggle", { generation, teamId, active });
    if (owner.current === account) await refresh();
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
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  async function toggle() {
    setBusy(true);
    setErrorMessage(null);
    try {
      await update(!state.active);
      setConfirming(false);
    } catch (error) {
      const message = diagnostic(error);
      console.warn("[ReachCard] toggle failed:", message);
      setErrorMessage(message);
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
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setErrorMessage(null);
              setConfirming(false);
              void refresh?.();
            }}
          >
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
              onClick={() => {
                setConfirming(false);
                setErrorMessage(null);
              }}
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
      {errorMessage && (
        <p role="alert" className="text-xs text-[var(--error)]">
          {errorMessage}
        </p>
      )}
    </article>
  );
}
