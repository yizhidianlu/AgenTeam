import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { CloseIcon, GlobeIcon, InfoIcon } from "@/components/icons";
import OverlayBackdrop from "@/components/OverlayBackdrop";
import { useCloseLayer } from "@/hooks/useCloseLayer";
import { Z_CLASS, Z_LAYER } from "@/utils/zLayers";
import { PLUGIN_STATUS_PILL_CLASS } from "./pluginVisuals";

interface Props {
  teamId: string;
  org: ReactNode;
  quota: { daily: number | string; monthly: number | string };
  control: ReactNode;
  status: "ready" | "disabled" | "error";
  label: string;
  dot: ReactNode;
  icon: ReactNode;
  busy: boolean;
  confirming: boolean;
  error?: string;
  refresh: () => void;
  close: () => void;
}

export function ReachDetailDrawer({
  teamId,
  org,
  quota,
  control,
  status,
  label,
  dot,
  icon,
  busy,
  confirming,
  error,
  refresh,
  close,
}: Props) {
  const { t } = useTranslation("settings", { keyPrefix: "plugins.hub.reach" });
  const button = useRef<HTMLButtonElement>(null);
  const lastAction = useRef<HTMLButtonElement | null>(null);
  useEffect(() => button.current?.focus(), []);
  // Native disabled buttons lose focus while requests are pending.
  useEffect(() => {
    if (busy || confirming || !lastAction.current) return;
    if (document.activeElement === document.body) {
      const target = lastAction.current;
      (target.isConnected && !target.disabled
        ? target
        : button.current
      )?.focus();
    }
    lastAction.current = null;
  }, [busy, confirming, error]);
  useCloseLayer(() => {
    if (!confirming) close();
    return true;
  }, Z_LAYER.pluginDrawer);
  useEffect(() => {
    if (confirming) return;
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) {
        e.preventDefault();
        close();
      }
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close, confirming]);
  return createPortal(
    <OverlayBackdrop
      className={Z_CLASS.pluginDrawer + " !items-stretch !justify-end !p-0"}
      onClose={confirming ? undefined : close}
    >
      <aside
        onClickCapture={(event) => {
          if (event.target instanceof Element)
            lastAction.current = event.target.closest("button");
        }}
        role="dialog"
        aria-modal="true"
        aria-label="Agent Reach Cloud"
        data-reach-detail-drawer={teamId}
        className="flex h-full w-[420px] max-w-[calc(100vw-32px)] flex-col border-l border-[var(--line)] bg-[var(--paper)] shadow-2xl"
      >
        <header className="flex items-center gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper-inset)] text-[var(--accent-cool)]">
            <GlobeIcon className="h-6 w-6" />
          </div>
          <h2 className="min-w-0 flex-1 truncate text-lg font-semibold text-[var(--ink)]">
            Agent Reach Cloud
          </h2>
          <div className="flex shrink-0 items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs ${PLUGIN_STATUS_PILL_CLASS[busy ? "needs_config" : status]}`}
            >
              {dot}
              {label}
            </span>
            {control}
            <button
              ref={button}
              type="button"
              aria-label={t("close", { keyPrefix: "plugins.hub.drawer" })}
              onClick={close}
              className="rounded-md p-1.5 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          </div>
        </header>
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-5 py-4 text-sm text-[var(--ink)]">
          <section className="space-y-3">
            <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
              {t("details")}
            </h3>
            <div className="space-y-2.5 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-elevated)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                {org}
                <button
                  type="button"
                  disabled={busy || confirming}
                  onClick={refresh}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                >
                  {icon}
                  {t("refresh")}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {(["daily", "monthly"] as const).map((key) => (
                  <div
                    key={key}
                    className="rounded-lg bg-[var(--paper-inset)] px-2.5 py-2"
                  >
                    <p className="text-xs text-[var(--ink-muted)]">{t(key)}</p>
                    <p className="mt-1 font-semibold tabular-nums">
                      {t("count", { value: quota[key] })}
                    </p>
                  </div>
                ))}
              </div>
              {error && (
                <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--error-bg)] px-2.5 py-2 text-xs text-[var(--error)]">
                  <span role="alert">{error}</span>
                  <button
                    type="button"
                    className="shrink-0 font-semibold"
                    disabled={busy || confirming}
                    onClick={refresh}
                  >
                    {t("retry")}
                  </button>
                </div>
              )}
            </div>
          </section>
          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
              {t("capabilities")}
            </h3>
            <div className="divide-y divide-[var(--line-subtle)] rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-elevated)] px-3.5 py-1">
              {(["search", "read"] as const).map((key) => (
                <div
                  key={key}
                  className="flex items-center justify-between gap-2 py-2"
                >
                  {t(key)}
                  <code className="text-xs text-[var(--ink-muted)]">{key}</code>
                </div>
              ))}
            </div>
          </section>
          <footer className="flex gap-1.5 rounded-lg bg-[var(--paper-inset)] px-3 py-2.5 text-xs text-[var(--ink-muted)]">
            <InfoIcon className="h-3.5 w-3.5 shrink-0" />
            {t("note")}
          </footer>
        </div>
      </aside>
    </OverlayBackdrop>,
    document.body,
  );
}
