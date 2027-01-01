import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuiltinCuseHookCoordinator,
  detectCuseInvocation,
  ExternalCuseBridgeTracker,
  readCuseGeneration,
  reportCusePostToolUse,
  reportCusePreToolUse,
  resetCuseBridgeEmergencyStopCacheForTests,
} from '../tools/cuse-companion-bridge';

afterEach(() => {
  resetCuseBridgeEmergencyStopCacheForTests();
});

describe('cuse-companion-bridge (ISS-038 Wave 1B-2)', () => {
  it.each([
    ['discover', 'discover', 'observing'],
    ['bind hwnd:123', 'bind', 'observing'],
    ['bind hwnd:123 --mode background', 'bind', 'observing'],
    ['bind --mode=background hwnd:123', 'bind', 'observing'],
    ['discover --unexpected', 'discover', 'acting'],
    ['bind', 'bind', 'acting'],
    ['bind hwnd:123 --mode foreground', 'bind', 'acting'],
    ['bind hwnd:123 --mode=foreground', 'bind', 'acting'],
    ['bind hwnd:123 --foreground', 'bind', 'acting'],
    ['bind hwnd:123 --mode', 'bind', 'acting'],
    ['bind hwnd:123 --mode surprise', 'bind', 'acting'],
    ['bind hwnd:123 --mode background --mode foreground', 'bind', 'acting'],
    ['bind hwnd:123 --unknown', 'bind', 'acting'],
    ['bind hwnd:123 extra', 'bind', 'acting'],
    ['bind --mode background', 'bind', 'acting'],
    ['bind hwnd:123 --mode=$mode', 'bind', 'acting'],
    ['discover --source windows --query Editor --titles --offset 0 --limit 25', 'discover', 'observing'],
    ['bind --app Editor --lease-secs 100 --control Title --label test', 'bind', 'observing'],
    ['bind hwnd:123 --image', 'bind', 'capture_start'],
    ['bind --app Editor hwnd:123', 'bind', 'acting'],
    ['discover --limit 101', 'discover', 'acting'],
    ['discover --source bad', 'discover', 'acting'],
    ['--mode foreground bind hwnd:123', 'bind', 'acting'],
    ['bind hwnd:123 --mode=background --mode=background', 'bind', 'acting'],
    ['bind hwnd:123 --full --control name', 'bind', 'acting'],
    ['bind hwnd:123; cuse discover', 'discover', 'observing'],
    ['discover; cuse bind hwnd:123 --mode foreground', 'bind', 'acting'],
  ])('classifies %s by effect', (command, subcommand, prePhase) => {
    expect(detectCuseInvocation('Shell', { command: 'cuse.exe ' + command })).toMatchObject({
      subcommand, prePhase, isCapture: prePhase === 'capture_start',
    });
  });

  it.each([
    ['discover', { source: 'windows' }, 'observing'],
    ['discover', { mode: 'foreground' }, 'acting'],
    ['bind', { window: 'hwnd:123', mode: 'background' }, 'observing'],
    ['bind', { app: 'Editor', image: true }, 'capture_start'],
    ['bind', { window: 'hwnd:123', mode: 'foreground' }, 'acting'],
    ['bind', { app: 'Editor', unknown: false }, 'acting'],
  ] as const)('checks structured %s arguments', (sub, input, phase) => {
    expect(detectCuseInvocation('mcp__cuse__' + sub, input)?.prePhase).toBe(phase);
  });

  it('detects bundled cuse.exe observe, act, and screenshot commands without leaking arguments', () => {
    expect(
      detectCuseInvocation('Bash', {
        command: '"C:\\Users\\alice\\.agenteam\\skills\\cuse\\bin\\cuse.exe" windows --json',
      }),
    ).toMatchObject({ subcommand: 'windows', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cuse.exe click --x 320 --y 480',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cuse.exe screenshot --out C:\\temp\\screen.png',
      }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(detectCuseInvocation('mcp__cuse__type', { text: 'secret-password' })).toMatchObject({
      subcommand: 'type',
      isCapture: false,
      prePhase: 'acting',
    });

    expect(detectCuseInvocation('Bash', { command: 'git status --short' })).toBeNull();
    expect(detectCuseInvocation('Read', { file_path: 'cuse.exe' })).toBeNull();
  });

  it('rejects non-command mentions (excuse / grep / echo / git commit) and handles global flags + PowerShell call operator', () => {
    // False-positive guard (P1-3)
    expect(detectCuseInvocation('Bash', { command: 'echo "excuse status"' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'git commit -m "excuse reasons"' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'grep cuse notes' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'cat cuse.md' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'echo "cuse screenshot" && git status' })).toBeNull();

    // Global flags before subcommand + PowerShell `&` call operator (P1-3)
    expect(
      detectCuseInvocation('Bash', { command: 'cuse.exe --json screenshot' }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cuse --format json --timeout 5000 screenshot --out C:\\temp\\a.png',
      }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(
      detectCuseInvocation('Bash', {
        command: '& "C:\\Users\\alice\\.agenteam\\skills\\cuse\\bin\\cuse.exe" click 10 20',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cd /tmp && cuse.exe --json windows',
      }),
    ).toMatchObject({ subcommand: 'windows', isCapture: false, prePhase: 'observing' });
  });

  it('detects Windows PowerShell / pwsh tools, variable calls, cuse_client.py, nested powershell -Command, and v2 subcommands (P0-3)', () => {
    // 1. PowerShell / pwsh tool names
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '"C:\\Users\\alice\\.agenteam\\skills\\cuse\\scripts\\cuse.exe" observe --session s.json',
      }),
    ).toMatchObject({ subcommand: 'observe', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('pwsh', {
        command: 'cuse.exe act --session s.json --file plan.json',
      }),
    ).toMatchObject({ subcommand: 'act', isCapture: false, prePhase: 'acting' });

    // 2. PowerShell variable assignment followed by `& $var <subcommand>`
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine:
          '$cuse = "C:\\Users\\alice\\.agenteam\\skills\\cuse\\scripts\\cuse.exe"; & $cuse read-tree --session s.json',
      }),
    ).toMatchObject({ subcommand: 'read-tree', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: "$exe = 'cuse.exe'; & $exe session open hwnd:123 --mode foreground",
      }),
    ).toMatchObject({ subcommand: 'session', isCapture: false, prePhase: 'acting' });

    // 3. Python cuse_client.py wrapper
    expect(
      detectCuseInvocation('PowerShell', {
        command: 'python "C:\\Users\\alice\\tools\\cuse_client.py" observe --window hwnd:1',
      }),
    ).toMatchObject({ subcommand: 'observe', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'python3 ./cuse_client.py act --plan plan.json',
      }),
    ).toMatchObject({ subcommand: 'act', isCapture: false, prePhase: 'acting' });

    // 4. Nested powershell -Command / -c invocation
    expect(
      detectCuseInvocation('Bash', {
        command: 'powershell -NoProfile -Command "& \'C:\\tools\\cuse.exe\' action-status --id 1"',
      }),
    ).toMatchObject({ subcommand: 'action-status', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('PowerShell', {
        command: 'pwsh -c "cuse.exe capture-status --id 2"',
      }),
    ).toMatchObject({ subcommand: 'capture-status', isCapture: false, prePhase: 'observing' });

    // 5. Additional observe subcommands (doctor, schema, readme)
    for (const sub of ['observe', 'read-tree', 'action-status', 'capture-status', 'doctor', 'schema', 'readme']) {
      expect(
        detectCuseInvocation('PowerShell', { command: `cuse.exe ${sub}` }),
      ).toMatchObject({ subcommand: sub, isCapture: false, prePhase: 'observing' });
    }

    // 6. Zero false positives on non-cuse variables or string literals
    expect(
      detectCuseInvocation('PowerShell', { command: '$x = "excuse.exe"; & $x status' }),
    ).toBeNull();
    expect(
      detectCuseInvocation('PowerShell', { command: '$cuse = "cuse.exe"; echo "$cuse observe"' }),
    ).toBeNull();
    expect(
      detectCuseInvocation('PowerShell', { command: 'git commit -m "cuse_client.py observe"' }),
    ).toBeNull();
    expect(
      detectCuseInvocation('PowerShell', { command: 'powershell -Command "echo \'cuse.exe click\'"' }),
    ).toBeNull();
  });

  it('logs zero-PII warning on non-200 or fetch error instead of swallowing silently (P0-3)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fetch500 = vi.fn(async () => new Response('err', { status: 503 }));
      await reportCusePreToolUse(
        'PowerShell',
        { command: 'cuse.exe type "top-secret-password"' },
        { managementPort: '43123', fetchFn: fetch500 as unknown as typeof fetch, headers: {} },
      );
      expect(warnSpy).toHaveBeenCalled();
      const firstLog = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(firstLog).toContain('503');
      expect(firstLog).not.toContain('top-secret-password');

      warnSpy.mockClear();
      const fetchErr = vi.fn(async () => {
        throw new Error('AbortError: timed out');
      });
      await reportCusePreToolUse(
        'PowerShell',
        { command: 'cuse.exe click --title "PrivateWindow"' },
        { managementPort: '43123', fetchFn: fetchErr as unknown as typeof fetch, headers: {} },
      );
      expect(warnSpy).toHaveBeenCalled();
      const errLog = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(errLog).not.toContain('PrivateWindow');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reports activity with zero plaintext and fails closed when host is emergency-stopped', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchOk = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });

    const okRes = await reportCusePreToolUse(
      'Bash',
      { command: 'cuse.exe type "super-secret-value"' },
      { managementPort: '43123', fetchFn: fetchOk as unknown as typeof fetch, headers: {} },
    );
    expect(okRes).toEqual({ detected: true, blocked: false, subcommand: 'type' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:43123/api/desktop-control/activity');
    expect(calls[0].body).toEqual({ phase: 'acting', toolName: 'Bash', subcommand: 'type' });
    expect(JSON.stringify(calls[0].body)).not.toContain('super-secret-value');

    // Host reports emergencyStopped -> MUST fail closed (`blocked: true`).
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const blockedRes = await reportCusePreToolUse(
      'Bash',
      { command: 'cuse.exe click --x 10 --y 20' },
      { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
    );
    expect(blockedRes.detected).toBe(true);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.reason).toContain('急停');
  });

  it.each([
    [
      '$cuse="C:\\tools\\cuse.exe"; & $cuse window focus 60010a0; & $cuse session open 60010a0 --mode foreground; & $cuse observe --session s.json; & $cuse act --session s.json --file plan.json; & $cuse session stop --session s.json',
      'act',
      'acting',
    ],
    [
      'cuse.exe observe --session s.json && cuse.exe act --session s.json --file plan.json',
      'act',
      'acting',
    ],
    ['cuse.exe window list --json', 'window list', 'observing'],
    ['cuse.exe window focus 60010a0', 'window focus', 'acting'],
    ['cuse.exe window minimize 60010a0', 'window minimize', 'acting'],
    ['cuse window --json --format json activate hwnd:123', 'window activate', 'acting'],
    ['cuse window SecretTitle', 'window', 'observing'],
    ['cuse session list', 'session', 'observing'],
    ['cuse session info', 'session', 'observing'],
    ['cuse session status', 'session', 'observing'],
    ['cuse session stop', 'session', 'observing'],
    ['cuse --mode foreground session start w1; cuse observe', 'session', 'acting'],
    ['cuse session start w1; cuse window --json restore w1; cuse observe', 'window restore', 'acting'],
    ['cuse act; cmd /c "cuse observe && cuse screen"', 'screen', 'capture_start'],
    ['cuse session open w1', 'session', 'acting'],
    ['cuse session open w1 --mode foreground; cuse observe', 'session', 'acting'],
    [
      'cuse.exe session open 60010a0; cuse.exe observe --session s.json; cuse.exe session stop --session s.json',
      'observe',
      'observing',
    ],
    ['cuse session open w1; bash -c "cuse observe; cuse session close"', 'observe', 'observing'],
    [
      'cuse.exe window focus 60010a0 && cuse.exe act --file plan.json && cuse.exe screenshot --out C:\\temp\\a.png',
      'screenshot',
      'capture_start',
    ],
    [
      "powershell -NoProfile -Command \"& 'C:\\tools\\cuse.exe' window list; & 'C:\\tools\\cuse.exe' type 'secret'\"",
      'type',
      'acting',
    ],
    ["$x='cuse.exe'; & $x observe; $x='other.exe'; & $x act", 'observe', 'observing'],
  ])('reports only the highest priority safe activity for %s', (command, subcommand, prePhase) => {
    expect(detectCuseInvocation('PowerShell', { command })).toMatchObject({
      subcommand,
      prePhase,
      isCapture: prePhase === 'capture_start',
    });
  });

  it('emits capture_end then idle after screenshot commands and degrades silently without host', async () => {
    const phases: string[] = [];
    const fetchCapture = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      phases.push(body.phase);
      return new Response(JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }), { status: 200 });
    });

    await reportCusePostToolUse(
      'Bash',
      { command: 'cuse.exe window focus 60010a0 && cuse.exe act --file plan.json && cuse.exe screenshot' },
      { managementPort: '43123', fetchFn: fetchCapture as unknown as typeof fetch, headers: {} },
    );
    expect(phases).toEqual(['capture_end', 'idle']);

    // A configured but unreachable host must block.
    const fetchErr = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const degraded = await reportCusePreToolUse(
      'Bash',
      { command: 'cuse.exe windows' },
      { managementPort: '43123', fetchFn: fetchErr as unknown as typeof fetch, headers: {} },
    );
    expect(degraded).toMatchObject({ detected: true, blocked: true, subcommand: 'windows' });
  });

  it('denies external permission_request fail-closed when host is emergency-stopped (P1-2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const onDeny = vi.fn();
    const onAllow = vi.fn();

    const handled = await tracker.gatePermissionRequest({
      toolUseId: 'ext-perm-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 10 20' },
      onDeny,
      onAllow,
      deps: { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
    });

    expect(handled).toBe(true);
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onDeny.mock.calls[0][0]).toContain('急停');
    expect(onAllow).not.toHaveBeenCalled();
  });

  it('interrupts external auto-approved tool_use_start turn when emergency-stopped (P1-2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const onBlocked = vi.fn();

    const decision = await tracker.handleToolUseStart({
      toolUseId: 'ext-bypass-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 50 60' },
      onBlocked,
      deps: { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
    });

    expect(decision?.blocked).toBe(true);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBlocked.mock.calls[0][0]).toContain('急停');
  });

  it('strictly serializes pre -> post activity per toolUseId even when pre resolves slower than tool_result (P1-2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const receivedPhases: string[] = [];
    let releasePre!: () => void;
    const preGate = new Promise<void>((resolve) => {
      releasePre = resolve;
    });

    const fetchDelayedPre = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      if (body.phase === 'capture_start') {
        await preGate;
      }
      receivedPhases.push(body.phase);
      return new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });
    const deps = {
      managementPort: '43123',
      fetchFn: fetchDelayedPre as unknown as typeof fetch,
      headers: {},
    };

    const prePromise = tracker.handleToolUseStart({
      toolUseId: 'ext-race-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe --json screenshot' },
      onBlocked: vi.fn(),
      deps,
    });
    // Tool finishes immediately before the pre-tool HTTP request resolves.
    const postPromise = tracker.handleToolResult('ext-race-1', deps);

    // Yield microtasks: post MUST NOT have sent capture_end/idle yet!
    await Promise.resolve();
    await Promise.resolve();
    expect(receivedPhases).toEqual([]);

    // Release pre -> post runs only after pre settles.
    releasePre();
    await Promise.all([prePromise, postPromise]);
    expect(receivedPhases).toEqual(['capture_start', 'capture_end', 'idle']);
  });

  it('detects and blocks Claude Code streaming Bash cuse calls assembled across tool_use_start -> tool_input_delta -> tool_use_stop (P1-A)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const phases: string[] = [];
    const fetchOk = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      phases.push(body.phase);
      return new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });
    const depsOk = { managementPort: '43123', fetchFn: fetchOk as unknown as typeof fetch, headers: {} };

    // 1. Normal path: tool_use_start has empty input {}, deltas stream JSON, tool_use_stop finalizes
    const startRes = await tracker.handleToolUseStart({
      toolUseId: 'cc-stream-1',
      toolName: 'Bash',
      toolInput: {},
      onBlocked: vi.fn(),
      deps: depsOk,
    });
    expect(startRes).toBeNull();
    tracker.recordToolInputDelta('cc-stream-1', '{"command":"cuse.exe --json ');
    tracker.recordToolInputDelta('cc-stream-1', 'screenshot"}');
    const stopRes = await tracker.handleToolUseStop({
      toolUseId: 'cc-stream-1',
      toolName: 'Bash',
      onBlocked: vi.fn(),
      deps: depsOk,
    });
    expect(stopRes).toEqual({ detected: true, blocked: false, subcommand: 'screenshot' });
    await tracker.handleToolResult('cc-stream-1', depsOk);
    expect(phases).toEqual(['capture_start', 'capture_end', 'idle']);

    // 2. Emergency-stopped path: tool_use_stop must trigger onBlocked turn interrupt
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const depsStopped = { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} };
    const onBlocked = vi.fn();

    await tracker.handleToolUseStart({
      toolUseId: 'cc-stream-2',
      toolName: 'Bash',
      toolInput: {},
      onBlocked,
      deps: depsStopped,
    });
    tracker.recordToolInputDelta('cc-stream-2', '{"command":"cuse.exe click 10 20"}');
    const stopBlocked = await tracker.handleToolUseStop({
      toolUseId: 'cc-stream-2',
      toolName: 'Bash',
      onBlocked,
      deps: depsStopped,
    });
    expect(stopBlocked?.blocked).toBe(true);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBlocked.mock.calls[0][0]).toContain('急停');
    expect(tracker.activeToolCount).toBe(0);
    expect(tracker.pendingInputCount).toBe(0);
  });

  it('cleans up activeTools on deny/discard/clear and re-verifies emergency stop between permission_request and tool_use_start (P1-B & P2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    let emergencyStopped = false;
    const fetchDynamic = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: !emergencyStopped, emergencyStopped }),
        { status: 200 },
      ),
    );
    const deps = { managementPort: '43123', fetchFn: fetchDynamic as unknown as typeof fetch, headers: {} };

    // 1. User denies permission later -> discardToolUse removes activeTools entry (zero leak)
    const onAllow = vi.fn();
    await tracker.gatePermissionRequest({
      toolUseId: 'ext-user-deny',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 1 2' },
      onDeny: vi.fn(),
      onAllow,
      deps,
    });
    expect(onAllow).toHaveBeenCalledTimes(1);
    expect(tracker.activeToolCount).toBe(1);
    tracker.discardToolUse('ext-user-deny');
    expect(tracker.activeToolCount).toBe(0);

    // 2. P2: Emergency stop triggered AFTER permission_request allowed, BEFORE tool_use_start -> must NOT reuse stale allow
    await tracker.gatePermissionRequest({
      toolUseId: 'ext-stale-allow',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 3 4' },
      onDeny: vi.fn(),
      onAllow: vi.fn(),
      deps,
    });
    emergencyStopped = true;
    const onBlocked = vi.fn();
    const startDecision = await tracker.handleToolUseStart({
      toolUseId: 'ext-stale-allow',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 3 4' },
      onBlocked,
      deps,
    });
    expect(startDecision?.blocked).toBe(true);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(tracker.activeToolCount).toBe(0);

    // 3. Session reset / clear empties both maps completely
    emergencyStopped = false;
    await tracker.handleToolUseStart({
      toolUseId: 'ext-leak-check',
      toolName: 'Bash',
      toolInput: {},
      onBlocked: vi.fn(),
      deps,
    });
    expect(tracker.pendingInputCount).toBe(1);
    tracker.clear();
    expect(tracker.activeToolCount).toBe(0);
    expect(tracker.pendingInputCount).toBe(0);
  });

  it('detects no-space PowerShell assignments, $env:VAR, ${var}, nested var propagation, wrappers, backtick continuations, and -comm (P0-3 & P1-3)', () => {
    // No-space PowerShell assignment
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$cuse="C:\\tools\\cuse.exe"; & $cuse click 10 20',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    // $env:CUSE and ${cuse} forms
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$env:CUSE = "cuse.exe"; & $env:CUSE observe --window hwnd:1',
      }),
    ).toMatchObject({ subcommand: 'observe', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '${cuse} = "C:\\tools\\cuse.exe"; & ${cuse} screenshot',
      }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    // Outer PowerShell variable propagated into nested powershell -Command / -comm
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$cuse = "cuse.exe"; powershell -Command "& $cuse click 1 2"',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'powershell -NoProfile -comm "cuse.exe windows --json"',
      }),
    ).toMatchObject({ subcommand: 'windows', isCapture: false, prePhase: 'observing' });

    // PowerShell backtick line continuation
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'cuse.exe --json `\r\n  click 10 20',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    // cmd /c, cmd.exe /c, bash -c, sh -c, Start-Process wrappers
    expect(
      detectCuseInvocation('Bash', { command: 'cmd /c cuse.exe click 10 20' }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', { command: 'cmd.exe /c "cuse.exe --json screenshot"' }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(
      detectCuseInvocation('Bash', { command: 'bash -c "cuse.exe click 5 6"' }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('Bash', { command: "sh -c 'cuse.exe observe --session s.json'" }),
    ).toMatchObject({ subcommand: 'observe', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process -FilePath "C:\\tools\\cuse.exe" -ArgumentList "click 10 20"',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process cuse.exe -ArgumentList "--json screenshot"',
      }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    // Zero false positives on echo/git commit inside wrappers
    expect(
      detectCuseInvocation('Bash', { command: 'cmd /c echo "cuse.exe click"' }),
    ).toBeNull();
    expect(
      detectCuseInvocation('Bash', { command: 'bash -c "git commit -m \'cuse.exe click\'"' }),
    ).toBeNull();
    expect(
      detectCuseInvocation('PowerShell', { CommandLine: 'Start-Process notepad.exe -ArgumentList "cuse.exe"' }),
    ).toBeNull();
  });

  it('detects quoted tracked PowerShell vars, Start-Process array/comma/switch args, and unquoted multi-token powershell -Command (R2 P1-1/2/3)', () => {
    // P1-1: Double-quoted tracked PowerShell variables in command/FilePath/RHS positions
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$cuse="C:\\tools\\cuse.exe"; & "$cuse" click 10 20',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$cuse="cuse.exe"; Start-Process -FilePath "$cuse" -ArgumentList "click 10 20"',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$env:CUSE="cuse.exe"; $cuse="$env:CUSE"; & $cuse click',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    // P1-1 false-positive guard: single-quoted literal or ordinary argument must NOT trigger
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: '$cuse="cuse.exe"; echo "$cuse observe"',
      }),
    ).toBeNull();
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: "$cuse='cuse.exe'; & '$cuse' click",
      }),
    ).toBeNull();

    // P1-2: Start-Process array/comma ArgumentList & valueless switches
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: "Start-Process -FilePath cuse.exe -ArgumentList 'click','10','20'",
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: "Start-Process -FilePath cuse.exe -ArgumentList @('click','--json')",
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process -Wait cuse.exe -ArgumentList click',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: "Start-Process -NoNewWindow -Wait cuse.exe -ArgumentList @('--json', 'screenshot')",
      }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    // P1-3: Unquoted multi-token powershell/pwsh -Command
    expect(
      detectCuseInvocation('Bash', {
        command: 'powershell -Command cuse.exe click 1 2',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'pwsh -Command cuse.exe screenshot',
      }),
    ).toMatchObject({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    // R3 P1-1: Start-Process -Verbose / colon-valued switches (-Confirm:$false, -Wait:$false)
    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process -Verbose cuse.exe -ArgumentList click',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process -Confirm:$false cuse.exe -ArgumentList click',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process -Wait:$false cuse.exe -ArgumentList click',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('PowerShell', {
        CommandLine: 'Start-Process -FilePath:cuse.exe -ArgumentList:click',
      }),
    ).toMatchObject({ subcommand: 'click', isCapture: false, prePhase: 'acting' });
  });

  it('keeps emergency stop fail-closed across subsequent 5xx/timeouts until host explicitly reports resumed (P1-3)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 1. Host explicitly reports emergencyStopped=true
      const fetchStopped = vi.fn(async () =>
        new Response(
          JSON.stringify({ ok: true, generation: 1, allowed: false, emergencyStopped: true }),
          { status: 200 },
        ),
      );
      const first = await reportCusePreToolUse(
        'PowerShell',
        { CommandLine: '$cuse="cuse.exe"; & $cuse click 1 2' },
        { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
      );
      expect(first.blocked).toBe(true);

      // 2. Subsequent host call fails with 503 or timeout -> MUST stay blocked (sticky fail-closed)
      const fetch503 = vi.fn(async () => new Response('busy', { status: 503 }));
      const second = await reportCusePreToolUse(
        'PowerShell',
        { CommandLine: 'cuse.exe click 3 4' },
        { managementPort: '43123', fetchFn: fetch503 as unknown as typeof fetch, headers: {} },
      );
      expect(second.detected).toBe(true);
      expect(second.blocked).toBe(true);

      const fetchTimeout = vi.fn(async () => {
        throw new Error('AbortError');
      });
      const third = await reportCusePreToolUse(
        'PowerShell',
        { CommandLine: 'cuse.exe observe' },
        { managementPort: '43123', fetchFn: fetchTimeout as unknown as typeof fetch, headers: {} },
      );
      expect(third.detected).toBe(true);
      expect(third.blocked).toBe(true);

      // 3. Host explicitly reports resumed (allowed: true, emergencyStopped: false) -> clears latch
      const fetchResumed = vi.fn(async () =>
        new Response(
          JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }),
          { status: 200 },
        ),
      );
      const fourth = await reportCusePreToolUse(
        'PowerShell',
        { CommandLine: 'cuse.exe observe' },
        { managementPort: '43123', fetchFn: fetchResumed as unknown as typeof fetch, headers: {} },
      );
      expect(fourth.detected).toBe(true);
      expect(fourth.blocked).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('registers PostToolUseFailure in agent-session SDK hooks and winds down failed/interrupted cuse calls without overriding emergency stop (DEF-026)', async () => {
    // 1. Contract guard: agent-session.ts must register PostToolUseFailure with PostToolUseFailureHookInput
    const agentSessionSrc = readFileSync(
      resolve(import.meta.dirname, '../agent-session.ts'),
      'utf8',
    );
    expect(agentSessionSrc).toContain('PostToolUseFailureHookInput');
    expect(agentSessionSrc).toMatch(/PostToolUseFailure:\s*\[\{/);

    // 2. BuiltinCuseHookCoordinator: normal cuse failure -> observing -> idle
    const coordinator = new BuiltinCuseHookCoordinator();
    const phases: string[] = [];
    const fetchOk = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      phases.push(body.phase);
      return new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });
    const depsOk = { managementPort: '43123', fetchFn: fetchOk as unknown as typeof fetch, headers: {} };

    const preObs = await coordinator.handlePreToolUse(
      'tu-fail-1',
      'Bash',
      { command: 'cuse.exe windows --json' },
      depsOk,
    );
    expect(preObs).toMatchObject({ detected: true, blocked: false, subcommand: 'windows' });
    await coordinator.handlePostToolUseFailure(
      'tu-fail-1',
      'Bash',
      { command: 'cuse.exe windows --json' },
      depsOk,
    );
    expect(phases).toEqual(['observing', 'idle']);

    // 3. Screenshot/capture cuse failure -> capture_start -> capture_end -> idle
    phases.length = 0;
    await coordinator.handlePreToolUse(
      'tu-fail-cap',
      'Bash',
      { command: 'cuse.exe screenshot --out C:\\temp\\fail.png' },
      depsOk,
    );
    await coordinator.handlePostToolUseFailure(
      'tu-fail-cap',
      'Bash',
      { command: 'cuse.exe screenshot --out C:\\temp\\fail.png' },
      depsOk,
    );
    expect(phases).toEqual(['capture_start', 'capture_end', 'idle']);

    // 4. Non-cuse tool failure -> completely silent (0 HTTP calls)
    phases.length = 0;
    await coordinator.handlePostToolUseFailure('tu-non-cuse', 'Bash', { command: 'git status' }, depsOk);
    await coordinator.handlePostToolUseFailure('tu-non-cuse-2', 'Read', { file_path: 'a.ts' }, depsOk);
    expect(phases).toEqual([]);

    // 5. Emergency-stopped PreToolUse followed by spurious PostToolUseFailure -> MUST NOT send idle
    const stoppedPhases: string[] = [];
    const fetchStopped = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      stoppedPhases.push(body.phase);
      return new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: false, emergencyStopped: true }),
        { status: 200 },
      );
    });
    const depsStopped = { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} };
    const blocked = await coordinator.handlePreToolUse(
      'tu-blocked-1',
      'Bash',
      { command: 'cuse.exe click 10 20' },
      depsStopped,
    );
    expect(blocked.blocked).toBe(true);
    await coordinator.handlePostToolUseFailure(
      'tu-blocked-1',
      'Bash',
      { command: 'cuse.exe click 10 20' },
      depsStopped,
    );
    expect(stoppedPhases).toEqual(['acting']);

    // 6. Builtin turn interrupt (windDownActiveTools) drains in-flight cuse call and deduplicates later failure hook
    resetCuseBridgeEmergencyStopCacheForTests();
    phases.length = 0;
    await coordinator.handlePreToolUse(
      'tu-int-1',
      'Bash',
      { command: 'cuse.exe screenshot' },
      depsOk,
    );
    await coordinator.windDownActiveTools(depsOk);
    await coordinator.handlePostToolUseFailure(
      'tu-int-1',
      'Bash',
      { command: 'cuse.exe screenshot' },
      depsOk,
    );
    expect(phases).toEqual(['capture_start', 'capture_end', 'idle']);
  });

  it('winds down in-flight external runtime cuse tools on stop/interrupt (DEF-026)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const phases: string[] = [];
    const fetchOk = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      phases.push(body.phase);
      return new Response(
        JSON.stringify({ ok: true, generation: 1, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });
    const depsOk = { managementPort: '43123', fetchFn: fetchOk as unknown as typeof fetch, headers: {} };

    await tracker.handleToolUseStart({
      toolUseId: 'ext-int-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe screenshot' },
      onBlocked: vi.fn(),
      deps: depsOk,
    });
    expect(tracker.activeToolCount).toBe(1);

    await tracker.windDownAndClear(depsOk);
    expect(tracker.activeToolCount).toBe(0);
    expect(tracker.pendingInputCount).toBe(0);
    expect(phases).toEqual(['capture_start', 'capture_end', 'idle']);
  });
});

describe('nested Cuse', () => {
  it('scans only bounded regular scripts and normalizes operations', async () => {
    const fs = await import('node:fs');
    const cwd = fs.mkdtempSync(resolve((await import('node:os')).tmpdir(), 'nav-'));
    const scan = (command: string) => detectCuseInvocation('Bash', { command }, { cwd })?.prePhase;
    const body = 'subprocess.run(["scripts/cuse.exe", "observe", "SECRET"])';
    try {
      for (const [name, source] of Object.entries({
        'nav.py': body + '\nplan={"op":"invoke"}',
        'plain.py': '"click"',
        'inspect.py': body,
        'run.mjs': 'exec("scripts/cuse observe")',
        'nav.ps1': '& cuse.exe click',
        'big.py': body.repeat(2000),
        'binary.py': body + '\0',
      }))
        fs.writeFileSync(resolve(cwd, name), source);
      expect(scan('python nav.py step1')).toBe('acting');
      const binding = await import('../session-engine/product-session-binding');
      const before = binding.getCurrentProductSessionContext();
      try {
        binding.setCurrentProductSessionContext({ workspacePath: cwd, hasInitialPrompt: false });
        expect(detectCuseInvocation('Bash', { command: 'python nav.py' })?.prePhase).toBe('acting');
      } finally {
        binding.setCurrentProductSessionContext(before);
      }
      expect(detectCuseInvocation('Bash', { command: 'cd "' + cwd + '" && python nav.py' })?.subcommand).toBe(
        'act',
      );
      for (const cmd of ['python -u inspect.py', 'node run.mjs', "python3 - <<'PY'\n" + body + '\nPY'])
        expect(scan(cmd)).toBe('observing');
      for (const cmd of [
        'pwsh -File nav.ps1',
        "python -c \"run(['cuse.exe','click'])\"",
        'node -e "exec(\'cuse.exe click\')"',
      ])
        expect(scan(cmd)).toBe('acting');
      for (const file of ['big.py', 'binary.py', 'plain.py', '../../outside.py'])
        expect(scan('python ' + file)).toBeUndefined();
      if (process.platform !== 'win32') {
        fs.symlinkSync(resolve(cwd, 'nav.py'), resolve(cwd, 'link.py'));
        expect(scan('python link.py')).toBeUndefined();
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([true, false])('keeps leases through long calls, builtin=%s', async (builtin) => {
    vi.useFakeTimers();
    const bodies: string[] = [];
    const deps = {
      managementPort: '43123',
      headers: {},
      fetchFn: (async (_url, init) => {
        bodies.push(String(init?.body));
        return Response.json({ ok: true, generation: 1, allowed: true, emergencyStopped: false });
      }) as typeof fetch,
    };
    const b = new BuiltinCuseHookCoordinator();
    const e = new ExternalCuseBridgeTracker();
    const input = { command: 'cuse.exe observe SECRET' };
    try {
      if (builtin) await b.handlePreToolUse('nav', 'Bash', input, deps);
      else
        await e.handleToolUseStart({
          toolUseId: 'nav',
          toolName: 'Bash',
          toolInput: input,
          deps,
          onBlocked: vi.fn(),
        });
      await vi.advanceTimersByTimeAsync(17000);
      if (builtin) await b.handlePostToolUseFailure('nav', 'Bash', input, deps);
      else await e.handleToolResult('nav', deps);
      await vi.advanceTimersByTimeAsync(9000);
      expect(bodies.join('')).not.toContain('SECRET');
      expect(bodies.map((x) => JSON.parse(x).leaseAction)).toEqual([
        'acquire',
        ...Array(4).fill('heartbeat'),
        'release',
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('nested scripts and cancellation', () => {
  it('recognizes encoded and inline actions without exposing arguments', () => {
    const encoded = Buffer.from('& cuse.exe click SECRET', 'utf16le').toString('base64');
    for (const command of [
      'pwsh -ec ' + encoded,
      "node --input-type=module --eval=\"spawn('cuse.exe',['click','SECRET'])\"",
      "python -X utf8 -c \"run(['scripts/cuse','click','SECRET'])\"",
    ]) {
      expect(detectCuseInvocation('Bash', { command })).toMatchObject({
        prePhase: 'acting',
        subcommand: 'click',
        isCapture: false,
      });
    }
  });

  it.each(['discard', 'clear', 'windDown', 'stop'])('ends timers on %s', async (how) => {
    vi.useFakeTimers();
    try {
      const actions: string[] = [];
      const onHeartbeatBlocked = vi.fn();
      const deps = {
        onHeartbeatBlocked,
        managementPort: '43123',
        headers: {},
        heartbeatIntervalMs: 50,
        fetchFn: (async (_url, init) => {
          const { leaseAction } = JSON.parse(String(init?.body));
          actions.push(leaseAction);
          return Response.json({ generation: 1, emergencyStopped: false, allowed: how !== 'stop' || leaseAction !== 'heartbeat' });
        }) as typeof fetch,
      };
      const e = new ExternalCuseBridgeTracker();
      await e.handleToolUseStart({
        toolUseId: 't',
        toolName: 'Bash',
        toolInput: { command: 'cuse.exe act' },
        deps,
        onBlocked: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(55);
      expect(onHeartbeatBlocked).toHaveBeenCalledTimes(how === 'stop' ? 1 : 0);
      if (how === 'discard') e.discardToolUse('t');
      else if (how === 'clear') e.clear();
      else if (how === 'windDown') await e.windDownAndClear();
      await vi.advanceTimersByTimeAsync(200);
      expect(actions).toEqual(
        how === 'stop' ? ['acquire', 'heartbeat'] : ['acquire', 'heartbeat', 'release'],
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('desktop risk independent of companion phase', () => {
  it.each([
    ['window focus && cuse act && cuse screenshot', 'explicit_foreground'],
    ['session open --mode foreground', 'explicit_foreground'],
    ['batch && cuse screenshot', 'explicit_foreground'],
    ['window close', 'explicit_foreground'],
    ['open', 'explicit_foreground'], ['launch', 'explicit_foreground'],
    ['focus', 'explicit_foreground'], ['activate', 'explicit_foreground'],
    ['window mystery', 'unverified_background'], ['bind', 'unverified_background'],
    ['session open --mode strange', 'unverified_background'],
    ['observe --no-image --compact', 'none'], ['act', 'none'],
    ['read-tree', 'none'], ['session open', 'none'], ['bind hwnd:123', 'none'],
  ])('%s', (command, foregroundRisk) => {
    expect(detectCuseInvocation('Shell', { command: 'cuse ' + command })).toMatchObject({
      foregroundRisk, requiresExplicitForegroundConfirm: foregroundRisk !== 'none',
      isLegacyBatch: command.startsWith('batch'),
    });
  });
  it('checks structured verbs', () => {
    expect(detectCuseInvocation('mcp__computer-use__window', { action: 'focus' }))
      .toMatchObject({ foregroundRisk: 'explicit_foreground' });
    expect(detectCuseInvocation('mcp__cuse__session', { verb: 'open', mode: 'background' }))
      .toMatchObject({ foregroundRisk: 'none' });
  });
});

it.each([true, false])('does not acquire before approval, start first=%s', async startFirst => {
  const methods: string[] = [];
  const tracker = new ExternalCuseBridgeTracker();
  const params = {
    toolName: 'Bash', toolInput: { command: 'cuse window focus' }, toolUseId: 'fg',
    deps: { managementPort: '1', headers: {}, fetchFn: (async (_, init) => {
      methods.push((init?.method ?? '') + ' ' + new URL(String(_)).pathname);
      return Response.json({ ok: true, generation: 1, emergencyStopped: false });
    }) as typeof fetch },
    onBlocked: vi.fn(),
  };
  const start = () => tracker.handleToolUseStart(params);
  if (startFirst) await start();
  expect(await readCuseGeneration(params.deps)).toBe(1);
  if (!startFirst) await start();
  expect(methods).toEqual(['GET /api/desktop-control/status', 'GET /api/desktop-control/status']);
  expect(tracker.activeToolCount).toBe(0);
});

it.each([{}, { ok: false }, { allowed: true }, { ok: true, generation: 1 }])('rejects malformed host %j', async data => {
  const deps = { managementPort: '1', headers: {}, fetchFn: async () => Response.json(data) };
  expect(await readCuseGeneration(deps)).toBeNull();
  for (const command of ['cuse observe', 'cuse bind hwnd:123', 'python -c "print(\'cuse\')"']) {
    expect((await reportCusePreToolUse('Bash', { command }, deps)).blocked).toBe(true);
  }
});

it('invalidates a grant across stop/resume', async () => {
  const deps = { managementPort: '1', headers: {}, preApprovalGeneration: 1,
    fetchFn: async () => Response.json({ allowed: true, generation: 2, emergencyStopped: false }) };
  expect((await reportCusePreToolUse('Bash', { command: 'cuse batch' }, deps)).blocked).toBe(true);
});

it.each([
  'powershell -Command "cuse batch; cuse screenshot"',
  'bash -c "cuse batch && cuse act"',
  'cmd /c "cuse batch && cuse observe"',
  'Start-Process cuse.exe -ArgumentList "batch"',
  'pwsh -EncodedCommand ' + Buffer.from('cuse batch; cuse screenshot', 'utf16le').toString('base64'),
  'python -c "run([\'cuse\',\'act\']); run([\'cuse\',\'batch\'])"',
  "python - <<'PY'\nrun(['cuse', 'batch'])\nPY",
])('aggregates nested batch in %s', command => {
  expect(detectCuseInvocation('Bash', { command })).toMatchObject({
    foregroundRisk: 'explicit_foreground', isLegacyBatch: true,
  });
});

it.each(['cursor', 'displays', 'session stop', 'session close', 'session start --mode background'])(
  'admits known background %s', command => {
    expect(detectCuseInvocation('Bash', { command: 'cuse ' + command })?.foregroundRisk).toBe('none');
  },
);

it('does not infer safety for MCP session restore or a malformed mode', () => {
  for (const extra of [{ allow_restore: true }, { mode: ['background'] }, { mode: null }]) {
    expect(detectCuseInvocation('mcp__cuse__session', { action: 'open', ...extra })?.foregroundRisk)
      .toBe('unverified_background');
  }
});

it('blocks every configured host with missing fetch', async () => {
  vi.stubGlobal('fetch', undefined);
  try {
    const deps = { managementPort: '43123' };
    expect(await readCuseGeneration(deps)).toBeNull();
    expect((await reportCusePreToolUse('Bash', { command: 'cuse observe' }, deps)).blocked).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});
