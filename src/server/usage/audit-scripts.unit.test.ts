import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditUsageLedger, formatUsageLedgerMarkdown } from '../../../scripts/audit-usage-ledger.mjs';
import { auditCrossSessionWake, formatCrossSessionWakeMarkdown } from '../../../scripts/audit-cross-session-wake.mjs';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('read-only usage ledger audit script (#145-W0A)', () => {
  it('dedupes by Rust key, classifies billing channels without actual-spend wording, and flags cascade reset suspects without modifying source files', () => {
    const dataDir = createTempDir('agenteam-ledger-audit-');
    const usageDir = path.join(dataDir, 'usage');
    fs.mkdirSync(usageDir, { recursive: true });
    const ledgerPath = path.join(usageDir, 'ledger-2026-12.jsonl');

    const rows = [
      { sessionId: 'sess-alpha-1234', turnId: 't1', providerId: 'deepseek', model: 'deepseek-chat', runtime: 'builtin', inputTokens: 8000, outputTokens: 200, cacheReadTokens: 30000, completedAtMs: 1_000, source: 'builtin-sdk-result' },
      // Exact duplicate row (same sessionId+turnId+model+status)
      { sessionId: 'sess-alpha-1234', turnId: 't1', providerId: 'deepseek', model: 'deepseek-chat', runtime: 'builtin', inputTokens: 8000, outputTokens: 200, cacheReadTokens: 30000, completedAtMs: 1_000, source: 'builtin-sdk-result' },
      { sessionId: 'sess-alpha-1234', turnId: 't2', providerId: 'deepseek', model: 'deepseek-chat', runtime: 'builtin', inputTokens: 8000, outputTokens: 200, cacheReadTokens: 30000, completedAtMs: 2_000, source: 'builtin-sdk-result' },
      { sessionId: 'sess-alpha-1234', turnId: 't2', providerId: 'deepseek', model: 'helper-mini', runtime: 'builtin', inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, completedAtMs: 2_100, source: 'builtin-sdk-result' },
      // Suspected cascade reset: deepseek-chat jumps to 25000 (>= 0.85 * 16000 and >= 3x median 8000) in multi-model session
      { sessionId: 'sess-alpha-1234', turnId: 't3', providerId: 'deepseek', model: 'deepseek-chat', runtime: 'builtin', inputTokens: 25000, outputTokens: 300, cacheReadTokens: 70000, completedAtMs: 3_000, source: 'builtin-sdk-result' },
      // Subscription channel
      { sessionId: 'sess-beta-5678', turnId: 't1', model: 'gemini-3-pro', runtime: 'antigravity', inputTokens: 1000, outputTokens: 200, thinkingTokens: 50, completedAtMs: 4_000, source: 'external-turn' },
    ];
    const originalContent = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
    fs.writeFileSync(ledgerPath, originalContent, 'utf8');

    const report = auditUsageLedger({ dataDir });
    expect(report.counts.rawRowCount).toBe(6);
    expect(report.counts.dedupedRowCount).toBe(5);
    expect(report.counts.duplicateRowCount).toBe(1);
    expect(report.byBillingChannel.api_metered_estimate.rows).toBe(4);
    expect(report.byBillingChannel.subscription_or_quota.rows).toBe(1);
    expect(report.anomalySummary.byRule.cross_model_cascade_reset_suspect).toBe(1);

    const md = formatUsageLedgerMarkdown(report);
    expect(md).not.toContain('实付');
    expect(md).toContain('按量估算');
    expect(md).toContain('目录价等价');
    expect(md).toContain('官方额度');

    // Strictly read-only: source ledger untouched
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(originalContent);
  });
});

describe('read-only cross-session wake audit script (#145-W0A)', () => {
  it('summarizes inbox deliveries, ref/receipt modes, ref byte percentiles, and aux_title_gen without leaking message body text', () => {
    const dataDir = createTempDir('agenteam-wake-audit-');
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'inbox-requests'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'inbox-refs'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'usage'), { recursive: true });

    fs.writeFileSync(
      path.join(dataDir, 'logs', 'unified-2026-12-28.log'),
      [
        '[inbox] delivered msg_id=m1 (port 1234)',
        '[inbox] delivered msg_id=m2 (port 1234)',
        '[inbox/coalesce] flushed 2 event(s) to=s1 ids=[m1,m2]',
        '[task-wake] task=t1 action=fold reason=equivalentPoll count=1 untilMs=None',
        '[session-watch] registered watch_id=w1 target=s1 watcher=s2 state=running',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dataDir, 'inbox-requests', 'r1.json'),
      JSON.stringify({ resultMode: 'receipt', kind: 'request', replyBack: true, content: 'PRIVATE_SECRET_BODY_DO_NOT_LEAK' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dataDir, 'inbox-requests', 'r2.json'),
      JSON.stringify({ resultMode: 'full', kind: 'request', replyBack: false, content: 'ANOTHER_SECRET_TEXT' }),
      'utf8',
    );
    fs.writeFileSync(path.join(dataDir, 'inbox-refs', 'a.md'), 'x'.repeat(1000), 'utf8');
    fs.writeFileSync(path.join(dataDir, 'inbox-refs', 'b.md'), 'y'.repeat(5000), 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'usage', 'ledger-2026-12.jsonl'),
      [
        JSON.stringify({ sessionId: 's1', turnId: 't1', model: 'm1', runtime: 'builtin', inputTokens: 100, outputTokens: 20, completedAtMs: 1000, source: 'aux_title_gen' }),
        JSON.stringify({ sessionId: 's1', turnId: 't2', model: 'm1', runtime: 'builtin', inputTokens: 900, outputTokens: 80, completedAtMs: 2000, source: 'builtin-sdk-result' }),
      ].join('\n'),
      'utf8',
    );

    const report = auditCrossSessionWake({ dataDir });
    expect(report.logs.inboxDeliveredCount).toBe(2);
    expect(report.logs.inboxCoalesceFlushedCount).toBe(1);
    expect(report.logs.coalescedNotificationSignals).toBe(0);
    expect(report.logs.taskWakeDecisions.fold).toBe(1);
    expect(report.inboxRequests.modeCounts.receipt).toBe(1);
    expect(report.inboxRequests.modeCounts.full).toBe(1);
    expect(report.summary.refOrReceiptRatioPct).toBe(50);
    expect(report.inboxRefs.count).toBe(2);
    expect(report.inboxRefs.maxBytes).toBe(5000);
    expect(report.auxTitle.auxTitleGenRows).toBe(1);
    expect(report.auxTitle.auxTitleGenTurnSharePct).toBe(50);

    const md = formatCrossSessionWakeMarkdown(report);
    expect(md).not.toContain('PRIVATE_SECRET_BODY_DO_NOT_LEAK');
    expect(md).not.toContain('ANOTHER_SECRET_TEXT');
  });
});
