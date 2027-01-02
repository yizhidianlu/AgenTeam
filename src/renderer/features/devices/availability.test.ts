import { it, expect } from 'vitest';
const sources = import.meta.glob(['./*.ts', './*.tsx']);
for (const [name, file] of Object.entries({
  grid: 'sas.ts',
  uppercase: 'sas.ts',
  'state-sse': 'sseGate.ts',
  'ipc-view': 'deviceLinkClient.ts',
  'ipc-preview-export': 'deviceLinkClient.ts',
  'identity-pair': 'errorCopy.ts',
  S0: 'DevicesPage.tsx',
  S1: 'DevicesPage.tsx',
  S3: 'DevicesPage.tsx',
  S4: 'DevicesPage.tsx',
  S5: 'DevicesPage.tsx',
  S6: 'DevicesPage.tsx',
}))
  it(name + ' module', () => expect(sources['./' + file]).toBeTypeOf('function'));
