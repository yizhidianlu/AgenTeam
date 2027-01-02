import { lazy, memo, Suspense } from 'react';

import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import { PAGE_FALLBACK } from '@/tab-workspace/PageFallback';

import type { DevicesTab } from './tabContract';

const DevicesPage = lazy(() => import('./DevicesPage'));

type DevicesBinding = null;

const Renderer = memo(function DevicesTabRenderer({
  isActive,
  isDeferred,
}: {
  tab: DevicesTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: DevicesBinding;
}) {
  if (isDeferred) return PAGE_FALLBACK;
  return (
    <Suspense fallback={PAGE_FALLBACK}>
      <DevicesPage isActive={isActive} />
    </Suspense>
  );
});

export const devicesTabModule = {
  kind: 'devices',
  render: Renderer,
  chrome: (_tab, { t }) => ({
    title: t('globalSidebar.devices'),
    subtitle: t('globalSidebar.devices'),
  }),
  identity: () => 'devices',
  open: {
    findExisting: (tabs) => tabs[0],
    create: (intent, { id }) => ({
      id,
      view: 'devices',
      title: intent.title,
    }),
  },
  initialMount: () => 'deferred-content',
} satisfies TabModuleDefinition<DevicesTab, { title: string }, DevicesBinding>;
