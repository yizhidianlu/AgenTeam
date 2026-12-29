/**
 * Single source of truth for explicit assistant silence sentinels (`NO_REPLY` /
 * `<NO_REPLY>`).
 *
 * Shared across server (`channel-delivery.ts`, `im-mirror.ts`) and renderer
 * (`chatTimelineRows.ts`, `MessageList.tsx`). Keep semantics identical to Rust
 * `im::session_delivery::is_silent_assistant_reply_text`.
 */
import { SILENT_REPLY_TOKENS, leadingReplyBody, trimReply, sanitizeAssistantChannelText } from './assistantChannelText';
export {
  sanitizeAssistantChannelText,
  sanitizeAssistantStreamingText,
  SILENT_REPLY_TOKENS,
  stripAssistantProtocolEnvelopes,
  stripAssistantStreamingProtocolEnvelopes,
  stripTrailingSilentReply,
} from './assistantChannelText';

function matchesTokens(text: string, streaming: boolean): boolean {
  const trimmed = trimReply(text);
  if (!trimmed || (trimmed[0] !== '<' && trimmed[0] !== 'N')) return false;
  const remainder = leadingReplyBody(trimmed);
  if (!remainder) return true;
  if (remainder !== trimmed && SILENT_REPLY_TOKENS.some(token =>
    streaming ? token.startsWith(remainder) : token === remainder)) return true;
  const parts = trimmed.split(/\s+/);
  return parts.every((part, index) => SILENT_REPLY_TOKENS.some(token =>
    streaming && index === parts.length - 1 ? token.startsWith(part) : token === part));
}

export function isSilentAssistantReplyText(text: string): boolean {
  return matchesTokens(text, false);
}

export function isSilentAssistantReplyPrefix(text: string): boolean {
  return matchesTokens(text, true);
}

/** Only complete blocks have semantic boundaries. Never apply to token deltas. */
export function joinAssistantTextBlocks(blocks: readonly string[], separator = ''): string {
  const raw = blocks.join('');
  const body = sanitizeAssistantChannelText(raw);
  if (!body && raw.trim()) return 'NO_REPLY';
  // A synthetic separator inside a fence, identifier or sentinel can change
  // its meaning when the final transport scans the result again.
  return body === raw && !/NO_REPLY|`{3}|~{3}/.test(raw) ? blocks.join(separator) : body;
}
