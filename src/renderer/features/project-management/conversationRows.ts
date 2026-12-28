import { stripSystemWrapper } from '../../../shared/sessionTitle';

export function cleanTitle(raw: string, maxChars = 26) {
  const clean =
    stripSystemWrapper(raw ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(
        /(?:bearer|password|secret|token|api[_-]?key|密码|密钥)\s*[:=：]?\s*\S+|(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]+/gi,
        ' ',
      )
      .replace(/(?:https?:\/\/|[a-z]:[\\/]|[\\/])\S*|[\w-]{28,}/gi, ' ')
      .replace(/^(?:\s|你好[，,！!]?|麻烦你?|请帮我|帮我|请你?|谢谢)+/u, '')
      .split(/[。！？\n]/)[0]
      ?.trim() ?? '';
  return /[\p{L}\p{N}]/u.test(clean) ? Array.from(clean).slice(0, maxChars).join('') : '';
}
