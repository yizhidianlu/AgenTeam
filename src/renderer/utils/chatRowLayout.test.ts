import { describe, expect, it } from 'vitest';

import {
  computeUserCollapseHeight,
  buildHeightEstimateSeed,
  buildMessageLayoutFingerprint,
  estimateMessageRowHeight,
  type RowLayoutContract,
} from './chatRowLayout';
import type { Message } from '@/types/chat';

function message(partial: Partial<Message> & Pick<Message, 'id' | 'role' | 'content'>): Message {
  return {
    timestamp: new Date('2026-07-02T00:00:00Z'),
    ...partial,
  };
}

describe('chatRowLayout', () => {
  it('keeps short user messages near the short-row range', () => {
    const estimate = estimateMessageRowHeight(
      message({ id: 'u1', role: 'user', content: 'short question' }),
      900,
    );

    expect(estimate.estimatedHeight).toBeGreaterThanOrEqual(96);
    expect(estimate.estimatedHeight).toBeLessThan(260);
    expect(estimate.likelyUserCollapsed).toBe(false);
  });

  it('predicts obvious long user messages as initially collapsed', () => {
    const longText = Array.from({ length: 90 }, (_, i) => `line ${i + 1}`).join('\n');
    const estimate = estimateMessageRowHeight(
      message({ id: 'u2', role: 'user', content: longText }),
      800,
    );

    expect(estimate.likelyUserCollapsed).toBe(true);
    expect(estimate.growthClass).toBe('can-grow');
    expect(estimate.estimatedHeight).toBeLessThan(650);
  });

  it('estimates long fenced code well above the default item height', () => {
    const sql = [
      '```sql',
      ...Array.from({ length: 70 }, (_, i) => `select ${i} as value;`),
      '```',
    ].join('\n');
    const estimate = estimateMessageRowHeight(
      message({ id: 'a1', role: 'assistant', content: sql }),
      900,
    );

    expect(estimate.containsLongCodeBlock).toBe(true);
    expect(estimate.estimatedHeight).toBeGreaterThan(1000);
  });

  it('accounts for assistant content blocks and growing tool state', () => {
    const estimate = estimateMessageRowHeight(
      message({
        id: 'a2',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Here is the plan' },
          { type: 'thinking', thinking: 'still thinking', isComplete: false },
          {
            type: 'tool_use',
            tool: {
              id: 'tool-1',
              name: 'Task',
              input: {},
              streamIndex: 0,
              isLoading: true,
            },
          },
        ],
      }),
      900,
    );

    expect(estimate.growthClass).toBe('can-grow');
    expect(estimate.estimatedHeight).toBeGreaterThan(160);
  });

  it('builds a seed with the same length as data', () => {
    const messages = [
      message({ id: 'u1', role: 'user', content: 'one' }),
      message({ id: 'a1', role: 'assistant', content: 'two' }),
    ];
    const layout = new Map<string, RowLayoutContract>(
      messages.map(msg => [msg.id, estimateMessageRowHeight(msg, 800)]),
    );

    expect(buildHeightEstimateSeed(messages, layout)).toHaveLength(messages.length);
  });

  it('scans an unchanged message row once across streaming commits (#634)', () => {
    let contentReads = 0;
    const history = message({ id: 'a1', role: 'assistant', content: [] });
    const blocks = [{ type: 'text' as const, text: 'x\n'.repeat(50_000) }];
    Object.defineProperty(history, 'content', {
      get: () => { contentReads += 1; return blocks; },
    });

    const first = buildMessageLayoutFingerprint(history, 900);
    const estimate = estimateMessageRowHeight(history, 900);
    const readsAfterFirstCommit = contentReads;
    expect(buildMessageLayoutFingerprint(history, 900)).toBe(first);
    expect(estimateMessageRowHeight(history, 900)).toBe(estimate);
    expect(contentReads).toBe(readsAfterFirstCommit);

    // Viewport changes are real layout inputs and recompute.
    buildMessageLayoutFingerprint(history, 400);
    expect(contentReads).toBeGreaterThan(readsAfterFirstCommit);
  });
});

describe('computeUserCollapseHeight', () => {
  it.each([
    [0, 400], [-100, 400], [NaN, 400], [Infinity, 400], [-Infinity, 400],
    [100, 320], [640, 320], [800, 400], [900, 450], [901, 451], [1440, 720],
  ])('uses a safe pixel limit at viewport %s', (viewport, expected) => {
    expect(computeUserCollapseHeight(viewport)).toBe(expected);
  });

  it('estimates a minimized viewport like the fallback viewport', () => {
    const row = message({ id: 'long', role: 'user', content: 'line\n'.repeat(80) });
    expect(estimateMessageRowHeight(row, 0)).toEqual(estimateMessageRowHeight(row, 800));
  });
});
