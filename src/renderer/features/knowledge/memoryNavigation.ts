import { CUSTOM_EVENTS } from '../../../shared/constants';
let target: string | undefined;
export function openTeamMemory(id?: string) {
  target = id;
  window.dispatchEvent(
    new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
      detail: { section: 'knowledge' },
    }),
  );
  window.dispatchEvent(new Event('open-team-memory'));
}
export function takeTarget() {
  const id = target;
  target = undefined;
  return id;
}
export function plugins() {
  window.dispatchEvent(
    new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
      detail: { section: 'plugins' },
    }),
  );
}

export function openMailGrants() {
  window.dispatchEvent(
    new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, { detail: { section: 'plugins', officialToolId: 'mail' } }),
  );
}
