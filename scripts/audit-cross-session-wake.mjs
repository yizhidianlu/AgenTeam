#!/usr/bin/env node
/**
 * Read-only cross-session wake_policy, ref/receipt projection, and auxiliary
 * call auditor (#145-W0A).
 *
 * - Strictly read-only: NEVER writes to `<dataDir>` or prints any user/session
 *   message text, prompts, replies, or secrets.
 * - Aggregates:
 *   1. Cross-session inbox delivery events vs model turns vs wake_policy
 *      batching/folding/direct signals from `logs/unified-*.log`.
 *   2. `Full` vs `Ref` vs `Receipt` projection distribution from
 *      `inbox-requests/*.json` and payload byte stats (mean/P50/P95/Max) from
 *      `inbox-refs/*` (metadata & byte lengths only).
 *   3. Auxiliary calls (`aux_title_gen`) frequency and token share from
 *      `usage/ledger-*.jsonl`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

function safeNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function percentile(sortedNumbers, p) {
  if (sortedNumbers.length === 0) return 0;
  const idx = Math.min(
    sortedNumbers.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedNumbers.length) - 1),
  );
  return sortedNumbers[idx];
}

function summarizeBytes(sizes) {
  if (sizes.length === 0) {
    return { count: 0, totalBytes: 0, meanBytes: 0, p50Bytes: 0, p95Bytes: 0, maxBytes: 0 };
  }
  const sorted = [...sizes].sort((a, b) => a - b);
  const totalBytes = sorted.reduce((acc, n) => acc + n, 0);
  return {
    count: sorted.length,
    totalBytes,
    meanBytes: Math.round(totalBytes / sorted.length),
    p50Bytes: percentile(sorted, 50),
    p95Bytes: percentile(sorted, 95),
    maxBytes: sorted[sorted.length - 1],
  };
}

function scanUnifiedLogs(dataDir) {
  const logsDir = path.join(dataDir, 'logs');
  const logFiles = fs.existsSync(logsDir)
    ? fs.readdirSync(logsDir)
      .filter((name) => name.startsWith('unified-') && name.endsWith('.log'))
      .sort()
    : [];

  const stats = {
    logFilesCount: logFiles.length,
    earliestLogFile: logFiles[0] ?? null,
    latestLogFile: logFiles[logFiles.length - 1] ?? null,
    totalLinesScanned: 0,
    inboxDeliveredCount: 0,
    inboxRejectedOrFailedCount: 0,
    sessionWatchRegisteredCount: 0,
    sessionWatchEventCount: 0,
    inboxCoalesceFlushedCount: 0,
    inboxBatchFlushedCount: 0,
    inboxBatchMergedMessages: 0,
    silentNoActionAckCount: 0,
    offloadedReplyRefCount: 0,
    coalescedNotificationSignals: 0,
    taskWakeDecisions: {
      fold: 0,
      defer: 0,
      drop: 0,
      park: 0,
      reject: 0,
    },
    titleGenLogSignals: 0,
  };

  for (const fileName of logFiles) {
    const filePath = path.join(logsDir, fileName);
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    stats.totalLinesScanned += lines.length;
    for (const line of lines) {
      if (!line) continue;
      if (line.includes('[inbox] delivered msg_id=')) {
        stats.inboxDeliveredCount += 1;
      } else if (
        line.includes('[inbox] target rejected')
        || line.includes('[inbox] HTTP POST to')
        || line.includes('[inbox] DeliveryFailed')
      ) {
        stats.inboxRejectedOrFailedCount += 1;
      }

      if (line.includes('[session-watch] registered')) {
        stats.sessionWatchRegisteredCount += 1;
      }
      if (line.includes('[session-watch]')) {
        stats.sessionWatchEventCount += 1;
      }

      if (line.includes('[inbox] batch_flushed ')) {
        stats.inboxBatchFlushedCount += 1;
        const cm = line.match(/\bcount=(\d+)\b/);
        if (cm && cm[1]) {
          stats.inboxBatchMergedMessages += Number(cm[1]);
        }
      }
      if (line.includes('[inbox] silent_no_action_ack ')) {
        stats.silentNoActionAckCount += 1;
      }
      if (line.includes('[inbox] offloaded_reply_ref ')) {
        stats.offloadedReplyRefCount += 1;
      }

      if (line.includes('[inbox/coalesce] flushed')) {
        stats.inboxCoalesceFlushedCount += 1;
      } else if (line.includes('coalesc')) {
        stats.coalescedNotificationSignals += 1;
      }

      if (line.includes('[task-wake]')) {
        const m = line.match(/action=(fold|defer|drop|park|reject)\b/);
        if (m && m[1]) {
          stats.taskWakeDecisions[m[1]] += 1;
        }
      }

      if (line.includes('aux_title_gen') || line.includes('[title-gen]') || line.includes('generateSessionTitle')) {
        stats.titleGenLogSignals += 1;
      }
    }
  }

  return stats;
}

function scanInboxRequests(dataDir) {
  const reqDir = path.join(dataDir, 'inbox-requests');
  const modeCounts = {
    full: 0,
    ref: 0,
    receipt: 0,
    unspecified: 0,
  };
  const kindCounts = {};
  const payloadByteLengths = [];
  let totalFiles = 0;
  let unreadableFiles = 0;
  let replyBackTrueCount = 0;
  let shortReceiptMarkerCount = 0;

  if (!fs.existsSync(reqDir)) {
    return {
      totalFiles,
      unreadableFiles,
      modeCounts,
      kindCounts,
      replyBackTrueCount,
      shortReceiptMarkerCount,
      payloadBytes: summarizeBytes(payloadByteLengths),
    };
  }

  for (const name of fs.readdirSync(reqDir)) {
    if (!name.endsWith('.json')) continue;
    totalFiles += 1;
    const fullPath = path.join(reqDir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const rawMode = parsed?.resultMode ?? parsed?.result_mode;
      const mode = typeof rawMode === 'string' ? rawMode.toLowerCase() : 'unspecified';
      if (mode === 'full' || mode === 'ref' || mode === 'receipt') {
        modeCounts[mode] += 1;
      } else {
        modeCounts.unspecified += 1;
      }
      const kind = typeof parsed?.kind === 'string' && parsed.kind
        ? parsed.kind
        : (typeof parsed?.sourceKind === 'string' && parsed.sourceKind) || typeof parsed?.replyBack === 'boolean'
          ? 'request'
          : 'unspecified';
      kindCounts[kind] = (kindCounts[kind] || 0) + 1;

      if (parsed?.replyBack === true || parsed?.reply_back === true) {
        replyBackTrueCount += 1;
      }

      const textField = typeof parsed?.content === 'string'
        ? parsed.content
        : typeof parsed?.message === 'string'
          ? parsed.message
          : typeof parsed?.text === 'string'
            ? parsed.text
            : null;
      if (textField !== null) {
        payloadByteLengths.push(Buffer.byteLength(textField, 'utf8'));
        if (textField.includes('SHORT RECEIPT') || textField.includes('full content saved to ref')) {
          shortReceiptMarkerCount += 1;
        }
      }
    } catch {
      unreadableFiles += 1;
    }
  }

  return {
    totalFiles,
    unreadableFiles,
    modeCounts,
    kindCounts,
    replyBackTrueCount,
    shortReceiptMarkerCount,
    payloadBytes: summarizeBytes(payloadByteLengths),
  };
}

function scanInboxRefs(dataDir) {
  const refsDir = path.join(dataDir, 'inbox-refs');
  const sizes = [];
  if (!fs.existsSync(refsDir)) {
    return summarizeBytes(sizes);
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(target);
      } else if (entry.isFile()) {
        try {
          sizes.push(fs.statSync(target).size);
        } catch {
          // Ignore transient unreadable file.
        }
      }
    }
  };
  walk(refsDir);
  return summarizeBytes(sizes);
}

function scanAuxTitleFromLedger(dataDir) {
  const usageDir = path.join(dataDir, 'usage');
  const ledgerFiles = fs.existsSync(usageDir)
    ? fs.readdirSync(usageDir)
      .filter((name) => name.startsWith('ledger-') && name.endsWith('.jsonl'))
      .sort()
    : [];

  const seen = new Set();
  let totalTurns = 0;
  let totalTokens = 0;
  let auxTurns = 0;
  let auxInputTokens = 0;
  let auxOutputTokens = 0;
  let auxCacheReadTokens = 0;
  let auxCacheWriteTokens = 0;

  for (const fileName of ledgerFiles) {
    const lines = fs.readFileSync(path.join(usageDir, fileName), 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row;
      try {
        row = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!row || !row.sessionId || !row.turnId || !row.model) continue;
      const status = typeof row.status === 'string' && row.status ? row.status : 'completed';
      const key = `${row.sessionId}\0${row.turnId}\0${row.model}\0${status}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const inp = safeNum(row.inputTokens);
      const out = safeNum(row.outputTokens);
      const cr = safeNum(row.cacheReadTokens);
      const cw = safeNum(row.cacheWriteTokens);
      const th = safeNum(row.thinkingTokens);
      totalTurns += 1;
      totalTokens += inp + out + cr + cw + th;

      if (row.source === 'aux_title_gen') {
        auxTurns += 1;
        auxInputTokens += inp;
        auxOutputTokens += out;
        auxCacheReadTokens += cr;
        auxCacheWriteTokens += cw;
      }
    }
  }

  const auxTotalTokens = auxInputTokens + auxOutputTokens + auxCacheReadTokens + auxCacheWriteTokens;
  return {
    totalLedgerRows: totalTurns,
    totalLedgerTokens: totalTokens,
    auxTitleGenRows: auxTurns,
    auxTitleGenTurnSharePct: totalTurns > 0 ? Number(((auxTurns / totalTurns) * 100).toFixed(4)) : 0,
    auxInputTokens,
    auxOutputTokens,
    auxCacheReadTokens,
    auxCacheWriteTokens,
    auxTotalTokens,
    auxTokenSharePct: totalTokens > 0 ? Number(((auxTotalTokens / totalTokens) * 100).toFixed(6)) : 0,
  };
}

export function auditCrossSessionWake({ dataDir }) {
  const logs = scanUnifiedLogs(dataDir);
  const inboxRequests = scanInboxRequests(dataDir);
  const inboxRefs = scanInboxRefs(dataDir);
  const auxTitle = scanAuxTitleFromLedger(dataDir);

  const totalModeSpecified =
    inboxRequests.modeCounts.full
    + inboxRequests.modeCounts.ref
    + inboxRequests.modeCounts.receipt;

  const refOrReceiptCount = inboxRequests.modeCounts.ref + inboxRequests.modeCounts.receipt;
  const refOrReceiptRatioPct = totalModeSpecified > 0
    ? Number(((refOrReceiptCount / totalModeSpecified) * 100).toFixed(2))
    : null;

  const totalWakeDecisions = Object.values(logs.taskWakeDecisions).reduce((a, b) => a + b, 0);
  const foldedRatioPct = totalWakeDecisions > 0
    ? Number(((logs.taskWakeDecisions.fold / totalWakeDecisions) * 100).toFixed(2))
    : null;

  return {
    schemaVersion: 1,
    auditedAt: new Date().toISOString(),
    logs,
    inboxRequests,
    inboxRefs,
    auxTitle,
    summary: {
      inboxDeliveredCount: logs.inboxDeliveredCount,
      totalLedgerModelTurns: auxTitle.totalLedgerRows,
      taskWakeTotalDecisions: totalWakeDecisions,
      taskWakeFoldedCount: logs.taskWakeDecisions.fold,
      taskWakeFoldedRatioPct: foldedRatioPct,
      inboxCoalesceFlushedCount: logs.inboxCoalesceFlushedCount,
      inboxBatchFlushedCount: logs.inboxBatchFlushedCount,
      inboxBatchMergedMessages: logs.inboxBatchMergedMessages,
      silentNoActionAckCount: logs.silentNoActionAckCount,
      offloadedReplyRefCount: logs.offloadedReplyRefCount,
      sdkCoalescedSignals: logs.coalescedNotificationSignals,
      refOrReceiptRatioPct,
      wakePolicyDirectNote: 'src-tauri/src/wake_policy.rs supports bounded 2-3s short-window batching for internal non-blocking replies while preserving zero-delay Direct delivery for human/IM/request/error/Goal-dependency traffic.',
    },
  };
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

export function formatCrossSessionWakeMarkdown(report) {
  const lines = [];
  lines.push('# Cross-Session Wake Policy, Ref/Receipt & Auxiliary Call Audit');
  lines.push('');
  lines.push(`- 扫描日志窗口: ${report.logs.earliestLogFile ?? 'N/A'} ~ ${report.logs.latestLogFile ?? 'N/A'}（共 ${report.logs.logFilesCount} 个 unified 日志文件，${fmtNum(report.logs.totalLinesScanned)} 行）`);
  lines.push('');

  lines.push('## 1. 跨会话投递、唤醒与合批/折叠指标');
  lines.push('');
  lines.push(`- \`[inbox] delivered\` 成功投递次数: ${fmtNum(report.logs.inboxDeliveredCount)}（拒收/失败: ${fmtNum(report.logs.inboxRejectedOrFailedCount)}）`);
  lines.push(`- \`[session-watch]\` 注册数: ${fmtNum(report.logs.sessionWatchRegisteredCount)} | 关联事件日志数: ${fmtNum(report.logs.sessionWatchEventCount)}`);
  lines.push(`- 账本去重后总模型 Turn 行数（作为模型唤醒代理口径，非精确唤醒事件计数）: ${fmtNum(report.auxTitle.totalLedgerRows)}`);
  lines.push(`- \`[task-wake]\` 策略决策总数: ${fmtNum(report.summary.taskWakeTotalDecisions)}（fold=${fmtNum(report.logs.taskWakeDecisions.fold)}, defer=${fmtNum(report.logs.taskWakeDecisions.defer)}, park=${fmtNum(report.logs.taskWakeDecisions.park)}, drop=${fmtNum(report.logs.taskWakeDecisions.drop)}, reject=${fmtNum(report.logs.taskWakeDecisions.reject)}）`);
  lines.push(`- 宿主 \`[inbox/coalesce] flushed\` 收件箱合批次数: ${fmtNum(report.logs.inboxCoalesceFlushedCount)}`);
  lines.push(`- Rust 短窗合批 \`[inbox] batch_flushed\` 次数: ${fmtNum(report.logs.inboxBatchFlushedCount)}（合并回执条数: ${fmtNum(report.logs.inboxBatchMergedMessages)}）`);
  lines.push(`- 显式无动作静默 \`[inbox] silent_no_action_ack\` 次数: ${fmtNum(report.logs.silentNoActionAckCount)} | 默认 Ref 卸载 \`[inbox] offloaded_reply_ref\` 次数: ${fmtNum(report.logs.offloadedReplyRefCount)}`);
  lines.push(`- 其余 SDK/事件 \`coalesc\` 通知合批信号数: ${fmtNum(report.logs.coalescedNotificationSignals)}`);
  lines.push(`- 机制核验注记: ${report.summary.wakePolicyDirectNote}`);
  lines.push('');

  lines.push('## 2. `Full` vs `Ref/Receipt` 投影分布与载荷字节统计');
  lines.push('');
  lines.push(`- \`inbox-requests/*.json\` 总数: ${fmtNum(report.inboxRequests.totalFiles)}（其中 \`replyBack=true\`: ${fmtNum(report.inboxRequests.replyBackTrueCount)}）`);
  lines.push(`  - \`full\`: ${fmtNum(report.inboxRequests.modeCounts.full)}`);
  lines.push(`  - \`ref\`: ${fmtNum(report.inboxRequests.modeCounts.ref)}`);
  lines.push(`  - \`receipt\`: ${fmtNum(report.inboxRequests.modeCounts.receipt)}`);
  lines.push(`  - \`unspecified\`: ${fmtNum(report.inboxRequests.modeCounts.unspecified)}`);
  lines.push(`  - 已标明模式中 \`Ref/Receipt\` 占比: ${report.summary.refOrReceiptRatioPct !== null ? `${report.summary.refOrReceiptRatioPct}%` : 'N/A（请求元数据未显式记录 resultMode）'}`);
  lines.push(`- \`inbox-refs/*\` 卸载文件数: ${fmtNum(report.inboxRefs.count)} | 总字节: ${fmtNum(report.inboxRefs.totalBytes)} B`);
  lines.push(`  - 字节分布: mean=${fmtNum(report.inboxRefs.meanBytes)} B | P50=${fmtNum(report.inboxRefs.p50Bytes)} B | P95=${fmtNum(report.inboxRefs.p95Bytes)} B | Max=${fmtNum(report.inboxRefs.maxBytes)} B`);
  if (report.inboxRequests.payloadBytes.count > 0) {
    const p = report.inboxRequests.payloadBytes;
    lines.push(`- \`inbox-requests\` 内联正文载荷字节分布（样本 ${fmtNum(p.count)}）: mean=${fmtNum(p.meanBytes)} B | P50=${fmtNum(p.p50Bytes)} B | P95=${fmtNum(p.p95Bytes)} B | Max=${fmtNum(p.maxBytes)} B`);
  }
  lines.push('');

  lines.push('## 3. 隐性辅助调用（`aux_title_gen` 自动标题生成）');
  lines.push('');
  lines.push(`- 账本 \`aux_title_gen\` 行数: ${fmtNum(report.auxTitle.auxTitleGenRows)} / ${fmtNum(report.auxTitle.totalLedgerRows)}（占比 ${report.auxTitle.auxTitleGenTurnSharePct}%）`);
  lines.push(`- 消耗 Token: input=${fmtNum(report.auxTitle.auxInputTokens)}, output=${fmtNum(report.auxTitle.auxOutputTokens)}, cacheRead=${fmtNum(report.auxTitle.auxCacheReadTokens)}, cacheWrite=${fmtNum(report.auxTitle.auxCacheWriteTokens)}（占总 Token ${report.auxTitle.auxTokenSharePct}%）`);
  lines.push(`- 日志命中辅助标题信号数: ${fmtNum(report.logs.titleGenLogSignals)}`);
  lines.push('');
  return lines.join('\n');
}

function parseCliArgs(argv) {
  let dataDir = path.join(os.homedir(), '.agenteam');
  let format = 'markdown';
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i];
    }
  }
  return { dataDir, format, outPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { dataDir, format, outPath } = parseCliArgs(process.argv.slice(2));
  const report = auditCrossSessionWake({ dataDir });
  const rendered = format === 'json'
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatCrossSessionWakeMarkdown(report)}\n`;
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered, 'utf8');
  } else {
    process.stdout.write(rendered);
  }
}
