import { join } from '@tauri-apps/api/path';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PeerReviewDraftRef } from '../../../shared/types/peer-review';
import { getAgenteamDataDir } from '@/utils/appDataDir';

export function DecisionDraft({
  draft,
  title,
  close,
  open,
}: {
  draft: PeerReviewDraftRef;
  title: string;
  close: () => void;
  open: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [body, setBody] = useState('');
  const { t } = useTranslation('chat');
  const valid = /^peer-reviews\/artifacts\/[\w-]+\/[^/\\:]+\.md$/u.test(draft.draftPath);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal?.();
    let cancelled = false;
    async function load() {
      try {
        if (!valid) throw new Error();
        const text = await readTextFile(await join(await getAgenteamDataDir(), draft.draftPath));
        if (!cancelled) setBody(text);
      } catch {
        if (!cancelled) setBody(t('peerReview.failed'));
      }
    }
    void load();
    return () => {
      cancelled = true;
      dialog?.close?.();
    };
  }, [draft, t, valid]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [close]);
  return (
    <dialog aria-label={title} ref={ref} className="sheet">
      <header>
        <span className="flex-1">{title}</span>
        <button type="button" disabled={!valid} className="q" onClick={open}>
          {t('peerReview.card.openFile')}
        </button>
        <button type="button" className="q" onClick={close}>
          {t('peerReview.card.close')}
        </button>
      </header>
      <article className="whitespace-pre-wrap">{body}</article>
    </dialog>
  );
}
