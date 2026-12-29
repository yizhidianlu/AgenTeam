/**
 * Host-side reporter into the Rust usage ledger
 * (`src-tauri/src/usage_ledger.rs`) over the existing Management API.
 *
 * - Fire-and-forget, off the request path: a failed report is logged and
 *   never delays or fails a turn.
 * - Identity: the Session activity credential; Rust resolves the Product
 *   Session. Payloads only carry ids and numbers.
 * - Turn usage is reported only at a real terminal (never on "idle"). Failed,
 *   aborted and compaction terminals are recorded with their status so tokens
 *   already consumed are not silently dropped. A field the Runtime did not
 *   report stays absent; an explicit 0 stays 0.
 */
import { managementApi } from '../utils/management-api-client';
import { currentSessionActivityToken } from '../session-engine/activity-reporter';
import { nonCachedCodexInputTokens } from '../runtimes/codex-token-usage';

/** Terminal classification the ledger stores alongside the token row. */
export type UsageTurnStatus = 'completed' | 'failed' | 'aborted' | 'compaction';

export interface ModelTokenUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** Anthropic `cache_creation_input_tokens`. */
  cacheWriteTokens?: number;
  /** Reasoning/thinking output reported separately by some Runtimes. */
  thinkingTokens?: number;
}

export interface TurnUsageReport {
  turnId: string;
  runtime: string;
  providerId?: string;
  completedAtMs: number;
  source: 'builtin-sdk-result' | 'external-turn' | 'aux_title_gen';
  status: UsageTurnStatus;
  models: ModelTokenUsage[];
}

type UsageLike = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  thinkingTokens?: number;
};

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function toModelTokens(
  model: string,
  usage: UsageLike,
  runtime?: string,
): ModelTokenUsage {
  const rawInput = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  const cacheRead = count(usage.cacheReadTokens);
  const cacheWrite = count(usage.cacheCreationTokens);
  const thinking = count(usage.thinkingTokens);
  // Codex (OpenAI Responses) reports cached tokens inside inputTokens; the
  // ledger prices them as separate line items and must not double count.
  const input = runtime === 'codex'
    ? nonCachedCodexInputTokens(rawInput, cacheRead, cacheWrite)
    : rawInput;
  return {
    model,
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
  };
}

/**
 * Build the per-model rows of a turn from the turn usage the adapter already
 * settled (`MessageUsage` shape). Per-model breakdown wins; otherwise the flat
 * totals are attributed to the turn's primary model. Returns [] when no model
 * id is known (a row without a model cannot be priced or grouped).
 *
 * `runtime` participates only in cache normalization (Codex input is
 * cache-inclusive); it never changes the model attribution.
 */
export function buildTurnModelUsage(
  usage: (UsageLike & {
    model?: string;
    modelUsage?: Record<string, UsageLike>;
    unconfirmedLedgerUsage?: boolean;
  }) | null | undefined,
  fallbackModel?: string,
  runtime?: string,
): ModelTokenUsage[] {
  if (!usage || usage.unconfirmedLedgerUsage === true) return [];
  const perModel = usage.modelUsage
    ? Object.entries(usage.modelUsage).filter(([model]) => model.length > 0)
    : [];
  if (perModel.length > 0) {
    return perModel.slice(0, 32).map(([model, entry]) => toModelTokens(model, entry, runtime));
  }
  const model = usage.model || fallbackModel;
  return model ? [toModelTokens(model, usage, runtime)] : [];
}

/**
 * Build a ledger report for any real terminal, including failed / aborted /
 * compaction turns. A missing completion instant or turn id still yields null:
 * a row without attribution cannot be priced or deduped.
 */
export function terminalTurnUsageReport(input: {
  status: UsageTurnStatus;
  completedAt?: string;
  turnId?: string | null;
  runtime: string;
  providerId?: string | null;
  source: TurnUsageReport['source'];
  usage: Parameters<typeof buildTurnModelUsage>[0];
  fallbackModel?: string | null;
}): TurnUsageReport | null {
  if (!input.completedAt || !input.turnId) return null;
  if (input.usage?.unconfirmedLedgerUsage === true) return null;
  const completedAtMs = Date.parse(input.completedAt);
  if (!Number.isFinite(completedAtMs)) return null;
  const models = buildTurnModelUsage(
    input.usage,
    input.fallbackModel ?? undefined,
    input.runtime,
  );
  if (models.length === 0) return null;
  return {
    turnId: input.turnId,
    runtime: input.runtime,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    completedAtMs,
    source: input.source,
    status: input.status,
    models,
  };
}

/**
 * Successful-turn compatibility wrapper used by the existing adapters.
 * Stopped, failed, empty or merely-idle turns yield null; use
 * `terminalTurnUsageReport` to record those with their status.
 */
export function successfulTurnUsageReport(input: {
  succeeded: boolean;
  completedAt?: string;
  turnId?: string | null;
  runtime: string;
  providerId?: string | null;
  source: TurnUsageReport['source'];
  usage: Parameters<typeof buildTurnModelUsage>[0];
  fallbackModel?: string | null;
}): TurnUsageReport | null {
  if (!input.succeeded) return null;
  return terminalTurnUsageReport({
    status: 'completed',
    completedAt: input.completedAt,
    turnId: input.turnId,
    runtime: input.runtime,
    providerId: input.providerId,
    source: input.source,
    usage: input.usage,
    fallbackModel: input.fallbackModel,
  });
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_RETRY_DELAY_MS = 200;
const DEFAULT_MAX_QUEUE_SIZE = 128;

interface UsageReporterConfig {
  maxRetries: number;
  baseRetryDelayMs: number;
  maxQueueSize: number;
}

let reporterConfig: UsageReporterConfig = {
  maxRetries: DEFAULT_MAX_RETRIES,
  baseRetryDelayMs: DEFAULT_BASE_RETRY_DELAY_MS,
  maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
};

interface QueuedUsageReport {
  path: string;
  body: Record<string, unknown>;
  label: string;
  token: string;
}

const pendingQueue: QueuedUsageReport[] = [];
let droppedCount = 0;
let drainPromise: Promise<void> = Promise.resolve();
let draining = false;

function isNonRetryableManagementFailure(result: Record<string, unknown>): boolean {
  if (result.code === 'INPUT_VALIDATION_ERROR') return true;
  if (typeof result.status === 'number') {
    return result.status >= 400 && result.status < 500 && result.status !== 408 && result.status !== 429;
  }
  if (typeof result.error === 'string') {
    return /Management API (400|401|403|404|422)\b/.test(result.error);
  }
  return false;
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function deliverWithBoundedRetry(item: QueuedUsageReport): Promise<void> {
  const maxAttempts = 1 + Math.max(0, reporterConfig.maxRetries);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const result = await managementApi(item.path, 'POST', item.body, {
        timeoutMs: 2_000,
        sessionActivityToken: item.token,
      });
      if (result.ok === true) return;
      if (isNonRetryableManagementFailure(result) || attempt >= maxAttempts - 1) {
        console.warn(
          `[usage] Rust did not accept the ${item.label} report (attempt ${attempt + 1}/${maxAttempts})`,
          result.error ?? result.code ?? '',
        );
        return;
      }
    } catch (error: unknown) {
      if (attempt >= maxAttempts - 1) {
        console.warn(
          `[usage] Could not report ${item.label} after ${maxAttempts} attempts`,
          error,
        );
        return;
      }
    }
    const backoff = reporterConfig.baseRetryDelayMs * Math.pow(2, attempt);
    await delayMs(backoff);
  }
}

function kickDrain(): void {
  if (draining) return;
  draining = true;
  drainPromise = drainPromise
    .then(async () => {
      try {
        while (pendingQueue.length > 0) {
          const next = pendingQueue.shift();
          if (!next) continue;
          await deliverWithBoundedRetry(next);
        }
      } finally {
        draining = false;
        if (pendingQueue.length > 0) {
          kickDrain();
        }
      }
    })
    .catch(() => {
      draining = false;
    });
}

function post(path: string, body: Record<string, unknown>, label: string): void {
  const token = currentSessionActivityToken();
  if (!token) return; // Global Sidecar or tests: no Session to attribute to.
  const limit = Math.max(1, reporterConfig.maxQueueSize);
  while (pendingQueue.length >= limit) {
    pendingQueue.shift();
    droppedCount += 1;
    console.warn(`[usage] Usage report queue full (limit=${limit}); dropped oldest pending report (totalDropped=${droppedCount})`);
  }
  pendingQueue.push({ path, body, label, token });
  kickDrain();
}

export function reportTurnUsage(report: TurnUsageReport | null): void {
  if (!report || !report.turnId || report.models.length === 0) return;
  // Strictly preserve wire shape for Rust `#[serde(deny_unknown_fields)]`.
  const wireBody: Record<string, unknown> = {
    turnId: report.turnId,
    runtime: report.runtime,
    ...(report.providerId ? { providerId: report.providerId } : {}),
    completedAtMs: report.completedAtMs,
    source: report.source,
    status: report.status,
    models: report.models,
  };
  post('/api/usage/turn', wireBody, 'turn usage');
}

/** Test-only: wait for queued reports and in-flight retries to settle. */
export async function __flushUsageReportsForTests(): Promise<void> {
  while (draining || pendingQueue.length > 0) {
    await drainPromise;
  }
}

/** Test-only: configure bounded retry & queue limits. */
export function __configureUsageReporterForTests(
  overrides?: Partial<UsageReporterConfig>,
): void {
  reporterConfig = {
    maxRetries: overrides?.maxRetries ?? DEFAULT_MAX_RETRIES,
    baseRetryDelayMs: overrides?.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS,
    maxQueueSize: overrides?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE,
  };
}

/** Test-only: reset reporter queue and config. */
export function __resetUsageReporterForTests(): void {
  pendingQueue.length = 0;
  droppedCount = 0;
  reporterConfig = {
    maxRetries: DEFAULT_MAX_RETRIES,
    baseRetryDelayMs: DEFAULT_BASE_RETRY_DELAY_MS,
    maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
  };
}

/** Test-only: inspect queue and drop counters. */
export function __getUsageReporterStatsForTests(): { droppedCount: number; pendingCount: number } {
  return {
    droppedCount,
    pendingCount: pendingQueue.length,
  };
}
