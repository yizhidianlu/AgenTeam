/** Optional advisory hook. The host owns identity, effects and completion. */
export type MatterLightweightClassifier = (input: {
  quote: string;
  titles: string[];
  phase: 'dispatch' | 'question';
}, signal: AbortSignal) => Promise<{ intent?: 'new' | 'continue' | 'query' | 'confirmation'; title?: string; asks?: boolean }>;

function excerpt(value: string) {
  return /secret|credential|password|token|key|\.env|https?:|@|[\\/]|[a-z0-9_-]{24}/i.test(value)
    ? '' : Array.from(value.split(/[\r\n]/)[0]).slice(0, 80).join('');
}

export async function classifyMatter(
  phase: 'dispatch' | 'question', quote: string, titles: string[], classifier?: MatterLightweightClassifier,
) {
  const safe = excerpt(quote);
  if (!classifier || !safe) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1200);
  try {
    return await Promise.race([
      classifier({ phase, quote: safe, titles: titles.slice(0, 16).map(excerpt) }, controller.signal),
      new Promise<undefined>(resolve => controller.signal.addEventListener('abort', () => resolve(undefined))),
    ]);
  } catch {
    return;
  } finally {
    clearTimeout(timeout);
  }
}

let provider: MatterLightweightClassifier | undefined;
const pending = new Map<string, ReturnType<typeof classifyMatter>>();

export function setMatterClassifier(value?: MatterLightweightClassifier) {
  provider = value;
  pending.clear();
}

export function classifyTurnOnce(
  sessionId: string, turnId: string, phase: 'dispatch' | 'question', quote: string, titles: string[],
) {
  if (!provider) return;
  const key = JSON.stringify([sessionId, turnId, phase]);
  const prior = pending.get(key);
  if (prior) return prior;
  const result = classifyMatter(phase, quote, titles, provider);
  pending.set(key, result);
  if (pending.size > 128) pending.delete(pending.keys().next().value!);
  return result;
}
