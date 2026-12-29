#!/usr/bin/env node
/**
 * Read-only usage ledger auditor (#145-W0A).
 *
 * - Strictly read-only: NEVER modifies or writes to `<dataDir>/usage/ledger-*.jsonl`
 *   or any existing file inside `<dataDir>`.
 * - Deduplicates rows with the exact Rust `UsageRow::key()` tuple
 *   `(sessionId, turnId, model, status)`.
 * - Separates billing channels strictly into:
 *   1. `api_metered_estimate` (API / custom metered rate estimate)
 *   2. `catalog_list_price_equivalent` (catalog list-price reference only; NEVER "actual spend")
 *   3. `subscription_or_quota` (subscription / org quota)
 *   4. `unknown_unpriced` (unknown / unpriced)
 * - Detects suspected cross-model cascade resets, restart cumulative replays,
 *   and single-turn extreme token spikes with sanitized ID prefixes only.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const SUBSCRIPTION_OR_QUOTA_PROVIDERS = new Set([
  'antigravity-cli',
  'anthropic-sub',
  'xai-sub',
]);

const API_METERED_PROVIDERS = new Set([
  'deepseek',
  'zenmux',
  'openrouter',
  'openai',
  'anthropic',
  'volcengine',
  'siliconflow',
  'moonshot',
  'zhipu',
  'minimax',
  'google',
  'gemini',
]);

function safeNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function shortId(v) {
  if (typeof v !== 'string' || !v) return 'unknown';
  return v.length <= 8 ? v : v.slice(0, 8);
}

function emptyBucket() {
  return {
    rows: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
  };
}

function addToBucket(bucket, row) {
  const input = safeNum(row.inputTokens);
  const output = safeNum(row.outputTokens);
  const cacheRead = safeNum(row.cacheReadTokens);
  const cacheWrite = safeNum(row.cacheWriteTokens);
  const thinking = safeNum(row.thinkingTokens);
  bucket.rows += 1;
  bucket.inputTokens += input;
  bucket.outputTokens += output;
  bucket.cacheReadTokens += cacheRead;
  bucket.cacheWriteTokens += cacheWrite;
  bucket.thinkingTokens += thinking;
  bucket.totalTokens += input + output + cacheRead + cacheWrite + thinking;
}

export function classifyBillingChannel(row, providerTypes = new Map()) {
  const runtime = String(row.runtime || 'unknown');
  const providerId = row.providerId ? String(row.providerId) : '';

  if (
    runtime === 'antigravity'
    || SUBSCRIPTION_OR_QUOTA_PROVIDERS.has(providerId)
    || providerId.startsWith('org:')
  ) {
    return 'subscription_or_quota';
  }
  if (runtime === 'codex' && !providerId) {
    return 'subscription_or_quota';
  }
  if (providerId && (API_METERED_PROVIDERS.has(providerId) || providerTypes.get(providerId) === 'api')) {
    return 'api_metered_estimate';
  }
  if (providerId) {
    return 'catalog_list_price_equivalent';
  }
  return 'unknown_unpriced';
}

function loadProviderTypesReadOnly(dataDir) {
  const map = new Map();
  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const providers = Array.isArray(parsed?.providers) ? parsed.providers : [];
    for (const p of providers) {
      if (p && typeof p.id === 'string') {
        const authMode = typeof p.authMode === 'string' ? p.authMode : '';
        if (authMode === 'subscription' || authMode === 'oauth') {
          map.set(p.id, 'subscription');
        } else if (typeof p.type === 'string' || typeof p.baseUrl === 'string') {
          map.set(p.id, 'api');
        }
      }
    }
  } catch {
    // Ignore unreadable config; ledger audit still proceeds.
  }
  return map;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function auditUsageLedger({ dataDir }) {
  const usageDir = path.join(dataDir, 'usage');
  const ledgerFiles = fs.existsSync(usageDir)
    ? fs.readdirSync(usageDir)
      .filter((name) => name.startsWith('ledger-') && name.endsWith('.jsonl'))
      .sort()
    : [];

  const providerTypes = loadProviderTypesReadOnly(dataDir);
  const dedupedMap = new Map();
  let rawRowCount = 0;
  let malformedRowCount = 0;
  let duplicateRowCount = 0;
  let minTimestampMs = Number.POSITIVE_INFINITY;
  let maxTimestampMs = 0;

  for (const fileName of ledgerFiles) {
    const filePath = path.join(usageDir, fileName);
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      rawRowCount += 1;
      let row;
      try {
        row = JSON.parse(trimmed);
      } catch {
        malformedRowCount += 1;
        continue;
      }
      if (!row || typeof row !== 'object' || !row.sessionId || !row.turnId || !row.model) {
        malformedRowCount += 1;
        continue;
      }
      const status = typeof row.status === 'string' && row.status ? row.status : 'completed';
      const key = `${row.sessionId}\0${row.turnId}\0${row.model}\0${status}`;
      if (dedupedMap.has(key)) {
        duplicateRowCount += 1;
        continue;
      }
      const normalized = {
        sessionId: String(row.sessionId),
        turnId: String(row.turnId),
        providerId: row.providerId ? String(row.providerId) : undefined,
        model: String(row.model),
        runtime: String(row.runtime || 'unknown'),
        source: String(row.source || 'unknown'),
        status,
        completedAtMs: safeNum(row.completedAtMs),
        inputTokens: safeNum(row.inputTokens),
        outputTokens: safeNum(row.outputTokens),
        cacheReadTokens: safeNum(row.cacheReadTokens),
        cacheWriteTokens: safeNum(row.cacheWriteTokens),
        thinkingTokens: safeNum(row.thinkingTokens),
      };
      if (normalized.completedAtMs > 0) {
        if (normalized.completedAtMs < minTimestampMs) minTimestampMs = normalized.completedAtMs;
        if (normalized.completedAtMs > maxTimestampMs) maxTimestampMs = normalized.completedAtMs;
      }
      dedupedMap.set(key, normalized);
    }
  }

  const dedupedRows = [...dedupedMap.values()];
  const totals = emptyBucket();
  const byRuntime = {};
  const bySource = {};
  const byStatus = {};
  const byModel = {};
  const byBillingChannel = {
    api_metered_estimate: emptyBucket(),
    catalog_list_price_equivalent: emptyBucket(),
    subscription_or_quota: emptyBucket(),
    unknown_unpriced: emptyBucket(),
  };

  const bySession = new Map();

  for (const row of dedupedRows) {
    addToBucket(totals, row);

    byRuntime[row.runtime] ??= emptyBucket();
    addToBucket(byRuntime[row.runtime], row);

    bySource[row.source] ??= emptyBucket();
    addToBucket(bySource[row.source], row);

    byStatus[row.status] ??= emptyBucket();
    addToBucket(byStatus[row.status], row);

    byModel[row.model] ??= emptyBucket();
    addToBucket(byModel[row.model], row);

    const channel = classifyBillingChannel(row, providerTypes);
    addToBucket(byBillingChannel[channel], row);

    const list = bySession.get(row.sessionId) ?? [];
    list.push(row);
    bySession.set(row.sessionId, list);
  }

  // Deterministic anomaly detection (sanitized ID prefixes + numeric evidence only).
  const suspectedAnomalies = [];
  const anomalyCounts = {
    cross_model_cascade_reset_suspect: 0,
    restart_cumulative_replay_suspect: 0,
    single_turn_extreme_spike: 0,
  };

  for (const [sessionId, rows] of bySession.entries()) {
    rows.sort((a, b) => a.completedAtMs - b.completedAtMs);

    const perModelRunning = new Map();
    const perModelRecentInputs = new Map();
    const perModelRecentCacheReads = new Map();
    const seenModels = new Set();
    let prevRowTimeMs = 0;

    for (const row of rows) {
      seenModels.add(row.model);
      const running = perModelRunning.get(row.model) ?? { input: 0, output: 0, cacheRead: 0, turns: 0 };
      const recentInputs = perModelRecentInputs.get(row.model) ?? [];
      const recentCacheReads = perModelRecentCacheReads.get(row.model) ?? [];

      const gapMs = prevRowTimeMs > 0 && row.completedAtMs > prevRowTimeMs
        ? row.completedAtMs - prevRowTimeMs
        : 0;

      if (row.runtime === 'builtin' && running.turns >= 2) {
        const medInput = median(recentInputs);
        const medCache = median(recentCacheReads);
        const inputMatchesCumulative = running.input >= 10_000
          && row.inputTokens >= running.input * 0.85
          && (medInput === 0 || row.inputTokens >= medInput * 3);
        const cacheMatchesCumulative = running.cacheRead >= 50_000
          && row.cacheReadTokens >= running.cacheRead * 0.85
          && (medCache === 0 || row.cacheReadTokens >= medCache * 3);

        if (seenModels.size >= 2 && (inputMatchesCumulative || cacheMatchesCumulative)) {
          anomalyCounts.cross_model_cascade_reset_suspect += 1;
          suspectedAnomalies.push({
            rule: 'cross_model_cascade_reset_suspect',
            sessionPrefix: shortId(sessionId),
            turnPrefix: shortId(row.turnId),
            completedAtIso: row.completedAtMs ? new Date(row.completedAtMs).toISOString() : 'unknown',
            runtime: row.runtime,
            model: row.model,
            inputTokens: row.inputTokens,
            cacheReadTokens: row.cacheReadTokens,
            priorModelCumulativeInput: running.input,
            priorModelCumulativeCacheRead: running.cacheRead,
            sessionDistinctModels: seenModels.size,
          });
        } else if (gapMs >= 60_000 && (inputMatchesCumulative || cacheMatchesCumulative)) {
          anomalyCounts.restart_cumulative_replay_suspect += 1;
          suspectedAnomalies.push({
            rule: 'restart_cumulative_replay_suspect',
            sessionPrefix: shortId(sessionId),
            turnPrefix: shortId(row.turnId),
            completedAtIso: row.completedAtMs ? new Date(row.completedAtMs).toISOString() : 'unknown',
            runtime: row.runtime,
            model: row.model,
            gapSeconds: Math.round(gapMs / 1000),
            inputTokens: row.inputTokens,
            cacheReadTokens: row.cacheReadTokens,
            priorModelCumulativeInput: running.input,
            priorModelCumulativeCacheRead: running.cacheRead,
          });
        }
      }

      if (
        row.inputTokens >= 500_000
        || row.outputTokens >= 100_000
        || row.cacheReadTokens >= 5_000_000
      ) {
        anomalyCounts.single_turn_extreme_spike += 1;
        suspectedAnomalies.push({
          rule: 'single_turn_extreme_spike',
          sessionPrefix: shortId(sessionId),
          turnPrefix: shortId(row.turnId),
          completedAtIso: row.completedAtMs ? new Date(row.completedAtMs).toISOString() : 'unknown',
          runtime: row.runtime,
          model: row.model,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
        });
      }

      running.input += row.inputTokens;
      running.output += row.outputTokens;
      running.cacheRead += row.cacheReadTokens;
      running.turns += 1;
      perModelRunning.set(row.model, running);

      recentInputs.push(row.inputTokens);
      if (recentInputs.length > 5) recentInputs.shift();
      perModelRecentInputs.set(row.model, recentInputs);

      recentCacheReads.push(row.cacheReadTokens);
      if (recentCacheReads.length > 5) recentCacheReads.shift();
      perModelRecentCacheReads.set(row.model, recentCacheReads);

      if (row.completedAtMs > prevRowTimeMs) {
        prevRowTimeMs = row.completedAtMs;
      }
    }
  }

  suspectedAnomalies.sort((a, b) => (b.inputTokens + b.cacheReadTokens) - (a.inputTokens + a.cacheReadTokens));

  return {
    schemaVersion: 1,
    auditedAt: new Date().toISOString(),
    ledgerFiles,
    timeWindow: {
      startIso: Number.isFinite(minTimestampMs) ? new Date(minTimestampMs).toISOString() : null,
      endIso: maxTimestampMs > 0 ? new Date(maxTimestampMs).toISOString() : null,
    },
    counts: {
      rawRowCount,
      malformedRowCount,
      dedupedRowCount: dedupedRows.length,
      duplicateRowCount,
      distinctSessions: bySession.size,
    },
    totals,
    byRuntime,
    bySource,
    byStatus,
    byBillingChannel,
    byModel,
    anomalySummary: {
      totalSuspects: suspectedAnomalies.length,
      byRule: anomalyCounts,
      topSuspects: suspectedAnomalies.slice(0, 25),
    },
  };
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

export function formatUsageLedgerMarkdown(report) {
  const lines = [];
  lines.push('# Usage Ledger Read-Only Audit Report');
  lines.push('');
  lines.push(`- 扫描文件数: ${report.ledgerFiles.length} (${report.ledgerFiles.join(', ') || 'none'})`);
  lines.push(`- 覆盖时间窗: ${report.timeWindow.startIso ?? 'N/A'} ~ ${report.timeWindow.endIso ?? 'N/A'}`);
  lines.push(`- 原始行数: ${fmtNum(report.counts.rawRowCount)} | 去重有效行: ${fmtNum(report.counts.dedupedRowCount)} | 重复行: ${fmtNum(report.counts.duplicateRowCount)} | 损坏行: ${fmtNum(report.counts.malformedRowCount)} | 会话数: ${fmtNum(report.counts.distinctSessions)}`);
  lines.push(`- 总计 Token: input=${fmtNum(report.totals.inputTokens)}, output=${fmtNum(report.totals.outputTokens)}, cacheRead=${fmtNum(report.totals.cacheReadTokens)}, cacheWrite=${fmtNum(report.totals.cacheWriteTokens)}, thinking=${fmtNum(report.totals.thinkingTokens)}`);
  lines.push('');

  lines.push('## 按计费口径分类（严格区分按量估算、目录价等价、官方额度与未定价）');
  lines.push('');
  lines.push('| 口径分类 | 行数 | Input | Output | Cache Read | Cache Write | Thinking |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  const channelLabels = {
    api_metered_estimate: '按量估算（API / 自配单价估算）',
    catalog_list_price_equivalent: '目录价等价（Catalog List-Price Equivalent，非账单扣款）',
    subscription_or_quota: '官方额度 / 订阅通道（Subscription / Org Quota）',
    unknown_unpriced: '未定价 / 未知（Unknown）',
  };
  for (const [key, label] of Object.entries(channelLabels)) {
    const b = report.byBillingChannel[key] || emptyBucket();
    lines.push(`| ${label} | ${fmtNum(b.rows)} | ${fmtNum(b.inputTokens)} | ${fmtNum(b.outputTokens)} | ${fmtNum(b.cacheReadTokens)} | ${fmtNum(b.cacheWriteTokens)} | ${fmtNum(b.thinkingTokens)} |`);
  }
  lines.push('');

  lines.push('## 按 Runtime 拆分');
  lines.push('');
  lines.push('| Runtime | 行数 | Input | Output | Cache Read | Cache Write | Thinking |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const [runtime, b] of Object.entries(report.byRuntime).sort((a, b) => b[1].rows - a[1].rows)) {
    lines.push(`| ${runtime} | ${fmtNum(b.rows)} | ${fmtNum(b.inputTokens)} | ${fmtNum(b.outputTokens)} | ${fmtNum(b.cacheReadTokens)} | ${fmtNum(b.cacheWriteTokens)} | ${fmtNum(b.thinkingTokens)} |`);
  }
  lines.push('');

  lines.push('## 按 Source 拆分');
  lines.push('');
  lines.push('| Source | 行数 | Input | Output | Cache Read | Cache Write |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const [source, b] of Object.entries(report.bySource).sort((a, b) => b[1].rows - a[1].rows)) {
    lines.push(`| ${source} | ${fmtNum(b.rows)} | ${fmtNum(b.inputTokens)} | ${fmtNum(b.outputTokens)} | ${fmtNum(b.cacheReadTokens)} | ${fmtNum(b.cacheWriteTokens)} |`);
  }
  lines.push('');

  lines.push('## 按模型 Top 15');
  lines.push('');
  lines.push('| Model | 行数 | Input | Output | Cache Read | Thinking |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const [model, b] of Object.entries(report.byModel).sort((a, b) => b[1].totalTokens - a[1].totalTokens).slice(0, 15)) {
    lines.push(`| ${model} | ${fmtNum(b.rows)} | ${fmtNum(b.inputTokens)} | ${fmtNum(b.outputTokens)} | ${fmtNum(b.cacheReadTokens)} | ${fmtNum(b.thinkingTokens)} |`);
  }
  lines.push('');

  lines.push('## 疑似重启重记 / 跨模型连带清零 / 单轮峰值异常');
  lines.push('');
  lines.push(`- 检出总数: ${report.anomalySummary.totalSuspects}`);
  lines.push(`  - \`cross_model_cascade_reset_suspect\`: ${report.anomalySummary.byRule.cross_model_cascade_reset_suspect}`);
  lines.push(`  - \`restart_cumulative_replay_suspect\`: ${report.anomalySummary.byRule.restart_cumulative_replay_suspect}`);
  lines.push(`  - \`single_turn_extreme_spike\`: ${report.anomalySummary.byRule.single_turn_extreme_spike}`);
  if (report.anomalySummary.topSuspects.length > 0) {
    lines.push('');
    lines.push('| 规则 | 会话前缀 | Turn前缀 | 时间 (UTC) | Runtime | Model | Input | CacheRead | 证据参考 |');
    lines.push('|---|---|---|---|---|---|---:|---:|---|');
    for (const s of report.anomalySummary.topSuspects.slice(0, 15)) {
      const evidence = s.priorModelCumulativeInput !== undefined
        ? `priorCumIn=${fmtNum(s.priorModelCumulativeInput)}, priorCumCache=${fmtNum(s.priorModelCumulativeCacheRead)}`
        : `out=${fmtNum(s.outputTokens)}`;
      lines.push(`| ${s.rule} | \`${s.sessionPrefix}\` | \`${s.turnPrefix}\` | ${s.completedAtIso} | ${s.runtime} | ${s.model} | ${fmtNum(s.inputTokens)} | ${fmtNum(s.cacheReadTokens)} | ${evidence} |`);
    }
  }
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
  const report = auditUsageLedger({ dataDir });
  const rendered = format === 'json'
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatUsageLedgerMarkdown(report)}\n`;
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, rendered, 'utf8');
  } else {
    process.stdout.write(rendered);
  }
}
