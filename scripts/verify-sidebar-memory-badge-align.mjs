// Real Sidebar + Theme CSS regression for memory/PM/tasks badge alignment.
// Run: node scripts/verify-sidebar-memory-badge-align.mjs
// Optional flags: --out <dir> --before --engine <chromium|webkit> --channel <msedge|chrome>
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { webkit, chromium } from 'playwright';

const args = process.argv.slice(2);
const getArg = (flag, fallback = null) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};
const isBeforeMode = args.includes('--before');
const engine = getArg('--engine', 'chromium');
const channel = getArg('--channel', engine === 'chromium' ? 'msedge' : null);
const customOut = getArg('--out', null);

assert.ok(['webkit', 'chromium'].includes(engine), 'Choose webkit or chromium');

const repo = resolve(import.meta.dirname, '..');
const repoPosix = repo.replace(/\\/g, '/');
const output = customOut ? resolve(customOut) : await mkdtemp(resolve(tmpdir(), 'agenteam-sidebar-badge-qa-'));
await mkdir(output, { recursive: true });
const viteCacheDir = resolve(tmpdir(), 'agenteam-sidebar-badge-vite-cache');

const entryId = repoPosix + '/src/renderer/__sidebar_badge_qa.tsx';
const stub = new Map(Object.entries({
  '@/hooks/useConfig': `const noop=()=>{}; const value={config:{defaultWorkspacePath:'/fixture/atmer',agents:[]},projects:[{id:'atmer',name:'Mino_T',path:'/fixture/atmer',icon:'lightning'}],isLoading:false,error:null,removeProject:noop,patchProject:noop,touchProject:noop,refreshConfig:noop};export const useConfig=()=>value;`,
  '@/hooks/useTaskCenterData': `const data={sessions:[{id:'fixture-session',agentDir:'/fixture/atmer',title:'侧栏徽章对齐',createdAt:'2026-10-05T00:00:00Z',lastActiveAt:'2026-10-05T00:00:00Z'}],isSessionsLoading:false,error:null,sessionTagsMap:new Map(),workspaceSessionStates:new Map(),deleteProtectedSessionIds:new Set(),refresh:()=>{},actions:{}};export const useGlobalSidebarTaskCenterData=()=>data;`,
  '@/hooks/taskCenterStore': 'export * from "/hooks/taskCenterStore.ts?fixture-original";export const ensureWorkspaceSessions=()=>{};export const registerPassiveWorkspaceSessionDemand=()=>()=>{};',
  '@/hooks/useWorkspaceFileService': 'export const useWorkspaceFileService=()=>({openPathExternal:()=>{}});',
  '@/context/SessionDeletionContext': 'export const useSessionDeletion=()=>()=>{};',
  '@/components/Toast': 'export const useToast=()=>({error:console.error,warning:console.warn,success:()=>{},info:()=>{}});',
  '@/features/account/useAgenTeamAccount': `const account={scope:'production',enabled:false,generation:0,loadState:'ready',view:null,error:null,avatarPresets:{people:[],agents:[],lastFetchedAt:0,isLoading:false,error:null}};export const useAgenTeamAccount=()=>account;`,
  '@/notifications/useNotificationCenter': `const value={snapshot:{loadState:'ready',authState:'signed_out',items:[],hasUnread:false,hasMore:false,isLoadingMore:false,feedCutoff:null,lastSyncedAt:null,errorCode:null},refresh:()=>{},loadMore:()=>{},markAllRead:()=>{}};export const useNotificationCenter=()=>value;`,
  '@/utils/browserMock': 'export * from "/utils/browserMock.ts?fixture-original";export const isTauriEnvironment=()=>true;export const isBrowserDevMode=()=>false;export const pickFolderForDialog=()=>null;',
  '@/components/FeedbackPopover': 'export default function FeedbackPopover(){return null;}',
  '@/analytics': 'export const track=()=>{};',
  '@/components/HistorySearchOverlayContent': `import React from 'react';export default function Search({onClose}){return React.createElement('div',null,React.createElement('button',{onClick:onClose},'关闭搜索'));}`,
}));

const entry = `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {i18n} from './i18n';
import {ThemeRuntimeProvider} from './theme/ThemeRuntime';
import GlobalSidebar from './components/global-sidebar/GlobalSidebar';
import './index.css';
await i18n.changeLanguage('zh-CN');
const noop=()=>{};
const yes=async()=>true;
const tab={id:'launcher',view:'launcher',title:'Launcher'};
window.badgeAudit={};
function Fixture(){
  const [appearanceMode,setAppearanceMode]=useState('light');
  const [themeId,setThemeId]=useState('agenteam-warm');
  const [pmCount,setPmCount]=useState(2);
  const [taskCount,setTaskCount]=useState(2);
  window.badgeAudit.setTheme=(id,mode)=>{setThemeId(id);setAppearanceMode(mode);};
  window.badgeAudit.setCounts=(pm,tasks,memory)=>{
    setPmCount(pm);
    setTaskCount(tasks);
    window.dispatchEvent(new CustomEvent('memory-count',{detail:memory}));
  };
  return (
    <ThemeRuntimeProvider selection={{themeId,appearanceMode}}>
      <div style={{display:'flex'}}>
        <GlobalSidebar
          tabs={[tab]}
          activeTab={tab}
          activeWorkspacePath={null}
          teamSpaceAvailable
          projectManagementAlertCount={pmCount}
          runningTaskCount={taskCount}
          onNewTab={noop}
          onOpenProjectManagement={noop}
          onOpenTaskCenter={noop}
          onOpenKnowledge={noop}
          onCreateTask={noop}
          onOpenSpace={noop}
          onOpenAgentNetwork={noop}
          onOpenCapabilities={noop}
          onOpenSettings={noop}
          onOpenBugReport={noop}
          onOpenWorkspace={yes}
          onOpenSession={yes}
          onRenameSession={async()=>null}
          newAgentPanelOpen={false}
          onNewAgentPanelOpenChange={noop}
        />
        <main style={{flex:1,background:'var(--paper)',padding:32}}>
          <p style={{color:'var(--ink-muted)'}}>AgenTeam Badge Alignment QA</p>
        </main>
      </div>
    </ThemeRuntimeProvider>
  );
}
createRoot(document.getElementById('root')).render(<Fixture/>);`;

const server = await createServer({
  configFile: resolve(repo, 'vite.config.ts'),
  cacheDir: viteCacheDir,
  optimizeDeps: { exclude: ['chartjs-umd-source', 'd3-umd-source', 'lucide-umd-source'] },
  server: { host: '127.0.0.1', port: 0 },
  plugins: [{
    name: 'sidebar-badge-qa-fixture',
    enforce: 'pre',
    resolveId(id) {
      if (id === '/__sidebar_badge_qa.tsx') return entryId;
      const norm = id.replace(/\\/g, '/');
      for (const key of stub.keys()) {
        if (norm === key || norm === repoPosix + '/src/renderer/' + key.slice(2)) return '\0sidebar-badge-qa:' + key;
      }
    },
    load(id) {
      if (id.replace(/\\/g, '/') === entryId) return entry;
      if (id.startsWith('\0sidebar-badge-qa:')) return stub.get(id.slice(18));
    },
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url !== '/__sidebar_badge_qa') return next();
        res.setHeader('Content-Type', 'text/html');
        res.end(await vite.transformIndexHtml(
          req.url,
          '<html><body><div id="root"></div><script type="module" src="/__sidebar_badge_qa.tsx"></script></body></html>',
        ));
      });
    },
  }],
});

const browser = await ({ webkit, chromium })[engine].launch({
  headless: true,
  ...(channel ? { channel } : {}),
});

const round2 = (n) => Math.round(n * 100) / 100;

try {
  await server.listen();
  const { port } = server.httpServer.address();
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 });
  page.on('pageerror', (err) => console.error('[pageerror]', err));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('[console.error]', msg.text());
  });
  await page.route('**/*', (route) => (
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  ));
  await page.goto(`http://127.0.0.1:${port}/__sidebar_badge_qa`);
  await page.locator('[data-global-sidebar-nav-cards]').waitFor();

  const measureBadges = () => page.evaluate(() => {
    const inspectRow = (cardName, badgeSelector) => {
      const row = document.querySelector(`[data-global-sidebar-nav-card="${cardName}"]`);
      if (!row) return null;
      const badge = row.querySelector(badgeSelector)
        || (cardName === 'knowledge' ? row.querySelector(':scope > span:last-child') : null);
      if (!badge || badge.classList.contains('truncate')) return null;
      const dot = badge.querySelector('.global-sidebar-nav-dot, i');
      const rowRect = row.getBoundingClientRect();
      const dotRect = dot ? dot.getBoundingClientRect() : null;
      const badgeStyle = getComputedStyle(badge);
      const dotStyle = dot ? getComputedStyle(dot) : null;
      const rowCenterY = rowRect.top + rowRect.height / 2;
      const dotCenterX = dotRect ? dotRect.left + dotRect.width / 2 : null;
      const dotCenterY = dotRect ? dotRect.top + dotRect.height / 2 : null;
      return {
        cardName,
        hasCanonicalAttr: Boolean(row.querySelector(badgeSelector)),
        className: badge.className,
        ariaHidden: badge.getAttribute('aria-hidden'),
        text: badge.textContent?.trim() ?? '',
        fontSize: badgeStyle.fontSize,
        gap: badgeStyle.gap,
        color: badgeStyle.color,
        dotTag: dot?.tagName ?? null,
        dotWidth: dotRect ? dotRect.width : null,
        dotHeight: dotRect ? dotRect.height : null,
        dotBackground: dotStyle?.backgroundColor ?? null,
        dotCenterX,
        dotCenterY,
        rowCenterY,
        dotOffsetYFromRowCenter: dotCenterY !== null ? dotCenterY - rowCenterY : null,
      };
    };

    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--accent-warm)';
    document.body.appendChild(probe);
    const expectedWarmBg = getComputedStyle(probe).backgroundColor;
    probe.remove();

    const pm = inspectRow('project-management', '[data-global-sidebar-pm-badge]');
    const tasks = inspectRow('tasks', '[data-global-sidebar-tasks-badge]');
    const memory = inspectRow('knowledge', '[data-global-sidebar-memory-badge]');
    return { pm, tasks, memory, expectedWarmBg };
  });

  const themes = ['agenteam-warm', 'agenteam-light', 'court', 'river'];
  const modes = ['light', 'dark'];
  const sameDigitResults = [];

  for (const themeId of themes) {
    for (const mode of modes) {
      await page.evaluate(({ themeId, mode }) => {
        window.badgeAudit.setTheme(themeId, mode);
        window.badgeAudit.setCounts(2, 2, 2);
      }, { themeId, mode });
      await page.waitForTimeout(150);

      const m = await measureBadges();
      const deltaX_memory_vs_tasks = m.memory && m.tasks
        ? round2(m.memory.dotCenterX - m.tasks.dotCenterX)
        : null;
      const deltaX_memory_vs_pm = m.memory && m.pm
        ? round2(m.memory.dotCenterX - m.pm.dotCenterX)
        : null;
      const deltaX_tasks_vs_pm = m.tasks && m.pm
        ? round2(m.tasks.dotCenterX - m.pm.dotCenterX)
        : null;
      const deltaY_memory_vs_tasks = m.memory && m.tasks
        ? round2(m.memory.dotOffsetYFromRowCenter - m.tasks.dotOffsetYFromRowCenter)
        : null;
      const deltaY_memory_vs_pm = m.memory && m.pm
        ? round2(m.memory.dotOffsetYFromRowCenter - m.pm.dotOffsetYFromRowCenter)
        : null;

      const entryResult = {
        themeId,
        mode,
        deltaX_memory_vs_tasks,
        deltaX_memory_vs_pm,
        deltaX_tasks_vs_pm,
        deltaY_memory_vs_tasks,
        deltaY_memory_vs_pm,
        expectedWarmBg: m.expectedWarmBg,
        pm: m.pm,
        tasks: m.tasks,
        memory: m.memory,
      };
      sameDigitResults.push(entryResult);

      if (!isBeforeMode) {
        assert.ok(m.pm && m.tasks && m.memory, `${themeId}/${mode}: missing badge(s)`);
        assert.equal(m.memory.hasCanonicalAttr, true, `${themeId}/${mode}: missing data-global-sidebar-memory-badge`);
        assert.equal(m.memory.ariaHidden, null, `${themeId}/${mode}: memory badge must not set aria-hidden`);
        assert.equal(deltaX_memory_vs_tasks, 0, `${themeId}/${mode}: deltaX(memory, tasks) !== 0 (${deltaX_memory_vs_tasks})`);
        assert.equal(deltaX_memory_vs_pm, 0, `${themeId}/${mode}: deltaX(memory, pm) !== 0 (${deltaX_memory_vs_pm})`);
        assert.equal(deltaY_memory_vs_tasks, 0, `${themeId}/${mode}: deltaY(memory, tasks) !== 0 (${deltaY_memory_vs_tasks})`);
        assert.equal(deltaY_memory_vs_pm, 0, `${themeId}/${mode}: deltaY(memory, pm) !== 0 (${deltaY_memory_vs_pm})`);
        assert.equal(m.memory.fontSize, '13px', `${themeId}/${mode}: expected 13px fontSize`);
        assert.equal(m.memory.fontSize, m.tasks.fontSize, `${themeId}/${mode}: fontSize mismatch`);
        assert.equal(m.memory.fontSize, m.pm.fontSize, `${themeId}/${mode}: fontSize mismatch vs pm`);
        assert.equal(m.memory.gap, '5px', `${themeId}/${mode}: expected 5px gap`);
        assert.equal(m.memory.gap, m.tasks.gap, `${themeId}/${mode}: gap mismatch`);
        assert.equal(m.memory.gap, m.pm.gap, `${themeId}/${mode}: gap mismatch vs pm`);
        assert.equal(m.memory.color, m.tasks.color, `${themeId}/${mode}: color mismatch vs tasks`);
        assert.equal(m.memory.color, m.pm.color, `${themeId}/${mode}: color mismatch vs pm`);
        assert.equal(m.memory.dotWidth, 6, `${themeId}/${mode}: dotWidth !== 6`);
        assert.equal(m.memory.dotHeight, 6, `${themeId}/${mode}: dotHeight !== 6`);
        assert.equal(m.memory.dotBackground, m.expectedWarmBg, `${themeId}/${mode}: warm dot color mismatch`);
      }
    }
  }

  // Capture screenshot in default theme (agenteam-warm / light) with counts 2 / 2 / 2.
  await page.evaluate(() => {
    window.badgeAudit.setTheme('agenteam-warm', 'light');
    window.badgeAudit.setCounts(2, 2, 2);
  });
  await page.waitForTimeout(150);
  const screenshotName = isBeforeMode ? 'before.png' : 'after.png';
  await page.screenshot({ path: resolve(output, screenshotName), clip: { x: 0, y: 0, width: 280, height: 420 } });

  // Measure truncation (120 -> 99+).
  await page.evaluate(() => {
    window.badgeAudit.setCounts(120, 120, 120);
  });
  await page.waitForTimeout(100);
  const truncation = await measureBadges();
  if (!isBeforeMode) {
    assert.equal(truncation.pm?.text, '99+', 'PM truncation failed');
    assert.equal(truncation.tasks?.text, '99+', 'Tasks truncation failed');
    assert.equal(truncation.memory?.text, '99+', 'Memory truncation failed');
  }

  // Measure different digit widths (PM=12, tasks=2, memory=1) — record honestly without 0px assertion.
  await page.evaluate(() => {
    window.badgeAudit.setCounts(12, 2, 1);
  });
  await page.waitForTimeout(100);
  const diffDigits = await measureBadges();
  const diffDigitsSummary = {
    counts: { pm: 12, tasks: 2, memory: 1 },
    pmDotX: diffDigits.pm?.dotCenterX ?? null,
    tasksDotX: diffDigits.tasks?.dotCenterX ?? null,
    memoryDotX: diffDigits.memory?.dotCenterX ?? null,
    deltaX_memory_vs_tasks: diffDigits.memory && diffDigits.tasks
      ? round2(diffDigits.memory.dotCenterX - diffDigits.tasks.dotCenterX)
      : null,
    deltaX_pm_vs_tasks: diffDigits.pm && diffDigits.tasks
      ? round2(diffDigits.pm.dotCenterX - diffDigits.tasks.dotCenterX)
      : null,
  };

  // Measure zero count hides badge.
  await page.evaluate(() => {
    window.badgeAudit.setCounts(2, 2, 0);
  });
  await page.waitForTimeout(100);
  const zeroMemory = await measureBadges();
  if (!isBeforeMode) {
    assert.equal(zeroMemory.memory, null, 'Memory badge should be hidden when count=0');
  }

  const jsonName = isBeforeMode ? 'browser-before.json' : 'browser-after.json';
  const payload = {
    mode: isBeforeMode ? 'before' : 'after',
    engine,
    channel,
    statesChecked: sameDigitResults.length,
    sameDigitResults,
    truncation: {
      pm: truncation.pm?.text ?? null,
      tasks: truncation.tasks?.text ?? null,
      memory: truncation.memory?.text ?? null,
    },
    diffDigitsSummary,
    zeroMemoryHidden: zeroMemory.memory === null,
    screenshot: resolve(output, screenshotName),
  };
  await writeFile(resolve(output, jsonName), JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({
    result: isBeforeMode ? 'BEFORE_CAPTURED' : 'PASS',
    engine,
    channel,
    states: sameDigitResults.length,
    sample: {
      theme: sameDigitResults[0].themeId + '/' + sameDigitResults[0].mode,
      deltaX_memory_vs_tasks: sameDigitResults[0].deltaX_memory_vs_tasks,
      deltaX_memory_vs_pm: sameDigitResults[0].deltaX_memory_vs_pm,
      deltaY_memory_vs_tasks: sameDigitResults[0].deltaY_memory_vs_tasks,
      memoryFontSize: sameDigitResults[0].memory?.fontSize,
      tasksFontSize: sameDigitResults[0].tasks?.fontSize,
      memoryGap: sameDigitResults[0].memory?.gap,
      tasksGap: sameDigitResults[0].tasks?.gap,
      memoryColor: sameDigitResults[0].memory?.color,
      tasksColor: sameDigitResults[0].tasks?.color,
      truncation: payload.truncation,
      diffDigits: diffDigitsSummary,
    },
    output: resolve(output, jsonName),
  }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
