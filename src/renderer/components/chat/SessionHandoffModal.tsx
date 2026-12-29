import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { Z_LAYER } from '@/utils/zLayers';

interface HandoffProps {
  sessionId: string;
  desktop: boolean;
  bound: boolean;
  busy: boolean;
  request: (path: string, options?: RequestInit) => Promise<Response>;
  open: (id: string) => void;
  children: ReactNode;
}

const HandoffContext = createContext<(() => void) | null>(null);

export function HandoffAction({ onClose }: { onClose?: () => void }) {
  const start = useContext(HandoffContext);
  const { t } = useTranslation('chat');
  if (!start) return null;
  return (
    <button
      type="button"
      className="rounded-lg px-2 py-1 text-xs font-medium text-[var(--ink)] hover:bg-[var(--hover-bg)]"
      onClick={() => { onClose?.(); start(); }}
    >
      {t('handoff.title')}
    </button>
  );
}

async function loadPreview(request: HandoffProps['request'], sessionId: string): Promise<string | number> {
  try {
    const response = await request(`/api/sessions/${encodeURIComponent(sessionId)}/handoff-preview`);
    if (!response.ok) return response.status;
    const data = await response.json();
    return data.success && data.sessionId === sessionId && typeof data.packetMarkdown === 'string'
      ? data.packetMarkdown : 0;
  } catch {
    return 0;
  }
}

export function SessionHandoff({ children, ...props }: HandoffProps) {
  const [preview, setPreview] = useState<{ id: string; response: Promise<string | number> } | null>(null);
  const { sessionId, desktop, bound, busy, request } = props;
  const available = desktop && sessionId && !bound && !busy;
  if (preview && (!available || preview.id !== sessionId)) setPreview(null);
  const start = useCallback(() => {
    setPreview({
      id: sessionId,
      response: loadPreview(request, sessionId),
    });
  }, [request, sessionId]);

  return (
    <HandoffContext.Provider value={available ? start : null}>
      {children}
      {available && preview && (
        <SessionHandoffModal {...props} preview={preview.response} close={() => setPreview(null)} />
      )}
    </HandoffContext.Provider>
  );
}

type ModalProps = Pick<HandoffProps, 'sessionId' | 'request' | 'open'> & {
  preview: Promise<string | number>;
  close: () => void;
};

function SessionHandoffModal({ sessionId, request, open, preview, close }: ModalProps) {
  const { t } = useTranslation('chat');
  const dialog = useRef<HTMLDialogElement>(null);
  const [packet, setPacket] = useState<string>();
  const [error, setError] = useState<number>();
  const [saving, setSaving] = useState(false);
  const bytes = new TextEncoder().encode(packet).length;
  const invalid = !packet?.trim() || bytes > 4096;
  useCloseLayer(() => { if (!saving) close(); return true; }, Z_LAYER.confirmDialog);

  useLayoutEffect(() => {
    const element = dialog.current!;
    if (element.showModal) element.showModal();
    else element.open = true;
    let active = true;
    void preview.then(result => {
      if (!active) return;
      if (typeof result === 'string') setPacket(result);
      else setError(result);
    });
    return () => { active = false; element.close?.(); };
  }, [preview, sessionId]);

  async function confirm() {
    if (saving || invalid) return;
    setSaving(true);
    setError(undefined);
    try {
      const response = await request(`/api/sessions/${encodeURIComponent(sessionId)}/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packetMarkdown: packet }),
      });
      if (!response.ok) {
        setError(response.status);
        return;
      }
      const data = await response.json();
      if (!data.success || data.sourceSessionId !== sessionId ||
          typeof data.newSessionId !== 'string' || !data.newSessionId || data.newSessionId === sessionId) {
        setError(0);
        return;
      }
      if (dialog.current) {
        close();
        open(data.newSessionId);
      }
    } catch {
      setError(0);
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-label={t('handoff.title')}
      onClick={event => {
        if (event.target !== event.currentTarget || saving) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) close();
      }}
      onCancel={event => { event.preventDefault(); if (!saving) close(); }}
      className="m-auto w-[560px] max-w-[94vw] rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] p-6 text-sm text-[var(--ink)] shadow-xl backdrop:bg-black/30"
    >
      <h2 className="text-base font-semibold">{t('handoff.title')}</h2>
      <p className="my-3">{t('handoff.note')}</p>
      {packet !== undefined ? (
        <>
          <textarea
            aria-label={t('handoff.packet')}
            className="block h-[min(34vh,280px)] w-full resize-none rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 leading-6 focus:outline-[var(--accent)]"
            value={packet}
            readOnly={saving}
            aria-invalid={invalid}
            onChange={event => { setPacket(event.target.value); setError(undefined); }}
          />
          <p className="mt-2 text-xs tabular-nums">
            {t('handoff.size', { chars: Array.from(packet).length, bytes })}
            {bytes > 4096 && t('handoff.over')}
          </p>
        </>
      ) : error === undefined && <p role="status">{t('handoff.loading')}</p>}
      {error !== undefined && (
        <p role="alert" className="mt-2">
          {error === 404 ? t('handoff.missing') : error === 400 ? t('handoff.unsupported') : t('handoff.failed')}
          {error > 0 && ` (${error})`}
        </p>
      )}
      <footer className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" className="rounded-lg border border-[var(--line)] px-4 py-2" disabled={saving} onClick={close}>
          {t('handoff.cancel')}
        </button>
        <button type="button" className="rounded-lg bg-[var(--accent)] px-4 py-2 font-medium text-[var(--on-accent)] disabled:opacity-50" disabled={invalid || saving} onClick={() => void confirm()}>
          {saving ? t('handoff.saving') : t('handoff.confirm')}
        </button>
      </footer>
    </dialog>
  );
}
