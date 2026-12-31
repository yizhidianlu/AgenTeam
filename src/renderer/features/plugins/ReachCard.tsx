import { useTranslation } from "react-i18next";
import ConfirmDialog from "@/components/ConfirmDialog";
import Tip from "@/components/Tip";
import {
  GlobeIcon,
  InfoIcon,
  RefreshIcon,
  LoaderIcon,
} from "@/components/icons";
import type { HubTeamView } from "@/config/services/hubAccountService";
import { OrgEmblem } from "@/features/account/OrgEmblem";
import { PluginSwitch, PLUGIN_STATUS_DOT_CLASS } from "./pluginVisuals";
import { ReachDetailDrawer } from "./ReachDetailDrawer";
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
  daily_remaining: number | null;
  monthly_remaining: number | null;
}

interface Row extends Preference {
  team_id: string;
}

export function useReachCatalog(generation?: number) {
  const [catalog, setCatalog] = useState<{
    generation: number;
    rows: Row[];
    error?: string;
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
        setCatalog((previous) => ({
          generation,
          rows: previous?.generation === generation ? previous.rows : [],
          error: diagnostic(error),
        }));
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
    error: catalog?.generation === generation ? catalog?.error : undefined,
    refresh,
    toggle,
  };
}

export function ReachCard({
  team,
  organization,
  teamId,
  showTeamName,
  state,
  update,
  refresh,
  catalogError,
}: {
  team: string;
  organization?: HubTeamView;
  teamId?: string;
  showTeamName?: boolean;
  state: Preference;
  update: (active: boolean) => Promise<void>;
  refresh?: () => Promise<void>;
  catalogError?: string;
}) {
  const { t } = useTranslation("settings", { keyPrefix: "plugins.hub.reach" });
  const card = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const summary = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const error = failure ?? (busy ? undefined : catalogError);
  const status = error ? "error" : state.active ? "ready" : "disabled";
  const label = error
    ? t("failed")
    : busy
      ? t("sync")
      : state.active
        ? t("enabled")
        : t("disabled");
  const quota = {
    daily: state.daily_remaining ?? "—",
    monthly: state.monthly_remaining ?? "—",
  };
  const subtitle =
    error ?? (busy ? label : label + " · " + t("summary", quota));
  const dot = (
    <span
      data-reach-status-dot
      aria-hidden
      className={`h-1.5 w-1.5 shrink-0 rounded-full ${busy ? "bg-[var(--status-running)]" : PLUGIN_STATUS_DOT_CLASS[status]}`}
    />
  );
  const org = (
    <span className="flex min-w-0 items-center gap-1.5">
      <OrgEmblem
        name={team}
        slug={organization?.slug}
        seed={organization?.slug || teamId || team}
        teamId={teamId}
        iconMode={organization?.iconMode}
        iconPreset={organization?.iconPreset}
        iconSha256={organization?.iconSha256}
        size={16}
      />
      <span className="truncate">{team}</span>
    </span>
  );
  // ConfirmDialog exposes a content slot but no panel ref or dialog attributes.
  useEffect(() => {
    if (!confirming) return;
    const panel = summary.current?.closest<HTMLElement>(".glass-panel");
    if (!panel) return;
    const previous = trigger.current;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", t("title"));
    panel.tabIndex = -1;
    panel.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [confirming, t]);

  async function run(action: "refresh" | "toggle") {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      if (action === "refresh") await refresh?.();
      else await update(!state.active);
      setConfirming(false);
    } catch (reason) {
      const message = diagnostic(reason);
      console.warn(
        action === "toggle"
          ? "[ReachCard] toggle failed:"
          : "[ReachCard] catalog failed:",
        message,
      );
      setFailure(message);
    } finally {
      setBusy(false);
    }
  }
  const reload = () => void run("refresh");
  const control = (
    <PluginSwitch
      checked={state.active}
      disabled={busy || confirming || !!error}
      ariaLabel={"Agent Reach Cloud · " + team}
      onChange={() => {
        if (!state.active && !state.consent) {
          trigger.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          setConfirming(true);
        } else void run("toggle");
      }}
    />
  );
  const icon = busy ? (
    <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
  ) : (
    <RefreshIcon className="h-3.5 w-3.5" />
  );
  return (
    <>
      <div
        ref={card}
        role="button"
        tabIndex={0}
        data-reach-card={teamId ?? team}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (
            e.target === e.currentTarget &&
            (e.key === "Enter" || e.key === " ")
          ) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`flex h-16 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border bg-[var(--paper-elevated)] px-3 shadow-xs transition-colors hover:border-[var(--line-strong)] ${error ? "border-[color-mix(in_srgb,var(--error)_38%,var(--line))]" : "border-[var(--line)]"} ${!state.active && !busy && !error ? "opacity-75 hover:opacity-100" : ""}`}
      >
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--paper-inset)] text-[var(--accent-cool)]">
          <GlobeIcon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-[var(--ink)]">
            Agent Reach Cloud
          </h3>
          <div
            className={`mt-0.5 flex items-center gap-1.5 text-xs tabular-nums ${error ? "text-[var(--error)]" : "text-[var(--ink-muted)]"}`}
          >
            {dot}
            <span className="min-w-0 truncate">
              {subtitle}
              {showTeamName && team ? " · " + team : ""}
            </span>
          </div>
        </div>
        <div
          className="flex shrink-0 items-center gap-2"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {error ? (
            <button
              type="button"
              onClick={reload}
              disabled={busy || confirming}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2.5 text-xs font-semibold text-[var(--error)] hover:bg-[var(--error-bg)]"
            >
              {icon}
              {t("retry")}
            </button>
          ) : (
            <>
              <Tip label={t("refresh")}>
                <button
                  type="button"
                  aria-label={t("refresh")}
                  disabled={busy || confirming}
                  onClick={reload}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
                >
                  {icon}
                </button>
              </Tip>
              {control}
            </>
          )}
        </div>
      </div>
      {open && (
        <ReachDetailDrawer
          teamId={teamId ?? team}
          org={org}
          quota={quota}
          control={control}
          status={status}
          label={label}
          dot={dot}
          icon={icon}
          busy={busy}
          error={error}
          refresh={reload}
          confirming={confirming}
          close={() => {
            setOpen(false);
            card.current?.focus();
          }}
        />
      )}
      {confirming && (
        <ConfirmDialog
          title={t("title")}
          message={t("notice")}
          confirmText={t("confirm")}
          cancelText={t("cancel")}
          loading={busy}
          onConfirm={() => void run("toggle")}
          onCancel={() => {
            if (!busy) {
              setConfirming(false);
              setFailure(undefined);
            }
          }}
        >
          <div
            ref={summary}
            className="mt-3 space-y-3 text-xs text-[var(--ink-muted)]"
          >
            <div className="space-y-2 rounded-lg bg-[var(--paper-inset)] px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0">{t("org")}</span>
                {org}
              </div>
              <div className="flex justify-between gap-2">
                {t("available")}
                <span className="tabular-nums">{t("quota", quota)}</span>
              </div>
            </div>
            <p className="flex items-start gap-1.5">
              <InfoIcon className="h-3.5 w-3.5 shrink-0" />
              {t("limit")}
            </p>
            {error && (
              <div
                role="alert"
                className="rounded-lg bg-[var(--error-bg)] px-2.5 py-2 text-xs text-[var(--error)]"
              >
                {error}
              </div>
            )}
          </div>
        </ConfirmDialog>
      )}
    </>
  );
}
