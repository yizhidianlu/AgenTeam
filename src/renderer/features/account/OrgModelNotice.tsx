import { useTranslation } from 'react-i18next';

export function OrgModelNotice({ fallback, onSwitch }: {
  fallback?: string;
  onSwitch?: (model: string) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-1 text-xs text-[var(--ink-muted)]">
      {fallback && onSwitch ? <>
        {t('orgModel.stale')}
        <button type="button" className="text-[var(--accent)] hover:underline" onClick={() => onSwitch(fallback)}>
          {t('orgModel.switch', { model: fallback })}
        </button>
      </> : t('orgModel.unavailable')}
    </div>
  );
}
