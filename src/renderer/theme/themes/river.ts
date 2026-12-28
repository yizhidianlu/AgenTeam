import stylesheetText from './river.css?inline';
import type { PresetThemeManifest } from './preset-theme';

export const riverThemeManifest = {
  id: 'river',
  displayName: 'AgenTeam River',
  description: 'Clean neutral surfaces with deep indigo accents and high contrast',
  stylesheetText,
} satisfies PresetThemeManifest;
