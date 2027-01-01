import { expect, it } from 'vitest';
import { buildSynthesisPrompt, extractSynthesisJson } from './prompts-and-parser';
function parse(data: unknown) {
  const result = extractSynthesisJson(
    '```json:peer-review-n\n' + JSON.stringify(data) + '\n```',
    'n',
  );
  expect(result.ok).toBe(true);
  return result.ok ? result.data : null;
}
it('requests short synthesis fields', () => {
  const prompt = buildSynthesisPrompt({
    contextPacket: '',
    seatDrafts: [],
    assemblyNonce: 'n',
  });
  for (const key of ['headline', 'risks', '≤40', '≤8', '≤14']) expect(prompt).toContain(key);
});
it('accepts legacy data and filters malformed optional fields', () => {
  expect(parse({})).toEqual({});
  expect(parse({ headline: 42, risks: {} })).toEqual({});
  expect(parse({ headline: ' 。 ', risks: [] })).toEqual({ risks: [] });
  expect(
    parse({
      headline: ' 结论。 ',
      risks: [
        null,
        { kind: 'risk', text: ' ' },
        { kind: 'bogus', text: 'x' },
        { kind: 'risk', text: ' y ' },
        { kind: 'unverified', text: 'z' },
      ],
    }),
  ).toEqual({
    headline: '结论',
    risks: [
      { kind: 'risk', text: 'y' },
      { kind: 'unverified', text: 'z' },
    ],
  });
  expect(parse({ headline: '😀'.repeat(41) })).toEqual({
    headline: '😀'.repeat(40),
  });
});
