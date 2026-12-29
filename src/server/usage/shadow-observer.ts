/**
 * Lightweight, opt-in shadow observer for turn usage metering (#145-W0A).
 *
 * - Never touches the canonical Rust usage ledger (`~/.agenteam/usage/ledger-*.jsonl`)
 *   and never alters the `/api/usage/turn` wire body (which uses `#[serde(deny_unknown_fields)]`).
 * - Default mode performs zero disk I/O and retains only a bounded in-memory ring
 *   buffer (64 entries) for diagnostics and unit tests.
 * - When `AGENTEAM_USAGE_SHADOW_OBSERVE=1` or `AGENTEAM_USAGE_SHADOW_PATH` is set,
 *   sanitized JSONL records (ids, enums, and numeric counters only — never prompts,
 *   replies, or secrets) are appended asynchronously to the configured shadow file.
 */
import * as fs from 'fs';
import * as path from 'path';
import { resolveAgenteamDataPath } from '../utils/data-root';
import type {
  ModelUsageEntryLike,
  UsageCompleteness,
  UsageSourceGranularity,
} from '../utils/sdk-turn-outcome';
import type { ModelTokenUsage, TurnUsageReport, UsageTurnStatus } from './usage-reporter';

export interface UsageShadowComparison {
  cumulativeDelta?: Record<string, ModelUsageEntryLike>;
  perMessageDelta?: Record<string, ModelUsageEntryLike>;
  diffInputTokens?: number;
  diffOutputTokens?: number;
  regressedModels?: string[];
  vanishedModels?: string[];
  recoveredModels?: string[];
  unobservableRegressedModels?: string[];
  unverifiedCrossGenerationModels?: string[];
  crossGenerationResetModels?: string[];
  crossGenerationUnverifiedAggregate?: boolean;
}

export interface UsageShadowObservation {
  timestamp: string;
  sessionId?: string;
  turnId: string;
  runtime: string;
  providerId?: string;
  status: UsageTurnStatus;
  source: TurnUsageReport['source'];
  granularity: UsageSourceGranularity;
  completeness: UsageCompleteness;
  reportedModels: ModelTokenUsage[];
  shadowComparison?: UsageShadowComparison;
}

export interface RecordUsageShadowInput {
  sessionId?: string | null;
  turnId?: string | null;
  runtime: string;
  providerId?: string | null;
  status: UsageTurnStatus;
  source: TurnUsageReport['source'];
  granularity: UsageSourceGranularity;
  completeness: UsageCompleteness;
  reportedModels: ModelTokenUsage[];
  shadowComparison?: UsageShadowComparison;
}

const MAX_RING_ENTRIES = 64;
const ringBuffer: UsageShadowObservation[] = [];
let writeChain: Promise<void> = Promise.resolve();

function sanitizeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function sanitizeSignedNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : undefined;
}

function sanitizeModelEntryMap(
  map: Record<string, ModelUsageEntryLike> | undefined,
): Record<string, ModelUsageEntryLike> | undefined {
  if (!map) return undefined;
  const entries = Object.entries(map).filter(([k]) => typeof k === 'string' && k.length > 0).slice(0, 32);
  if (entries.length === 0) return undefined;
  const out: Record<string, ModelUsageEntryLike> = {};
  for (const [model, entry] of entries) {
    out[model] = {
      inputTokens: sanitizeNumber(entry.inputTokens) ?? 0,
      outputTokens: sanitizeNumber(entry.outputTokens) ?? 0,
      ...(sanitizeNumber(entry.cacheReadTokens) !== undefined ? { cacheReadTokens: sanitizeNumber(entry.cacheReadTokens) } : {}),
      ...(sanitizeNumber(entry.cacheCreationTokens) !== undefined ? { cacheCreationTokens: sanitizeNumber(entry.cacheCreationTokens) } : {}),
    };
  }
  return out;
}

function sumMapTokens(map: Record<string, ModelUsageEntryLike> | undefined): { input: number; output: number } | null {
  if (!map) return null;
  let input = 0;
  let output = 0;
  let hasAny = false;
  for (const entry of Object.values(map)) {
    input += sanitizeNumber(entry.inputTokens) ?? 0;
    output += sanitizeNumber(entry.outputTokens) ?? 0;
    hasAny = true;
  }
  return hasAny ? { input, output } : null;
}

function sanitizeComparison(comp: UsageShadowComparison | undefined): UsageShadowComparison | undefined {
  if (!comp) return undefined;
  const cumulativeDelta = sanitizeModelEntryMap(comp.cumulativeDelta);
  const perMessageDelta = sanitizeModelEntryMap(comp.perMessageDelta);
  const cumSum = sumMapTokens(cumulativeDelta);
  const perSum = sumMapTokens(perMessageDelta);
  const diffInputTokens = sanitizeSignedNumber(comp.diffInputTokens)
    ?? (cumSum && perSum ? cumSum.input - perSum.input : undefined);
  const diffOutputTokens = sanitizeSignedNumber(comp.diffOutputTokens)
    ?? (cumSum && perSum ? cumSum.output - perSum.output : undefined);

  const sanitized: UsageShadowComparison = {
    ...(cumulativeDelta ? { cumulativeDelta } : {}),
    ...(perMessageDelta ? { perMessageDelta } : {}),
    ...(diffInputTokens !== undefined ? { diffInputTokens } : {}),
    ...(diffOutputTokens !== undefined ? { diffOutputTokens } : {}),
    ...(comp.regressedModels?.length ? { regressedModels: comp.regressedModels.slice(0, 32) } : {}),
    ...(comp.vanishedModels?.length ? { vanishedModels: comp.vanishedModels.slice(0, 32) } : {}),
    ...(comp.recoveredModels?.length ? { recoveredModels: comp.recoveredModels.slice(0, 32) } : {}),
    ...(comp.unobservableRegressedModels?.length ? { unobservableRegressedModels: comp.unobservableRegressedModels.slice(0, 32) } : {}),
    ...(comp.unverifiedCrossGenerationModels?.length ? { unverifiedCrossGenerationModels: comp.unverifiedCrossGenerationModels.slice(0, 32) } : {}),
    ...(comp.crossGenerationResetModels?.length ? { crossGenerationResetModels: comp.crossGenerationResetModels.slice(0, 32) } : {}),
    ...(comp.crossGenerationUnverifiedAggregate ? { crossGenerationUnverifiedAggregate: true } : {}),
  };
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function resolveShadowFilePath(): string | null {
  const explicitPath = process.env.AGENTEAM_USAGE_SHADOW_PATH?.trim();
  if (explicitPath) return explicitPath;
  if (process.env.AGENTEAM_USAGE_SHADOW_OBSERVE !== '1') return null;
  const dateStamp = new Date().toISOString().slice(0, 10);
  return resolveAgenteamDataPath('logs', `usage-shadow-${dateStamp}.jsonl`);
}

export function buildUsageShadowObservation(input: RecordUsageShadowInput): UsageShadowObservation | null {
  if (!input.turnId) return null;
  const reportedModels: ModelTokenUsage[] = input.reportedModels.slice(0, 32).map((m) => ({
    model: m.model,
    ...(sanitizeNumber(m.inputTokens) !== undefined ? { inputTokens: sanitizeNumber(m.inputTokens) } : {}),
    ...(sanitizeNumber(m.outputTokens) !== undefined ? { outputTokens: sanitizeNumber(m.outputTokens) } : {}),
    ...(sanitizeNumber(m.cacheReadTokens) !== undefined ? { cacheReadTokens: sanitizeNumber(m.cacheReadTokens) } : {}),
    ...(sanitizeNumber(m.cacheWriteTokens) !== undefined ? { cacheWriteTokens: sanitizeNumber(m.cacheWriteTokens) } : {}),
    ...(sanitizeNumber(m.thinkingTokens) !== undefined ? { thinkingTokens: sanitizeNumber(m.thinkingTokens) } : {}),
  }));
  const shadowComparison = sanitizeComparison(input.shadowComparison);
  return {
    timestamp: new Date().toISOString(),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    turnId: input.turnId,
    runtime: input.runtime,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    status: input.status,
    source: input.source,
    granularity: input.granularity,
    completeness: input.completeness,
    reportedModels,
    ...(shadowComparison ? { shadowComparison } : {}),
  };
}

export function recordUsageShadowObservation(input: RecordUsageShadowInput): UsageShadowObservation | null {
  const record = buildUsageShadowObservation(input);
  if (!record) return null;

  ringBuffer.push(record);
  if (ringBuffer.length > MAX_RING_ENTRIES) {
    ringBuffer.splice(0, ringBuffer.length - MAX_RING_ENTRIES);
  }

  const targetPath = resolveShadowFilePath();
  if (targetPath) {
    const line = `${JSON.stringify(record)}\n`;
    writeChain = writeChain
      .then(async () => {
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.promises.appendFile(targetPath, line, 'utf8');
      })
      .catch(() => {
        // Shadow observation is strictly best-effort and must never affect turns.
      });
  }

  return record;
}

export function getRecentUsageShadowObservations(): readonly UsageShadowObservation[] {
  return [...ringBuffer];
}

export function __clearUsageShadowObservationsForTests(): void {
  ringBuffer.length = 0;
}

export function __flushUsageShadowWritesForTests(): Promise<void> {
  return writeChain;
}
