/**
 * ISS-038 Wave 1B-2: Automatic bridge from `cuse` desktop-control tool calls
 * (both Builtin Bash/MCP hooks and external runtime tool events) to the Rust
 * Host desktop control companion coordinator (`/api/desktop-control/`).
 *
 * Security & privacy invariants:
 * - Never sends raw command text, keystrokes, typed text, window titles, or
 *   screenshot paths — only structured `{ phase, toolName, subcommand }`.
 * - Fails closed when the host reports `emergencyStopped: true` / `allowed: false`
 *   so same-turn follow-up `cuse` invocations stop immediately.
 * - Silently degrades in headless/test environments when no management API port
 *   is configured. A configured but unreachable host blocks all detected calls.
 */

import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { getCurrentProductSessionContext } from '../session-engine/product-session-binding';
import { managementRequestHeaders } from '../utils/management-api-client';

export type CuseCompanionPhase =
  | 'observing'
  | 'acting'
  | 'handover'
  | 'capture_start'
  | 'capture_end'
  | 'idle';

export type CuseForegroundRiskKind = 'none' | 'explicit_foreground' | 'unverified_background';

export interface DetectedCuseInvocation {
  subcommand: string;
  foregroundRisk: CuseForegroundRiskKind;
  requiresExplicitForegroundConfirm: boolean;
  isLegacyBatch: boolean;
  isCapture: boolean;
  prePhase: CuseCompanionPhase;
}

export interface CuseBridgeDeps {
  managementPort?: string;
  fetchFn?: typeof fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
  cwd?: string;
  allowedRoots?: string[];
  preApprovalGeneration?: number;
  onHeartbeatBlocked?: (reason: string) => void;
  heartbeatIntervalMs?: number;
}

export interface CusePreToolDecision {
  detected: boolean;
  blocked: boolean;
  reason?: string;
  subcommand?: string;
}

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'powershell',
  'pwsh',
  'run_command',
  'exec_command',
  'terminal',
  'execute_command',
]);

const CAPTURE_SUBCOMMANDS = new Set(['screenshot', 'capture', 'screen']);

const OBSERVE_SUBCOMMANDS = new Set([
  'windows',
  'window',
  'tree',
  'inspect',
  'list',
  'find',
  'get',
  'status',
  'apps',
  'displays',
  'cursor',
  'elements',
  'query',
  'info',
  'snapshot',
  'observe',
  'read-tree',
  'action-status',
  'capture-status',
  'doctor',
  'schema',
  'readme',
]);

const ACT_SUBCOMMANDS = new Set([
  'click',
  'double-click',
  'double_click',
  'right-click',
  'right_click',
  'move',
  'drag',
  'type',
  'type-text',
  'type_text',
  'set-value',
  'set_value',
  'press',
  'key',
  'hotkey',
  'scroll',
  'focus',
  'activate',
  'launch',
  'open',
  'close',
  'run',
  'batch',
  'act',
]);

function extractCommandText(toolInput: unknown): string | null {
  if (typeof toolInput === 'string') return toolInput;
  if (!toolInput || typeof toolInput !== 'object') return null;
  const obj = toolInput as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'CommandLine', 'script']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return null;
}

const WINDOW_READ = new Set([
  'list',
  'info',
  'get',
  'find',
  'inspect',
  'query',
  'status',
  'tree',
  'observe',
]);
const WINDOW_CONTROL = new Set([
  'focus',
  'activate',
  'close',
  'minimize',
  'maximize',
  'restore',
  'resize',
  'move',
]);
const SESSION_READ = new Set(['list', 'status', 'info', 'stop', 'close']);

// Keep the rank across shell boundaries so a nested background open can
// still yield to an observation in the outer command (and vice versa).
enum Priority {
  SessionRead,
  BackgroundOpen,
  Observation,
  Foreground,
  WindowControl,
  Action,
  Capture,
}

interface Activity {
  foregroundRisk?: CuseForegroundRiskKind;
  isLegacyBatch?: boolean;
  subcommand: string;
  priority: Priority;
}

function invalidDiscovery(subcommand: string): Activity {
  return { subcommand, priority: Priority.Foreground, foregroundRisk: 'unverified_background' };
}

function classifyDiscovery(sub: 'discover' | 'bind', args: string[]): Activity {
  const bind = sub === 'bind';
  const seen = new Set<string>();
  let target = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (bind && !arg.startsWith('-')) {
      if (target || !/^(?:(?:hwnd|cg):)?[a-f0-9]+$/i.test(arg)) return invalidDiscovery(sub);
      target = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq < 0 ? arg : arg.slice(0, eq);
    if (seen.has(key)) return invalidDiscovery(sub);
    seen.add(key);
    if (eq < 0 && (bind ? key === '--image' || key === '--full' : key === '--titles')) continue;
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (!value?.trim() || value.startsWith('-') || /[$%`]/.test(value)) return invalidDiscovery(sub);
    const number = /^\d+$/.test(value) ? Number(value) : NaN;
    if (bind) {
      if (key === '--app' && !target) target = true;
      else if (key === '--control' || key === '--label') continue;
      else if (key === '--mode' && value === 'background') continue;
      else if (key === '--lease-secs' && number >= 10 && number <= 1800) continue;
      else return invalidDiscovery(sub);
    } else {
      if (key === '--query') continue;
      if (key === '--source' && ['all', 'windows', 'apps', 'displays', 'providers'].includes(value)) continue;
      if (key === '--offset' && Number.isSafeInteger(number)) continue;
      if (key === '--limit' && number >= 1 && number <= 100) continue;
      return invalidDiscovery(sub);
    }
  }
  if (bind && (!target || (seen.has('--full') && seen.has('--control')))) return invalidDiscovery(sub);
  return {
    subcommand: sub, foregroundRisk: 'none',
    priority: seen.has('--image') ? Priority.Capture : bind ? Priority.BackgroundOpen : Priority.Observation,
  };
}

// Use the same effect checks for MCP without passing values to the companion.
function structuredDiscovery(sub: 'discover' | 'bind', input: unknown): Activity {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidDiscovery(sub);
  const args: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (sub === 'bind' && key === 'allow_restore' && value === false) continue;
    if (sub === 'bind' ? key === 'image' || key === 'full' : key === 'titles') {
      if (typeof value !== 'boolean') return invalidDiscovery(sub);
      if (value) args.push('--' + key);
      continue;
    }
    if (sub === 'bind' ? key === 'lease_secs' : key === 'limit' || key === 'offset') {
      if (!Number.isSafeInteger(value)) return invalidDiscovery(sub);
      args.push('--' + key.replace('_', '-'), String(value));
      continue;
    }
    const nullable = sub === 'bind' ? ['window', 'app', 'control', 'label'] : ['query'];
    if (nullable.includes(key) && value === null) continue;
    if (typeof value !== 'string' || !(nullable.includes(key) || key === (sub === 'bind' ? 'mode' : 'source'))) {
      return invalidDiscovery(sub);
    }
    if (key === 'window') {
      if (value.startsWith('-')) return invalidDiscovery(sub);
      args.push(value);
    } else args.push('--' + key, value);
  }
  return classifyDiscovery(sub, args);
}

export function cuseConfirmationReason(detected: DetectedCuseInvocation): string {
  return (detected.foregroundRisk === 'explicit_foreground'
    ? '该桌面控制命令属于前台/抢焦/批处理操作，可能切换窗口焦点或接管鼠标'
    : '无法确认该桌面控制命令为纯后台安全调用') + '，需本次人工确认（禁止永久自动放行）。';
}

function classifyCuseSubcommand(sub: string, tokens: ShellToken[], start: number, argsStart = 0): Activity {
  const phase = classifyPhase(sub, tokens, start, argsStart);
  if (sub === 'discover' || sub === 'bind') return phase;
  const verb = nextWord(tokens, start)?.word ?? '';
  const args = tokens.slice(argsStart).map(t => t.value.toLowerCase());
  const modes = args.flatMap((arg, i) => arg === '--mode' ? [args[i + 1]] :
    arg.startsWith('--mode=') ? [arg.slice(7)] : []);
  const isLegacyBatch = sub === 'batch';
  const explicit = isLegacyBatch || ['focus', 'activate', 'launch', 'open', 'window-prepare'].includes(sub)
    || (sub === 'window' && WINDOW_CONTROL.has(verb))
    || (sub === 'session' && modes.includes('foreground'));
  const unknown = sub === 'window' ? !WINDOW_READ.has(verb)
    : sub === 'session' ? !(SESSION_READ.has(verb) || ['open', 'start'].includes(verb))
       || args.includes('--foreground') || modes.length > 1 || modes.some(mode => mode !== 'background')
    : phase.subcommand === 'unknown';
  return { ...phase, isLegacyBatch, foregroundRisk: explicit ? 'explicit_foreground'
    : unknown ? 'unverified_background' : 'none' };
}

function classifyPhase(sub: string, tokens: ShellToken[], start: number, argsStart = 0): Activity {
  if (sub === 'discover' || sub === 'bind') {
    const unexpectedPrefix = tokens.slice(argsStart, start - 1)
      .some(({ value }) => value !== '--json' && value !== '--quiet');
    return unexpectedPrefix ? invalidDiscovery(sub) : classifyDiscovery(sub, tokens.slice(start).map(t => t.value));
  }
  if (CAPTURE_SUBCOMMANDS.has(sub)) return { subcommand: sub, priority: Priority.Capture };
  if (sub === 'window' || sub === 'session') {
    const verb = nextWord(tokens, start)?.word ?? '';
    if (sub === 'window') {
      if (WINDOW_CONTROL.has(verb))
        return {
          subcommand: 'window ' + verb,
          priority: Priority.WindowControl,
        };
      return {
        subcommand: WINDOW_READ.has(verb) ? 'window ' + verb : sub,
        priority: Priority.Observation,
      };
    }
    if (SESSION_READ.has(verb)) return { subcommand: sub, priority: Priority.SessionRead };
    const foreground = tokens.some(
      ({ value }, index) =>
        index >= argsStart &&
        (value.toLowerCase() === '--mode=foreground' ||
          (value.toLowerCase() === '--mode' &&
            tokens[index + 1]?.value.toLowerCase() === 'foreground')),
    );
    const background = !foreground && (verb === 'open' || verb === 'start');
    return {
      subcommand: sub,
      priority: background ? Priority.BackgroundOpen : Priority.Foreground,
    };
  }
  if (OBSERVE_SUBCOMMANDS.has(sub)) return { subcommand: sub, priority: Priority.Observation };
  return ACT_SUBCOMMANDS.has(sub)
    ? { subcommand: sub, priority: Priority.Action }
    : { subcommand: 'unknown', priority: Priority.Foreground };
}

const VALUE_TAKING_GLOBAL_FLAGS = new Set([
  '--format',
  '-f',
  '--timeout',
  '-t',
  '--out',
  '-o',
  '--output',
  '--config',
  '-c',
  '--log-level',
  '--display',
  '--monitor',
  '--target',
  '--window',
  '--app',
  '--profile',
  '--host',
  '--port',
  '--cwd',
  '--dir',
]);

const LEADING_COMMAND_WRAPPERS = new Set(['env', 'command', 'nohup', 'time']);

interface ShellToken {
  value: string;
  quoted: boolean;
  quoteChar: '"' | "'" | null;
}

const PS_VAR_NAME_RE = /^\$(?:\{[A-Za-z_][A-Za-z0-9_:]*\}|[A-Za-z_][A-Za-z0-9_:]*)$/;

function normalizePsVarName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('${') && trimmed.endsWith('}')) {
    return `$${trimmed.slice(2, -1).toLowerCase()}`;
  }
  return trimmed.toLowerCase();
}

/**
 * Split a shell command line into command segments at unquoted command
 * separators (`;`, `&&`, `||`, `|`, `&`, `(`, `)`, newlines), respecting single
 * and double quotes so mentions inside string arguments (e.g. `echo "excuse status"`,
 * `git commit -m "excuse reasons"`) never masquerade as a command invocation.
 *
 * Also normalizes PowerShell backtick line continuations, keeps PowerShell
 * `@(...)` array literals inside the current segment, and splits unquoted
 * PowerShell variable assignments (`$cuse="cuse.exe"`, `$env:CUSE="..."`,
 * `${cuse}="..."`) into `[lhs, "=", rhs]` tokens.
 */
function splitShellCommandSegments(rawCommand: string): ShellToken[][] {
  const command = rawCommand.replace(/`[ \t]*\r?\n/g, ' ');
  const segments: ShellToken[][] = [];
  let currentSegment: ShellToken[] = [];
  let currentToken = '';
  let currentQuoted = false;
  let currentQuoteChar: '"' | "'" | null = null;
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  let psArrayDepth = 0;

  const pushToken = () => {
    if (hasToken) {
      currentSegment.push({
        value: currentToken,
        quoted: currentQuoted,
        quoteChar: currentQuoteChar,
      });
      currentToken = '';
      currentQuoted = false;
      currentQuoteChar = null;
      hasToken = false;
    }
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        currentToken += command[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      currentToken += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      currentQuoted = true;
      currentQuoteChar = currentQuoteChar === null ? ch : currentQuoteChar;
      hasToken = true;
      continue;
    }

    if (ch === '=' && !currentQuoted && hasToken && PS_VAR_NAME_RE.test(currentToken)) {
      pushToken();
      currentSegment.push({ value: '=', quoted: false, quoteChar: null });
      continue;
    }

    // Preserve PowerShell array subexpressions `@(...)` inside the current segment.
    if (ch === '@' && command[i + 1] === '(') {
      psArrayDepth += 1;
      currentToken += '@(';
      hasToken = true;
      i += 1;
      continue;
    }

    if (psArrayDepth > 0 && (ch === '(' || ch === ')')) {
      if (ch === '(') {
        psArrayDepth += 1;
      } else {
        psArrayDepth -= 1;
      }
      currentToken += ch;
      hasToken = true;
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '(' || ch === ')') {
      pushSegment();
      continue;
    }

    if (ch === '|') {
      if (command[i + 1] === '|') i += 1;
      pushSegment();
      continue;
    }

    if (ch === '&') {
      // Preserve redirections like `2>&1` / `<&0` as part of the current token.
      const prev = i > 0 ? command[i - 1] : '';
      if (prev === '>' || prev === '<') {
        currentToken += ch;
        hasToken = true;
        continue;
      }
      if (command[i + 1] === '&') i += 1;
      pushSegment();
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    currentToken += ch;
    hasToken = true;
  }

  pushSegment();
  return segments;
}

function isCuseBinaryToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const base = trimmed.replace(/^.*[\\/]/, '').toLowerCase();
  return base === 'cuse' || base === 'cuse.exe';
}

function isPythonBinaryToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const base = trimmed.replace(/^.*[\\/]/, '').toLowerCase();
  return base === 'python' || base === 'python.exe' || base === 'python3' || base === 'python3.exe' || base === 'py' || base === 'py.exe';
}

function isCusePythonClientToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const base = trimmed.replace(/^.*[\\/]/, '').toLowerCase();
  return base === 'cuse_client.py';
}

function isPowerShellBinaryToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const base = trimmed.replace(/^.*[\\/]/, '').toLowerCase();
  return base === 'powershell' || base === 'powershell.exe' || base === 'pwsh' || base === 'pwsh.exe';
}

function isCmdBinaryToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const base = trimmed.replace(/^.*[\\/]/, '').toLowerCase();
  return base === 'cmd' || base === 'cmd.exe';
}

function isPosixShellBinaryToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const base = trimmed.replace(/^.*[\\/]/, '').toLowerCase();
  return (
    base === 'bash'
    || base === 'bash.exe'
    || base === 'sh'
    || base === 'sh.exe'
    || base === 'zsh'
    || base === 'zsh.exe'
  );
}

function isStartProcessCmdlet(token: string): boolean {
  const lower = token.trim().toLowerCase();
  return lower === 'start-process' || lower === 'saps';
}

function isPowerShellCommandFlag(flag: string): boolean {
  const lower = flag.toLowerCase();
  return lower.length >= 2 && lower.startsWith('-c') && '-command'.startsWith(lower);
}

const START_PROCESS_VALUELESS_SWITCHES = new Set([
  '-wait',
  '-passthru',
  '-nonewwindow',
  '-loaduserprofile',
  '-usenewenvironment',
  '-verbose',
  '-debug',
  '-whatif',
  '-confirm',
]);

function isTrackedCuseVar(
  token: ShellToken,
  cuseVars: Set<string>,
  allowDoubleQuoted = false,
): boolean {
  const quoteAllowed = !token.quoted || (allowDoubleQuoted && token.quoteChar === '"');
  return quoteAllowed && PS_VAR_NAME_RE.test(token.value) && cuseVars.has(normalizePsVarName(token.value));
}

function recordPowerShellCuseVarAssignment(
  tokens: ShellToken[],
  cuseVars: Set<string>,
): void {
  if (tokens.length < 3) return;
  const lhs = tokens[0];
  const eq = tokens[1];
  const rhs = tokens[2];
  if (lhs.quoted || eq.quoted || eq.value !== '=') return;
  if (!PS_VAR_NAME_RE.test(lhs.value)) return;
  const varName = normalizePsVarName(lhs.value);
  if (isCuseBinaryToken(rhs.value) || isTrackedCuseVar(rhs, cuseVars, true)) {
    cuseVars.add(varName);
  } else {
    cuseVars.delete(varName);
  }
}

function normalizeStartProcessArgToken(rawValue: string): ShellToken[] {
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  // Normalize PowerShell array wrappers `@(...)` and comma-separated argument lists
  // such as `'click','10','20'` or `@('--json', 'screenshot')`.
  const unwrapped = trimmed.replace(/^@\(/, '').replace(/\)+$/, '').trim();
  if (!unwrapped) return [];
  const normalized = unwrapped.replace(/,/g, ' ');
  const parsed = splitShellCommandSegments(normalized);
  const out: ShellToken[] = [];
  for (const seg of parsed) {
    out.push(...seg);
  }
  return out;
}

function nextWord(tokens: ShellToken[], startIdx: number): { word: string; index: number } | null {
  // Scan post-binary tokens, skipping leading global flags (`--json`, `--format json`, `--timeout=5000`, etc.).
  for (let j = startIdx; j < tokens.length; j += 1) {
    const raw = tokens[j].value.trim();
    if (!raw) continue;
    if (raw === '--') break;
    if (raw.startsWith('-')) {
      const lower = raw.toLowerCase();
      if (lower === '--help' || lower === '-h' || lower === '--version' || lower === '-v') {
        return null;
      }
      if (raw.includes('=')) {
        continue;
      }
      if (VALUE_TAKING_GLOBAL_FLAGS.has(lower) || lower === '--mode') {
        j += 1; // skip paired flag value
        continue;
      }
      continue;
    }
    if (/^[a-z][a-z0-9_-]*$/i.test(raw)) {
      return { word: raw.toLowerCase(), index: j };
    }
    return null;
  }
  return null;
}

function extractSubcommandAfterIndex(tokens: ShellToken[], startIdx: number): Activity | null {
  const first = nextWord(tokens, startIdx);
  return first ? classifyCuseSubcommand(first.word, tokens, first.index + 1, startIdx) : classifyCuseSubcommand('unknown', tokens, startIdx, startIdx);
}

function extractSubcommandFromStartProcess(
  tokens: ShellToken[],
  startIdx: number,
  cuseVars: Set<string>,
): Activity | null {
  let targetFile: ShellToken | null = null;
  const argTokens: ShellToken[] = [];

  for (let p = startIdx; p < tokens.length; p += 1) {
    const tok = tokens[p];
    const colonIdx = !tok.quoted && tok.value.startsWith('-') ? tok.value.indexOf(':') : -1;
    const hasInlineValue = colonIdx > 0;
    const flagBase = (hasInlineValue ? tok.value.slice(0, colonIdx) : tok.value).toLowerCase();
    const inlineVal = hasInlineValue ? tok.value.slice(colonIdx + 1) : null;

    if (!tok.quoted && (flagBase === '-filepath' || flagBase === '-file')) {
      if (inlineVal !== null) {
        targetFile = { value: inlineVal, quoted: false, quoteChar: null };
      } else if (p + 1 < tokens.length) {
        targetFile = tokens[p + 1];
        p += 1;
      }
      continue;
    }
    if (!tok.quoted && (flagBase === '-argumentlist' || flagBase === '-args')) {
      if (inlineVal !== null) {
        argTokens.push(...normalizeStartProcessArgToken(inlineVal));
        continue;
      }
      // Consume one or more PowerShell array/comma-separated tokens belonging to
      // `-ArgumentList` (e.g. `@('--json', 'screenshot')`, `'click','10','20'`, `"click 10"`).
      let q = p + 1;
      let inArray = false;
      while (q < tokens.length) {
        const nextTok = tokens[q];
        const nextVal = nextTok.value;
        const nextLower = nextVal.toLowerCase();
        if (
          q > p + 1
          && !inArray
          && !nextTok.quoted
          && nextVal.startsWith('-')
          && !nextVal.startsWith('--')
        ) {
          break;
        }
        if (nextVal.includes('@(')) {
          inArray = true;
        }
        argTokens.push(...normalizeStartProcessArgToken(nextVal));
        if (inArray && nextVal.includes(')')) {
          inArray = false;
          q += 1;
          break;
        }
        const trailingComma = nextVal.trimEnd().endsWith(',');
        q += 1;
        if (!inArray && !trailingComma && nextLower !== ',') {
          // Check if the following token starts with a comma (PowerShell `a , b`).
          if (q >= tokens.length || !tokens[q].value.trimStart().startsWith(',')) {
            break;
          }
        }
      }
      p = q - 1;
      continue;
    }
    if (!tok.quoted && flagBase.startsWith('-')) {
      if (hasInlineValue || START_PROCESS_VALUELESS_SWITCHES.has(flagBase)) {
        continue;
      }
      // Skip other value-taking Start-Process flags (and value if next token is not a flag).
      if (p + 1 < tokens.length && !tokens[p + 1].value.startsWith('-')) {
        p += 1;
      }
      continue;
    }
    if (!targetFile) {
      targetFile = tok;
    } else {
      argTokens.push(...normalizeStartProcessArgToken(tok.value));
    }
  }

  if (!targetFile) return null;
  if (!isCuseBinaryToken(targetFile.value) && !isTrackedCuseVar(targetFile, cuseVars, true)) {
    return null;
  }
  return extractSubcommandAfterIndex(argTokens, 0);
}

type ScanOptions = Pick<CuseBridgeDeps, 'cwd' | 'allowedRoots'>;
const MAX_SCRIPT = 64 * 1024;

function readScript(file: string, cwd: string, options: ScanOptions): string | null {
  try {
    const candidate = resolve(cwd, file);
    const roots = [
      options.cwd,
      process.env.AGENTEAM_WORKSPACE_DIR,
      process.cwd(),
      tmpdir(),
      process.env.TEMP,
      process.env.TMP,
      ...(options.allowedRoots ?? []),
    ];
    const inside = (path: string, canonical: boolean) =>
      roots.some((root) => {
        if (!root) return false;
        try {
          const rel = relative(canonical ? realpathSync(root) : root, path);
          return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
        } catch {
          return false;
        }
      });
    if (!inside(candidate, false)) return null;
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isFile() || !stat.size || stat.size > MAX_SCRIPT) return null;
    const real = realpathSync(candidate);
    if (!inside(real, true)) return null;
    const fd = openSync(real, 'r');
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return null;
      const buf = Buffer.alloc(stat.size);
      if (readSync(fd, buf) !== stat.size || buf.includes(0)) return null;
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function classifyScript(source: string, args: string[]): Activity | null {
  const code = source.replace(/^\s*(?:#|\/\/).*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  if (!/(?:\bcuse\b|(?:\bscripts[\\/]+|[\\/])cuse\b|\bcuse_client\b|\bmcp__cuse__)/i.test(code))
    return null;
  const actions = (code + ' ' + args.join(' ')).toLowerCase().replaceAll('_', '-');
  const isLegacyBatch = /\bbatch\b/.test(actions);
  const explicit = isLegacyBatch || /--mode["',\s=]+foreground\b|\b(focus|activate|launch|window-prepare|close|minimize|maximize|restore|resize|move)\b/.test(actions);
  const write = actions.match(
    /(?:^|["'\s.(-])(act|click|double-click|right-click|type(?:-text)?|set-value|invoke|select|toggle|expand|collapse|press|key|hotkey|scroll(?!-capture)|drag|move|batch|stroke|focus|activate|launch|window-prepare|close|minimize|maximize|restore|resize)(?=$|["'\s(,)])/,
  );
  if (write || explicit) {
    const op = write?.[1] ?? 'act';
    return {
      foregroundRisk: explicit ? 'explicit_foreground' : 'none', isLegacyBatch,
      priority: Priority.Action,
      subcommand: /^(click|type|key|press|drag|scroll|focus|hotkey|move|double-click|right-click)$/.test(op)
        ? op
        : 'act',
    };
  }
  if (
    !/\b(observe|read-tree|window|list|info|status|doctor|schema|readme)\b/.test(actions) &&
    /["'](?:screenshot|scroll-capture|capture)["']/.test(actions)
  ) {
    return { priority: Priority.Capture, subcommand: 'screenshot' };
  }
  return { priority: Priority.Observation, subcommand: 'observe', foregroundRisk: /\b(observe|read-tree|list|info|status|doctor|schema|readme)\b/.test(actions) ? 'none' : 'unverified_background' };
}

function scriptActivity(words: string[], cwd: string, options: ScanOptions, depth: number): Activity | null {
  const [head, ...args] = words;
  if (!head) return null;
  const ps = isPowerShellBinaryToken(head);
  const py = isPythonBinaryToken(head);
  const js = /(?:^|[\\/])(?:nodejs|node|bun|tsx)(?:\.exe)?$/i.test(head);
  const sh = isPosixShellBinaryToken(head);
  const direct = /\.ps1$/i.test(head);
  if (!ps && !py && !js && !sh && !direct) return null;
  let i = 0;
  while (!direct && args[i]?.startsWith('-')) {
    const flag = args[i++];
    if (ps && /^-(encodedcommand|ec|e)$/i.test(flag)) {
      const encoded = args[i];
      if (!encoded || encoded.length > 87384) return null;
      const buf = Buffer.from(encoded, 'base64');
      if (buf.length > MAX_SCRIPT || depth >= 6) return null;
      return extractSubcommandFromCommand(buf.toString('utf16le'), depth + 1, undefined, cwd, options);
    }
    if ((py && flag === '-c') || (js && ['-e', '--eval'].includes(flag))) {
      return classifyScript(args[i] ?? '', args.slice(i + 1));
    }
    if (js && flag.startsWith('--eval=')) return classifyScript(flag.slice(7), args.slice(i));
    if (ps && /^-file$/i.test(flag)) break;
    if ((ps && isPowerShellCommandFlag(flag)) || (sh && flag.includes('c')) || flag === '-m') return null;
    if (
      ['--input-type', '-r', '--require', '--import', '-executionpolicy'].includes(flag.toLowerCase()) ||
      flag === '-W' ||
      flag === '-X'
    )
      i++;
  }
  const file = direct ? head : args[i++];
  const ext = py ? /\.py$/i : js ? /\.(?:[cm]?js|mts|ts)$/i : sh ? /\.sh$/i : /\.ps1$/i;
  if (!file || !ext.test(file)) return null;
  const source = readScript(file, cwd, options);
  return source ? classifyScript(source, args.slice(i)) : null;
}

function extractSubcommandFromSegment(
  tokens: ShellToken[],
  cuseVars: Set<string>,
  depth: number,
  cwd: string,
  options: ScanOptions,
): Activity | null {
  let idx = 0;
  // Skip leading unquoted env assignments (`FOO=bar`) and command wrappers (`env`, `command`, ...).
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && LEADING_COMMAND_WRAPPERS.has(tok.value.toLowerCase())) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  const head = tokens[idx];

  // Direct `cuse` / `cuse.exe` binary or tracked PowerShell variable (`& $cuse ...` / `& "$cuse" ...`).
  if (isCuseBinaryToken(head.value) || isTrackedCuseVar(head, cuseVars, true)) {
    return extractSubcommandAfterIndex(tokens, idx + 1);
  }

  // `Start-Process cuse.exe -ArgumentList "..."` wrapper.
  if (!head.quoted && isStartProcessCmdlet(head.value)) {
    return extractSubcommandFromStartProcess(tokens, idx + 1, cuseVars);
  }

  // `python ".../cuse_client.py" <subcommand>` wrapper.
  const script = scriptActivity(
    tokens.slice(idx).map((t) => t.value),
    cwd,
    options,
    depth,
  );
  if (script) return script;
  if (isPythonBinaryToken(head.value)) {
    let p = idx + 1;
    while (p < tokens.length && tokens[p].value.startsWith('-')) {
      const flag = tokens[p].value.toLowerCase();
      if (flag === '-c' || flag === '-m') return null;
      p += 1;
    }
    if (p < tokens.length && isCusePythonClientToken(tokens[p].value)) {
      return extractSubcommandAfterIndex(tokens, p + 1);
    }
    return null;
  }

  if (depth < 6) {
    // Nested `powershell -Command "..."` / `pwsh -c "..."` / `-comm "..."`
    // and unquoted multi-token `powershell -Command cuse.exe click 1 2`.
    if (isPowerShellBinaryToken(head.value)) {
      for (let p = idx + 1; p < tokens.length - 1; p += 1) {
        if (!tokens[p].quoted && isPowerShellCommandFlag(tokens[p].value)) {
          const rest = tokens.slice(p + 1);
          if (rest.length === 1 && rest[0].value.trim()) {
            return extractSubcommandFromCommand(rest[0].value, depth + 1, new Set(cuseVars), cwd, options);
          }
          if (rest.length > 1) {
            const direct = extractSubcommandFromSegment(rest, new Set(cuseVars), depth + 1, cwd, options);
            if (direct) return direct;
            const joined = rest.map((t) => (/\s/.test(t.value) ? `"${t.value}"` : t.value)).join(' ');
            return extractSubcommandFromCommand(joined, depth + 1, new Set(cuseVars), cwd, options);
          }
          return null;
        }
      }
    }

    // Nested `cmd /c ...` / `cmd.exe /c "..."`.
    if (isCmdBinaryToken(head.value)) {
      for (let p = idx + 1; p < tokens.length - 1; p += 1) {
        const flag = tokens[p].value.toLowerCase();
        if (!tokens[p].quoted && (flag === '/c' || flag === '/k')) {
          const rest = tokens.slice(p + 1);
          if (rest.length === 1 && rest[0].value.trim()) {
            return extractSubcommandFromCommand(rest[0].value, depth + 1, new Set(cuseVars), cwd, options);
          }
          if (rest.length > 0) {
            return extractSubcommandFromSegment(rest, new Set(cuseVars), depth + 1, cwd, options);
          }
          return null;
        }
      }
    }

    // Nested `bash -c "..."` / `sh -c "..."` / `bash -lc "..."`.
    if (isPosixShellBinaryToken(head.value)) {
      for (let p = idx + 1; p < tokens.length - 1; p += 1) {
        const flag = tokens[p].value;
        if (!tokens[p].quoted && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag)) {
          const nested = tokens[p + 1].value;
          if (nested.trim()) {
            return extractSubcommandFromCommand(nested, depth + 1, new Set(cuseVars), cwd, options);
          }
          return null;
        }
      }
    }
  }

  return null;
}

function mergeActivity(best: Activity | null, next: Activity | null): Activity | null {
  if (!next) return best;
  if (!best) return next;
  const risks = [best.foregroundRisk, next.foregroundRisk];
  return {
    ...(next.priority > best.priority ? next : best),
    foregroundRisk: risks.includes('explicit_foreground') ? 'explicit_foreground'
      : risks.includes('unverified_background') ? 'unverified_background' : 'none',
    isLegacyBatch: !!(best.isLegacyBatch || next.isLegacyBatch),
  };
}

function extractSubcommandFromCommand(
  command: string,
  depth: number,
  inheritedCuseVars?: Set<string>,
  cwd = process.cwd(),
  options: ScanOptions = {},
): Activity | null {
  const segments = splitShellCommandSegments(command);
  const cuseVars = inheritedCuseVars ? new Set(inheritedCuseVars) : new Set<string>();
  const heredocs = command.matchAll(
    /(?:^|[;&|\n])\s*(?:python3?|py|node|bash|sh|zsh)\s+(?:-\s+)?<<\s*['"]?(\w+)['"]?\s*\r?\n([\s\S]*?)\r?\n\1\b/g,
  );
  let best: Activity | null = null;
  for (const match of heredocs) best = mergeActivity(best, classifyScript(match[2], []));
  for (const segment of segments) {
    if (/^(cd|set-location)$/i.test(segment[0]?.value) && segment[1]) cwd = resolve(cwd, segment[1].value);
    recordPowerShellCuseVarAssignment(segment, cuseVars);
    if (segment[1]?.value === '=' && PS_VAR_NAME_RE.test(segment[0].value)) continue;
    const subcommand = extractSubcommandFromSegment(segment, cuseVars, depth, cwd, options);
    best = mergeActivity(best, subcommand);
  }
  return best;
}

/**
 * Detect whether a tool call invokes the bundled `cuse` binary (or `mcp__cuse__*`).
 * Extracts ONLY the normalized subcommand name (never arguments/text/titles).
 */
export function detectCuseInvocation(
  toolName: string,
  toolInput: unknown,
  options: ScanOptions = {},
): DetectedCuseInvocation | null {
  const lowerTool = toolName.trim().toLowerCase();
  if (lowerTool.startsWith('mcp__cuse__') || lowerTool.startsWith('mcp__computer-use__')) {
    const sub = lowerTool.split('__').pop();
    if (sub === 'bind' || sub === 'discover') {
      return toInvocation(structuredDiscovery(sub, toolInput));
    }
    if (sub === 'window' || sub === 'session') {
      const obj = (toolInput ?? {}) as Record<string, unknown>;
      const verbs = [obj.verb, obj.action, obj.command, obj.subcommand, obj.operation].filter(v => v !== undefined);
      const verb = verbs.find(v => WINDOW_CONTROL.has(String(v).toLowerCase())) ?? verbs[0];
      const values = [typeof verb === 'string' ? verb : '', ...(obj.mode === undefined ? [] : ['--mode', String(obj.mode)])];
      const activity = classifyCuseSubcommand(sub, values.map(value => ({ value, quoted: false, quoteChar: null })), 0);
      const malformed = verbs.length !== 1 || (obj.mode !== undefined && typeof obj.mode !== 'string')
        || (obj.allow_restore !== undefined && obj.allow_restore !== false);
      if (malformed && activity.foregroundRisk === 'none') activity.foregroundRisk = 'unverified_background';
      return toInvocation(activity);
    }
    return toInvocation(classifyCuseSubcommand(sub ?? 'unknown', [], 0));
  }

  if (!SHELL_TOOL_NAMES.has(lowerTool)) {
    return null;
  }

  const command = extractCommandText(toolInput);
  if (!command) return null;

  const input = toolInput as Record<string, unknown> | null;
  const dir = [input?.cwd, input?.workingDirectory, input?.workdir].find(
    (v): v is string => typeof v === 'string',
  );
  // The sidecar runs beside its bundled script, outside the session workspace.
  // A tool-provided workdir changes resolution only, never the trusted roots.
  const workspace =
    options.cwd ??
    process.env.AGENTEAM_WORKSPACE_DIR ??
    (getCurrentProductSessionContext().workspacePath || process.cwd());
  const cwd = resolve(workspace, dir ?? '');
  const activity = extractSubcommandFromCommand(command, 0, undefined, cwd, { ...options, cwd: workspace });
  if (!activity) return null;
  return toInvocation(activity);
}

function toInvocation(activity: Activity): DetectedCuseInvocation {
  const { subcommand, priority } = activity;
  const foregroundRisk = activity.foregroundRisk ?? 'none';
  const isCapture = priority === Priority.Capture;
  const observing = priority === Priority.SessionRead || priority === Priority.Observation ||
      (subcommand === 'bind' && priority === Priority.BackgroundOpen);
  return {
    subcommand,
    foregroundRisk,
    requiresExplicitForegroundConfirm: foregroundRisk !== 'none',
    isLegacyBatch: !!activity.isLegacyBatch,
    isCapture,
    prePhase: isCapture ? 'capture_start' : observing ? 'observing' : 'acting',
  };
}

let lastKnownEmergencyStopped = false;

/** Reset cached emergency-stop latch (for unit test isolation only). */
export function resetCuseBridgeEmergencyStopCacheForTests(): void {
  lastKnownEmergencyStopped = false;
}

type HostActivityPostResult =
  | { kind: 'headless' }
  | { kind: 'unreachable' }
  | { kind: 'reply'; generation: number; allowed: boolean; emergencyStopped: boolean };

export async function readCuseGeneration(deps?: CuseBridgeDeps): Promise<number | null> {
  const reply = await requestDesktopControl(null, deps);
  return reply.kind === 'reply' && !reply.emergencyStopped ? reply.generation : null;
}

async function requestDesktopControl(
  payload: null | {
    leaseId?: string;
    leaseAction?: string;
    phase: CuseCompanionPhase;
    toolName: string;
    subcommand: string;
  },
  deps?: CuseBridgeDeps,
): Promise<HostActivityPostResult> {
  const port = deps?.managementPort ?? process.env.AGENTEAM_MANAGEMENT_PORT;
  if (!port) return { kind: 'headless' };

  const fetchImpl = deps?.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { kind: 'unreachable' };

  const controller = new AbortController();
  const timeoutMs = deps?.timeoutMs ?? 2500;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/desktop-control/${payload ? 'activity' : 'status'}`, {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(deps?.headers ?? managementRequestHeaders()),
        'Content-Type': 'application/json',
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(
        `[cuse-companion-bridge] activity report rejected: phase=${payload?.phase} status=${res.status}`,
      );
      return { kind: 'unreachable' };
    }
    const data = await res.json();
    if (!data || typeof data.generation !== 'number' || typeof data.emergencyStopped !== 'boolean'
      || (payload ? data.ok === false || typeof data.allowed !== 'boolean' : data.ok !== true)) {
      return { kind: 'unreachable' };
    }
    const allowed = payload ? data.allowed : true;
    const emergencyStopped = data.emergencyStopped;
    lastKnownEmergencyStopped = emergencyStopped || !allowed;
    return {
      kind: 'reply',
      generation: data.generation,
      allowed,
      emergencyStopped,
    };
  } catch (err) {
    // Zero-PII diagnostic warning (never logs raw command text, window titles, or secrets).
    const errName = err instanceof Error ? err.name : 'unknown';
    console.warn(`[cuse-companion-bridge] activity report failed: phase=${payload?.phase} err=${errName}`);
    return { kind: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Called before executing a tool. If it is a `cuse` invocation, reports
 * `observing` / `acting` / `capture_start` to the Rust host so the V1 companion
 * overlay activates (or hides for screenshot). Returns `blocked: true` when the
 * user has triggered Emergency Stop (fail-closed, including sticky fail-closed
 * across transient host timeouts/5xx while emergency-stopped).
 */
export async function reportCusePreToolUse(
  toolName: string,
  toolInput: unknown,
  deps?: CuseBridgeDeps,
  lease?: ToolLease,
): Promise<CusePreToolDecision> {
  const detected = lease?.detected ?? detectCuseInvocation(toolName, toolInput, deps);
  if (!detected) {
    return { detected: false, blocked: false };
  }

  // For screenshot/capture commands, first ensure companion is active/observing
  // or immediately hide for capture avoidance.
  const hostResult = await requestDesktopControl(
    {
      ...(lease && (!detected.isCapture || detected.requiresExplicitForegroundConfirm) ? { leaseId: lease.id, leaseAction: 'acquire' } : {}),
      phase: detected.prePhase,
      toolName,
      subcommand: detected.subcommand,
    },
    deps,
  );

  if (
    (hostResult.kind === 'reply' && (hostResult.emergencyStopped || !hostResult.allowed)) ||
    hostResult.kind === 'unreachable' ||
    (deps?.preApprovalGeneration !== undefined &&
      (hostResult.kind !== 'reply' || hostResult.generation !== deps.preApprovalGeneration))
  ) {
    // A successful acquire can still be stale after an emergency stop/resume.
    if (lease && hostResult.kind === 'reply' && hostResult.allowed && !hostResult.emergencyStopped) {
      await reportCusePostToolUse(toolName, undefined, deps, lease);
    }
    return {
      detected: true,
      blocked: true,
      subcommand: detected.subcommand,
      reason: !lastKnownEmergencyStopped ? '桌面控制连接不可用或授权已失效，请重新确认。' :
        '桌面控制已由用户触发急停（EmergencyStopped），已立即中止后续桌面操作。请等待用户确认恢复后再继续。',
    };
  }

  if (lease && !lease.closed && (!detected.isCapture || detected.requiresExplicitForegroundConfirm) && hostResult.kind !== 'headless') {
    clearInterval(lease.timer);
    lease.timer = setInterval(async () => {
      const reply = await requestDesktopControl(
        {
          phase: detected.prePhase,
          toolName,
          subcommand: detected.subcommand,
          leaseId: lease.id,
          leaseAction: 'heartbeat',
        },
        deps,
      );
      if (!lease.closed && (reply.kind !== 'reply' || !reply.allowed || reply.emergencyStopped ||
          reply.generation !== hostResult.generation)) {
        stopHeartbeat(lease);
        deps?.onHeartbeatBlocked?.('桌面控制心跳被拒绝或连接失效，已中止。');
      }
    }, deps?.heartbeatIntervalMs ?? CUSE_INFLIGHT_HEARTBEAT_MS);
    lease.timer.unref?.();
  }
  return {
    detected: true,
    blocked: false,
    subcommand: detected.subcommand,
  };
}

/**
 * Called after a `cuse` tool finishes. Restores companion after capture avoidance
 * and reports `idle` (host applies a 3s wind-down delay so consecutive steps stay
 * visible without flickering).
 */
export async function reportCusePostToolUse(
  toolName: string,
  toolInput: unknown,
  deps?: CuseBridgeDeps,
  lease?: ToolLease,
): Promise<void> {
  if (lease) stopHeartbeat(lease);
  const detected = lease?.detected ?? detectCuseInvocation(toolName, toolInput, deps);
  if (!detected) return;

  if (detected.isCapture) {
    await requestDesktopControl(
      {
        phase: 'capture_end',
        toolName,
        subcommand: detected.subcommand,
      },
      deps,
    );
  }

  await requestDesktopControl(
    {
      ...(lease && (!detected.isCapture || detected.requiresExplicitForegroundConfirm) ? { leaseId: lease.id, leaseAction: 'release' } : {}),
      phase: 'idle',
      toolName,
      subcommand: detected.subcommand,
    },
    deps,
  );
}

const MAX_PENDING_TOOL_INPUT_CHARS = 32 * 1024;

export const CUSE_INFLIGHT_HEARTBEAT_MS = 4000;

interface ToolLease {
  id: string;
  detected: DetectedCuseInvocation;
  deps?: CuseBridgeDeps;
  timer?: ReturnType<typeof setInterval>;
  closed?: boolean;
}

function stopHeartbeat(lease: ToolLease) {
  clearInterval(lease.timer);
  lease.closed = true;
}

interface ActiveExternalCuseEntry {
  toolName: string;
  lease: ToolLease;
  prePromise: Promise<CusePreToolDecision>;
}

interface PendingExternalToolInput {
  toolName: string;
  inputJson: string;
}

const DEFAULT_EMERGENCY_STOP_REASON =
  '桌面控制已由用户触发急停（EmergencyStopped），已立即中止后续桌面操作。请等待用户确认恢复后再继续。';

/**
 * Per-session coordinator for External Runtime `cuse` calls:
 * 1. Fail-closed permission gating (`gatePermissionRequest`): denies before UI/auto-allow
 *    when the Rust host is emergency-stopped.
 * 2. Fail-closed auto-approved tool start / streaming stop (`handleToolUseStart`,
 *    `recordToolInputDelta`, `handleToolUseStop`): handles both immediate-input runtimes
 *    and Claude Code streaming inputs (`tool_use_start` empty -> `tool_input_delta` ->
 *    `tool_use_stop` assembled), and re-verifies emergency stop instead of reusing a
 *    potentially stale `allowed` decision from an earlier `permission_request`.
 * 3. Strict `pre -> post` serialization per `toolUseId` (`handleToolResult`): ensures
 *    `capture_end` / `idle` never overtakes an in-flight `pre` report.
 * 4. Explicit cleanup (`discardToolUse`, `clear`): zero memory leak on deny/abort/reset.
 */
export class ExternalCuseBridgeTracker {
  private readonly activeTools = new Map<string, ActiveExternalCuseEntry>();
  private readonly pendingToolInputs = new Map<string, PendingExternalToolInput>();

  get activeToolCount(): number {
    return this.activeTools.size;
  }

  get pendingInputCount(): number {
    return this.pendingToolInputs.size;
  }

  async gatePermissionRequest(params: {
    toolUseId?: string;
    toolName: string;
    toolInput: unknown;
    onDeny: (reason: string) => Promise<void> | void;
    onAllow: () => void;
    deps?: CuseBridgeDeps;
  }): Promise<boolean> {
    const detected = detectCuseInvocation(params.toolName, params.toolInput, params.deps);
    if (!detected) return false;

    if (detected.requiresExplicitForegroundConfirm && params.deps?.preApprovalGeneration === undefined) {
      await params.onDeny('该操作需要本次人工确认。');
      return true;
    }
    if (params.toolUseId && params.deps?.preApprovalGeneration !== undefined) {
      await this.handleToolResult(params.toolUseId);
    }
    const existing = params.toolUseId ? this.activeTools.get(params.toolUseId) : undefined;
    const lease: ToolLease = existing?.lease ?? { id: randomUUID(), detected, deps: params.deps };
    const prePromise = existing
      ? existing.prePromise
          .catch(() => null)
          .then(() =>
            reportCusePreToolUse(
              params.toolName,
              params.toolInput,
              params.deps,
              params.toolUseId ? lease : undefined,
            ),
          )
      : reportCusePreToolUse(
          params.toolName,
          params.toolInput,
          params.deps,
          params.toolUseId ? lease : undefined,
        );

    if (params.toolUseId) {
      this.activeTools.set(params.toolUseId, {
        toolName: params.toolName,
        lease,
        prePromise,
      });
    }

    const decision = await prePromise;
    if (lease.closed && !decision.blocked) {
      await params.onDeny('桌面控制请求已结束。');
      return true;
    }
    if (decision.blocked) {
      stopHeartbeat(lease);
      if (params.toolUseId) {
        this.activeTools.delete(params.toolUseId);
        this.pendingToolInputs.delete(params.toolUseId);
      }
      await params.onDeny(decision.reason ?? DEFAULT_EMERGENCY_STOP_REASON);
      return true;
    }

    params.onAllow();
    return true;
  }

  recordToolInputDelta(toolUseId: string, delta: string): void {
    if (!delta) return;
    const pending = this.pendingToolInputs.get(toolUseId);
    if (!pending) return;
    if (pending.inputJson.length < MAX_PENDING_TOOL_INPUT_CHARS) {
      pending.inputJson += delta.slice(0, MAX_PENDING_TOOL_INPUT_CHARS - pending.inputJson.length);
    }
  }

  handleToolUseStart(params: {
    toolUseId: string;
    toolName: string;
    toolInput: unknown;
    onBlocked: (reason: string) => Promise<void> | void;
    deps?: CuseBridgeDeps;
  }): Promise<CusePreToolDecision | null> {
    const detected = detectCuseInvocation(params.toolName, params.toolInput, params.deps);
    if (!detected) {
      // Claude Code external runtimes emit `tool_use_start` with empty input and
      // stream the command via `tool_input_delta` until `tool_use_stop`. Buffer
      // shell tool inputs so `handleToolUseStop` can detect & enforce emergency stop.
      if (SHELL_TOOL_NAMES.has(params.toolName.trim().toLowerCase())) {
        this.pendingToolInputs.set(params.toolUseId, {
          toolName: params.toolName,
          inputJson: '',
        });
      }
      return Promise.resolve(null);
    }

    this.pendingToolInputs.delete(params.toolUseId);
    // External bypass mode only supplies asynchronous events. No pre-execution guarantee.
    if (detected.requiresExplicitForegroundConfirm) {
      return readCuseGeneration(params.deps).then(async generation => {
        if (generation === null) await params.onBlocked(DEFAULT_EMERGENCY_STOP_REASON);
        return { detected: true, blocked: generation === null, subcommand: detected.subcommand };
      });
    }
    params.deps = { ...params.deps, onHeartbeatBlocked: params.deps?.onHeartbeatBlocked ?? params.onBlocked };
    const existing = this.activeTools.get(params.toolUseId);
    // Never reuse a potentially stale `allowed` decision from an earlier
    // `permission_request`: chain a fresh host check after the prior promise so
    // an emergency stop triggered in between still blocks execution and ordering
    // stays serialized.
    const lease: ToolLease = existing?.lease ?? { id: randomUUID(), detected, deps: params.deps };
    const prePromise = existing
      ? existing.prePromise
          .catch(() => null)
          .then(() =>
            reportCusePreToolUse(
              params.toolName,
              params.toolInput,
              params.deps,
              params.toolUseId ? lease : undefined,
            ),
          )
      : reportCusePreToolUse(
          params.toolName,
          params.toolInput,
          params.deps,
          params.toolUseId ? lease : undefined,
        );

    this.activeTools.set(params.toolUseId, {
      toolName: params.toolName,
      lease,
      prePromise,
    });

    return prePromise.then(async (decision) => {
      if (decision.blocked) {
        stopHeartbeat(lease);
        this.activeTools.delete(params.toolUseId);
        await params.onBlocked(decision.reason ?? DEFAULT_EMERGENCY_STOP_REASON);
      }
      return decision;
    });
  }

  handleToolUseStop(params: {
    toolUseId: string;
    toolName?: string | null;
    toolInput?: unknown;
    onBlocked: (reason: string) => Promise<void> | void;
    deps?: CuseBridgeDeps;
  }): Promise<CusePreToolDecision | null> {
    const pending = this.pendingToolInputs.get(params.toolUseId);
    this.pendingToolInputs.delete(params.toolUseId);

    // Already detected & reported at `tool_use_start` (or `permission_request`).
    if (this.activeTools.has(params.toolUseId)) {
      return Promise.resolve(null);
    }

    const effectiveToolName = (params.toolName ?? pending?.toolName ?? '').trim();
    if (!effectiveToolName) {
      return Promise.resolve(null);
    }

    let effectiveInput = params.toolInput;
    if (!detectCuseInvocation(effectiveToolName, effectiveInput, params.deps) && pending?.inputJson) {
      try {
        effectiveInput = JSON.parse(pending.inputJson) as unknown;
      } catch {
        effectiveInput = pending.inputJson;
      }
    }

    if (!detectCuseInvocation(effectiveToolName, effectiveInput, params.deps)) {
      return Promise.resolve(null);
    }

    return this.handleToolUseStart({
      toolUseId: params.toolUseId,
      toolName: effectiveToolName,
      toolInput: effectiveInput,
      onBlocked: params.onBlocked,
      deps: params.deps,
    });
  }

  async handleToolResult(toolUseId: string, deps?: CuseBridgeDeps): Promise<void> {
    this.pendingToolInputs.delete(toolUseId);
    const active = this.activeTools.get(toolUseId);
    if (!active) return;
    this.activeTools.delete(toolUseId);

    // Strictly await the pre-tool report before emitting `capture_end` / `idle`
    // so ultra-short `cuse` commands can never invert phase ordering.
    stopHeartbeat(active.lease);
    const preDecision = await active.prePromise.catch(() => null);
    if (preDecision?.blocked) {
      return;
    }

    await reportCusePostToolUse(active.toolName, undefined, deps ?? active.lease.deps, active.lease);
  }

  async windDownAndClear(deps?: CuseBridgeDeps): Promise<void> {
    const entries = [...this.activeTools.values()];
    for (const entry of this.activeTools.values()) stopHeartbeat(entry.lease);
    this.activeTools.clear();
    this.pendingToolInputs.clear();
    for (const active of entries) {
      const preDecision = await active.prePromise.catch(() => null);
      if (preDecision?.blocked) continue;
      await reportCusePostToolUse(active.toolName, undefined, deps ?? active.lease.deps, active.lease);
    }
  }

  async releaseApprovalLease(toolUseId: string, owner: CuseBridgeDeps): Promise<void> {
    // A later turn may already have reused the runtime's tool ID.
    if (this.activeTools.get(toolUseId)?.lease.deps === owner) await this.handleToolResult(toolUseId);
  }

  discardToolUse(toolUseId: string | undefined): void {
    if (!toolUseId) return;
    void this.handleToolResult(toolUseId);
  }
  clear(): void {
    void this.windDownAndClear();
  }
}

const MAX_SETTLED_BUILTIN_IDS = 128;

/**
 * Per-session coordinator for Builtin Claude Agent SDK `cuse` hooks
 * (`PreToolUse` / `PostToolUse` / `PostToolUseFailure` / turn interrupt).
 *
 * Guarantees:
 * - Failed `cuse` commands (`PostToolUseFailure`) reliably emit `capture_end` + `idle`.
 * - Emergency-stopped `PreToolUse` denials never emit a spurious `idle` if a failure
 *   callback arrives for the same `toolUseId`.
 * - Turn interruption (`windDownActiveTools`) drains in-flight `cuse` calls and
 *   deduplicates any late `PostToolUse` / `PostToolUseFailure` for the same `toolUseId`.
 */
export class BuiltinCuseHookCoordinator {
  private readonly activeTools = new Map<string, ActiveExternalCuseEntry>();
  private readonly settledOrBlockedIds = new Set<string>();

  private rememberSettledId(toolUseId: string): void {
    if (this.settledOrBlockedIds.size >= MAX_SETTLED_BUILTIN_IDS) {
      const oldest = this.settledOrBlockedIds.values().next().value;
      if (oldest !== undefined) {
        this.settledOrBlockedIds.delete(oldest);
      }
    }
    this.settledOrBlockedIds.add(toolUseId);
  }

  async handlePreToolUse(
    toolUseId: string | undefined,
    toolName: string,
    toolInput: unknown,
    deps?: CuseBridgeDeps,
  ): Promise<CusePreToolDecision> {
    const detected = detectCuseInvocation(toolName, toolInput, deps);
    if (!detected) {
      return { detected: false, blocked: false };
    }

    const lease: ToolLease = (toolUseId && this.activeTools.get(toolUseId)?.lease) || {
      id: randomUUID(),
      detected,
      deps,
    };
    const prePromise = reportCusePreToolUse(toolName, toolInput, deps, toolUseId ? lease : undefined);
    if (toolUseId) {
      this.settledOrBlockedIds.delete(toolUseId);
      this.activeTools.set(toolUseId, { toolName, lease, prePromise });
    }

    const decision = await prePromise;
    if (decision.blocked && toolUseId) {
      stopHeartbeat(lease);
      this.activeTools.delete(toolUseId);
      this.rememberSettledId(toolUseId);
    }
    return decision;
  }

  private async finishToolUse(
    toolUseId: string | undefined,
    toolName: string,
    toolInput: unknown,
    deps?: CuseBridgeDeps,
  ): Promise<void> {
    if (toolUseId && this.settledOrBlockedIds.delete(toolUseId)) {
      return;
    }

    const active = toolUseId ? this.activeTools.get(toolUseId) : undefined;
    if (active && toolUseId) {
      this.activeTools.delete(toolUseId);
      stopHeartbeat(active.lease);
      const preDecision = await active.prePromise.catch(() => null);
      if (preDecision?.blocked) {
        return;
      }
      await reportCusePostToolUse(active.toolName, undefined, deps ?? active.lease.deps, active.lease);
      return;
    }

    if (lastKnownEmergencyStopped || detectCuseInvocation(toolName, toolInput, deps)?.requiresExplicitForegroundConfirm) {
      return;
    }

    await reportCusePostToolUse(toolName, toolInput, deps);
  }

  handlePostToolUse(
    toolUseId: string | undefined,
    toolName: string,
    toolInput: unknown,
    deps?: CuseBridgeDeps,
  ): Promise<void> {
    return this.finishToolUse(toolUseId, toolName, toolInput, deps);
  }

  handlePostToolUseFailure(
    toolUseId: string | undefined,
    toolName: string,
    toolInput: unknown,
    deps?: CuseBridgeDeps,
  ): Promise<void> {
    return this.finishToolUse(toolUseId, toolName, toolInput, deps);
  }

  async windDownActiveTools(deps?: CuseBridgeDeps): Promise<void> {
    const entries = [...this.activeTools.entries()];
    for (const entry of this.activeTools.values()) stopHeartbeat(entry.lease);
    this.activeTools.clear();
    for (const [toolUseId, active] of entries) {
      this.rememberSettledId(toolUseId);
      const preDecision = await active.prePromise.catch(() => null);
      if (preDecision?.blocked) continue;
      await reportCusePostToolUse(active.toolName, undefined, deps ?? active.lease.deps, active.lease);
    }
  }
}
