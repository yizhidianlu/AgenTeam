import { useTranslation } from 'react-i18next';

export function OrgModelNotice({ fallback, onSwitch }: {
  fallback?: string;
  onSwitch?: (model: string) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div role="status" className="org-model-notice mx-auto mb-1.5 flex w-fit max-w-full flex-wrap items-center justify-center gap-x-2 rounded-2xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1 text-center text-xs text-[var(--ink)] shadow-xs">
      {fallback && onSwitch ? <>
        {t('orgModel.stale')}
        <button type="button" className="min-w-0 font-medium text-[var(--accent-text)] [overflow-wrap:anywhere] hover:underline" onClick={() => onSwitch(fallback)}>
          {t('orgModel.switch', { model: fallback })}
        </button>
      </> : t('orgModel.unavailable')}
    </div>
  );
}
