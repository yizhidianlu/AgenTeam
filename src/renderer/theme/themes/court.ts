import stylesheetText from './court.css?inline';
import type { PresetThemeManifest } from './preset-theme';

export const courtThemeManifest = {
  id: 'court',
  displayName: 'AgenTeam Ocean',
  description: 'Deep indigo and high contrast for focused professional review',
  stylesheetText,
} satisfies PresetThemeManifest;
