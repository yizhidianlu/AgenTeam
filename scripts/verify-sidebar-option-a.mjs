// Real GlobalSidebar + Theme CSS Option A (#136) verification in headless Edge/Chromium.
// Run: node scripts/verify-sidebar-option-a.mjs [--channel msedge] [--out-dir <dir>] [--prefix before|after] [--repo <path>]
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const channel = getArg('--channel', 'msedge');
const prefix = getArg('--prefix', 'option-a');
const outDirArg = getArg('--out-dir', '');
const repoArg = getArg('--repo', '');
const repo = repoArg ? resolve(repoArg) : resolve(import.meta.dirname, '..');
const repoPosix = repo.replace(/\\/g, '/');
const output = outDirArg ? resolve(outDirArg) : await mkdtemp(resolve(tmpdir(), 'agenteam-sidebar-opt-a-'));
await mkdir(output, { recursive: true });
const cacheDir = await mkdtemp(resolve(tmpdir(), 'agenteam-sidebar-opt-a-vite-'));

const entryId = `${repoPosix}/src/renderer/__sidebar_option_a_qa.tsx`;

const wechatSvgDataUrl = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#07C160"/></svg>',
);

const stub = new Map(Object.entries({
  '@/hooks/useConfig': `
const noop = () => {};
const value = {
  config: { defaultWorkspacePath: '/fixture/agenteam', agents: [] },
  projects: [
    { id: 'proj-at', name: 'AgenTeam', path: '/fixture/agenteam', icon: 'rocket' },
  ],
  isLoading: false,
  error: null,
  removeProject: noop,
  patchProject: noop,
  touchProject: noop,
  refreshConfig: noop,
};
export const useConfig = () => value;
`,
  '@/hooks/useEmployees': `
const employees = [
  { id: 'emp-working', name: 'Gemini 视觉专员', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-working', role: 'member' },
  { id: 'emp-wechat', name: 'Claude 视觉专员', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-wechat', role: 'member' },
  { id: 'emp-wait1', name: 'Gemini 员工二号', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-wait1', role: 'member' },
  { id: 'emp-wait99', name: 'DeepSeek 员工一号', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-wait99', role: 'member' },
  { id: 'emp-time', name: 'Gemini 员工三号', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-time', role: 'member' },
  { id: 'emp-yesterday', name: '前端体验助理', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-yesterday', role: 'member' },
  { id: 'emp-2d', name: '内核与渠道助理', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-2d', role: 'member' },
  { id: 'emp-date', name: '平台与生态助理', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-date', role: 'member' },
  { id: 'emp-confirm', name: '效果验收专员', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-confirm', role: 'member' },
  { id: 'emp-dense', name: '管家负责人', agentId: 'proj-at', projectId: 'proj-at', workspacePath: '/fixture/agenteam', activeSessionId: 'sess-dense', role: 'leader' },
];
const emptyDeleted = new Set();
export const useEmployees = () => employees;
export const useDeletedEmployeeSessions = () => emptyDeleted;
export const applyOptimisticEmployeeNameForSession = () => {};
export const refreshEmployees = async () => employees;
`,
  '@/api/employeeCapsules': `
const snapshot = {
  'sess-working': { status: 'working', matterId: null, count: 0 },
  'sess-wechat': { status: 'working', matterId: null, count: 0 },
  'sess-wait1': { status: 'waiting_agents', matterId: null, count: 1 },
  'sess-wait99': { status: 'waiting_agents', matterId: null, count: 99 },
};
export const useEmployeeCapsules = () => snapshot;
`,
  '@/hooks/useSessionActivity': `
const activity = new Map([
  ['sess-working', 'running'],
  ['sess-wechat', 'running'],
  ['sess-wait1', 'completed'],
  ['sess-wait99', 'completed'],
  ['sess-time', 'completed'],
  ['sess-yesterday', 'completed'],
  ['sess-2d', 'completed'],
  ['sess-date', 'completed'],
  ['sess-confirm', 'waiting_for_user'],
  ['sess-dense', 'running'],
]);
export const useSessionActivity = () => activity;
export const markSessionActivityRead = () => {};
`,
  '@/hooks/useTaskCenterData': `
const now = new Date();
const todayTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 53, 0).toISOString();
const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 14, 20, 0).toISOString();
const twoDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 10, 0, 0).toISOString();
const olderDate = new Date(now.getFullYear(), 11, 28, 9, 0, 0);
if (Math.abs(now.getTime() - olderDate.getTime()) < 8 * 86400_000) {
  olderDate.setFullYear(now.getFullYear() - 1);
}
const olderIso = olderDate.toISOString();
const sessions = [
  { id: 'sess-working', agentDir: '/fixture/agenteam', title: 'Gemini 视觉专员', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-working' },
  { id: 'sess-wechat', agentDir: '/fixture/agenteam', title: 'Claude 视觉专员', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-wechat' },
  { id: 'sess-wait1', agentDir: '/fixture/agenteam', title: 'Gemini 员工二号', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-wait1' },
  { id: 'sess-wait99', agentDir: '/fixture/agenteam', title: 'DeepSeek 员工一号', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-wait99' },
  { id: 'sess-time', agentDir: '/fixture/agenteam', title: 'Gemini 员工三号', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-time' },
  { id: 'sess-yesterday', agentDir: '/fixture/agenteam', title: '前端体验助理', createdAt: yesterday, lastActiveAt: yesterday, employeeId: 'emp-yesterday' },
  { id: 'sess-2d', agentDir: '/fixture/agenteam', title: '内核与渠道助理', createdAt: twoDaysAgo, lastActiveAt: twoDaysAgo, employeeId: 'emp-2d' },
  { id: 'sess-date', agentDir: '/fixture/agenteam', title: '平台与生态助理', createdAt: olderIso, lastActiveAt: olderIso, employeeId: 'emp-date' },
  { id: 'sess-confirm', agentDir: '/fixture/agenteam', title: '效果验收专员', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-confirm' },
  { id: 'sess-dense', agentDir: '/fixture/agenteam', title: '管家负责人', createdAt: todayTime, lastActiveAt: todayTime, employeeId: 'emp-dense', pinnedAt: todayTime },
];
const tagsMap = new Map([
  ['sess-wechat', [{ type: 'im', platform: '微信', icon: ${JSON.stringify(wechatSvgDataUrl)} }]],
  ['sess-dense', [
    { type: 'im', platform: '微信', icon: ${JSON.stringify(wechatSvgDataUrl)}, warning: true },
    { type: 'background', status: 'running' },
  ]],
]);
const data = {
  sessions,
  isSessionsLoading: false,
  error: null,
  sessionTagsMap: tagsMap,
  workspaceSessionStates: new Map(),
  deleteProtectedSessionIds: new Set(),
  refresh: () => {},
  actions: {},
};
export const useGlobalSidebarTaskCenterData = () => data;
`,
  '@/hooks/taskCenterStore': `
export const ensureWorkspaceSessions = () => {};
export const registerPassiveWorkspaceSessionDemand = () => () => {};
export const resolveSessionTagsWithActivity = (tags = []) => tags;
export const actions = {};
`,
  '@/hooks/useWorkspaceFileService': 'export const useWorkspaceFileService = () => ({ openPathExternal: () => {} });',
  '@/context/SessionDeletionContext': 'export const useSessionDeletion = () => () => {};',
  '@/components/Toast': 'export const useToast = () => ({ error: console.error, warning: console.warn, success: () => {}, info: () => {} });',
  '@/features/account/useAgenTeamAccount': `const account={scope:'production',enabled:false,generation:0,loadState:'ready',view:null,error:null,avatarPresets:{people:[],agents:[],lastFetchedAt:0,isLoading:false,error:null}};export const useAgenTeamAccount=()=>account;`,
  '@/notifications/useNotificationCenter': `const value={snapshot:{loadState:'ready',authState:'signed_out',items:[],hasUnread:false,hasMore:false,isLoadingMore:false,feedCutoff:null,lastSyncedAt:null,errorCode:null},refresh:()=>{},loadMore:()=>{},markAllRead:()=>{}};export const useNotificationCenter=()=>value;`,
  '@/utils/browserMock': 'export * from "/utils/browserMock.ts?fixture-original";export const isTauriEnvironment=()=>true;export const isBrowserDevMode=()=>false;export const pickFolderForDialog=()=>null;',
  '@/components/FeedbackPopover': 'export default function FeedbackPopover(){return null;}',
  '@/analytics': 'export const track=()=>{};',
  '@/components/HistorySearchOverlayContent': `import React from 'react';export default function Search({onClose}){return React.createElement('div',null,React.createElement('button',{onClick:onClose},'close'));}`,
}));

const entry = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { i18n } from './i18n';
import { ThemeRuntimeProvider } from './theme/ThemeRuntime';
import GlobalSidebar from './components/global-sidebar/GlobalSidebar';
import './index.css';

await i18n.changeLanguage('zh-CN');
localStorage.setItem('agenteam:global-sidebar:expanded-workspaces', JSON.stringify(['/fixture/agenteam']));
const noop = () => {};
const yes = async () => true;
const tab = { id: 'launcher', view: 'launcher', title: 'Launcher' };
window.audit = {};

function Fixture() {
  const [appearanceMode, setAppearanceMode] = useState('light');
  const [themeId, setThemeId] = useState('agenteam-light');
  const [sidebarWidth, setSidebarWidth] = useState(256);
  window.audit.theme = setAppearanceMode;
  window.audit.themeId = setThemeId;
  window.audit.width = setSidebarWidth;
  window.audit.language = (l) => i18n.changeLanguage(l);

  useEffect(() => {
    document.documentElement.style.setProperty('--global-sidebar-expanded-width', sidebarWidth + 'px');
  }, [sidebarWidth]);

  return (
    <ThemeRuntimeProvider selection={{ themeId, appearanceMode }}>
      <div
        style={{
          display: 'flex',
          minHeight: '100vh',
          '--global-sidebar-expanded-width': sidebarWidth + 'px',
        }}
      >
        <div style={{ width: sidebarWidth + 'px', flex: 'none' }} data-qa-sidebar-host>
          <GlobalSidebar
            tabs={[tab]}
            activeTab={tab}
            activeWorkspacePath="/fixture/agenteam"
            teamSpaceAvailable
            onNewTab={noop}
            onOpenTaskCenter={noop}
            onCreateTask={noop}
            onOpenSpace={noop}
            onOpenAgentNetwork={noop}
            onOpenCapabilities={noop}
            onOpenSettings={noop}
            onOpenBugReport={noop}
            onOpenWorkspace={yes}
            onOpenSession={yes}
            onRenameSession={async () => null}
            newAgentPanelOpen={false}
            onNewAgentPanelOpenChange={noop}
          />
        </div>
        <main style={{ flex: 1, background: 'var(--paper)', padding: 24 }}>
          <p style={{ color: 'var(--ink-muted)' }}>Sidebar Option A QA</p>
        </main>
      </div>
    </ThemeRuntimeProvider>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
`;

const server = await createServer({
  configFile: resolve(repo, 'vite.config.ts'),
  cacheDir,
  optimizeDeps: { exclude: ['chartjs-umd-source', 'd3-umd-source', 'lucide-umd-source'] },
  server: { host: '127.0.0.1', port: 0 },
  plugins: [{
    name: 'sidebar-option-a-qa',
    enforce: 'pre',
    resolveId(id) {
      if (id === '/__sidebar_option_a_qa.tsx') return entryId;
      const norm = id.replace(/\\/g, '/');
      for (const key of stub.keys()) {
        if (norm === key || norm === `${repoPosix}/src/renderer/${key.slice(2)}`) {
          return `\0sidebar-opt-a:${key}`;
        }
      }
    },
    load(id) {
      if (id.replace(/\\/g, '/') === entryId) return entry;
      if (id.startsWith('\0sidebar-opt-a:')) return stub.get(id.slice('\0sidebar-opt-a:'.length));
    },
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url !== '/__sidebar_option_a_qa') return next();
        res.setHeader('Content-Type', 'text/html');
        res.end(await vite.transformIndexHtml(
          req.url,
          '<html><body><div id="root"></div><script type="module" src="/__sidebar_option_a_qa.tsx"></script></body></html>',
        ));
      });
    },
  }],
});

const browser = await chromium.launch({ headless: true, channel });

const report = {
  prefix,
  channel,
  repo,
  measurements: {},
  skippedAssertions: [],
  failures: [],
};

try {
  await server.listen();
  const { port } = server.httpServer.address();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
      console.error('[browser console.error]', msg.text());
    }
  });
  page.on('pageerror', (err) => {
    consoleErrors.push(String(err));
    console.error('[browser pageerror]', err);
  });

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('data:') || new URL(url).hostname === '127.0.0.1') {
      return route.continue();
    }
    return route.abort();
  });

  await page.goto(`http://127.0.0.1:${port}/__sidebar_option_a_qa`);
  await page.locator('[data-global-sidebar-search-trigger]:not([aria-hidden="true"])').waitFor({ timeout: 15000 });
  if (await page.locator('[data-global-sidebar-session-row]').count() === 0) {
    const wsBtn = page.locator('[data-global-sidebar-workspace-row] button').first();
    if (await wsBtn.count() > 0) await wsBtn.click();
  }
  await page.locator('[data-global-sidebar-session-row]').first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(250);

  async function measureScenario() {
    return page.evaluate(() => {
      const aside = document.querySelector('aside');
      const stage = document.querySelector('[data-global-sidebar-mode-stage]');
      const asideRect = aside ? aside.getBoundingClientRect() : null;
      const stageRect = stage ? stage.getBoundingClientRect() : null;
      const rows = [...document.querySelectorAll('[data-global-sidebar-session-row]')];

      function textBounds(el) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let left = Infinity;
        let right = -Infinity;
        let rects = 0;
        let node;
        while ((node = walker.nextNode())) {
          if (!node.textContent || !node.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const list = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          rects += list.length;
          for (const r of list) {
            left = Math.min(left, r.left);
            right = Math.max(right, r.right);
          }
        }
        return { left, right, rects };
      }

      const measuredRows = rows.map((row) => {
        const rowRect = row.getBoundingClientRect();
        const titleEl = row.querySelector('[data-global-sidebar-session-title]');
        const tailEl = row.querySelector('.sidebar-tail');
        const valueEl = row.querySelector('.sidebar-value');
        const dotEl = row.querySelector('[data-session-status-dot="completed"]');
        const spinnerEl = row.querySelector('[data-session-spinner]');
        const dotSlot = row.querySelector('.sidebar-dot');
        const badgeSlot = row.querySelector('.sidebar-badges');
        const indicator = dotEl || spinnerEl || null;
        const indicatorRect = indicator ? indicator.getBoundingClientRect() : null;
        const valueRect = valueEl ? valueEl.getBoundingClientRect() : null;
        const tb = valueEl ? textBounds(valueEl) : null;
        const titleRect = titleEl ? titleEl.getBoundingClientRect() : null;
        const tailStyle = tailEl ? getComputedStyle(tailEl) : null;
        const valueStyle = valueEl ? getComputedStyle(valueEl) : null;
        const hasPill = Boolean(row.querySelector('.sidebar-status-pill'));
        const badgeChildren = badgeSlot ? [...badgeSlot.children] : [];
        const badgeDisplays = badgeChildren.map((el) => getComputedStyle(el).display);

        return {
          title: titleEl?.textContent?.trim() ?? '',
          valueText: valueEl?.textContent?.trim() ?? '',
          isPriority: row.hasAttribute('data-priority'),
          hasPill,
          inBranches: Boolean(row.closest('.global-sidebar-branches')),
          rowRight: Number(rowRect.right.toFixed(2)),
          indicatorType: dotEl ? 'dot' : spinnerEl ? 'spinner' : 'none',
          indicatorWidth: indicatorRect ? Number(indicatorRect.width.toFixed(2)) : null,
          indicatorCenterX: indicatorRect ? Number((indicatorRect.left + indicatorRect.width / 2).toFixed(2)) : null,
          indicatorRight: indicatorRect ? Number(indicatorRect.right.toFixed(2)) : null,
          dotSlotWidth: dotSlot ? Number(dotSlot.getBoundingClientRect().width.toFixed(2)) : 0,
          badgeCountTotal: badgeChildren.length,
          badgeCountVisible: badgeDisplays.filter((d) => d !== 'none').length,
          badgeDisplays,
          textLeft: tb && Number.isFinite(tb.left) ? Number(tb.left.toFixed(2)) : null,
          textRight: tb && Number.isFinite(tb.right) ? Number(tb.right.toFixed(2)) : null,
          textWidth: tb && Number.isFinite(tb.left) ? Number((tb.right - tb.left).toFixed(2)) : null,
          textLineRects: tb ? tb.rects : 0,
          gapIndicatorToTextPx: indicatorRect && tb && Number.isFinite(tb.left)
            ? Number((tb.left - indicatorRect.right).toFixed(2))
            : null,
          valueScrollWidth: valueEl ? valueEl.scrollWidth : 0,
          valueClientWidth: valueEl ? valueEl.clientWidth : 0,
          valueOverflowX: valueStyle?.overflowX ?? 'visible',
          valueClipped: valueEl
            ? hasPill
              ? Boolean(tb && Number.isFinite(tb.left) && (tb.right - tb.left) > valueEl.clientWidth + 0.5)
              : valueEl.scrollWidth > valueEl.clientWidth + 0.5
            : false,
          valueRight: valueRect ? Number(valueRect.right.toFixed(2)) : null,
          titleWidth: titleRect ? Number(titleRect.width.toFixed(2)) : 0,
          titleLeft: titleRect ? Number(titleRect.left.toFixed(2)) : 0,
          fontSize: valueStyle?.fontSize ?? null,
          tailGap: tailStyle?.gap ?? null,
          tailVisibility: tailStyle?.visibility ?? null,
        };
      });

      return {
        asideWidth: asideRect ? Number(asideRect.width.toFixed(2)) : 0,
        asideRight: asideRect ? Number(asideRect.right.toFixed(2)) : 0,
        stageClientWidth: stage ? stage.clientWidth : 0,
        stageRectWidth: stageRect ? Number(stageRect.width.toFixed(2)) : 0,
        rows: measuredRows,
      };
    });
  }

  async function setSidebarWidth(px) {
    await page.evaluate((w) => {
      document.documentElement.style.setProperty('--global-sidebar-expanded-width', `${w}px`);
      const aside = document.querySelector('aside');
      if (aside) {
        aside.style.setProperty('--global-sidebar-expanded-width', `${w}px`);
        aside.parentElement?.style.setProperty('--global-sidebar-expanded-width', `${w}px`);
      }
      window.audit.width(w);
    }, px);
    await page.waitForTimeout(220);
  }

  const scenarios = [
    { name: 'zh-light-256', themeId: 'agenteam-light', mode: 'light', lang: 'zh-CN', width: 256, screenshot: true },
    { name: 'zh-dark-256', themeId: 'agenteam-light', mode: 'dark', lang: 'zh-CN', width: 256, screenshot: true },
    { name: 'zh-warm-256', themeId: 'agenteam-warm', mode: 'light', lang: 'zh-CN', width: 256, screenshot: true },
    { name: 'zh-light-260', themeId: 'agenteam-light', mode: 'light', lang: 'zh-CN', width: 260, screenshot: true },
    { name: 'zh-light-220', themeId: 'agenteam-light', mode: 'light', lang: 'zh-CN', width: 220, screenshot: true },
    { name: 'en-light-256', themeId: 'agenteam-light', mode: 'light', lang: 'en-US', width: 256, screenshot: true },
    { name: 'en-light-260', themeId: 'agenteam-light', mode: 'light', lang: 'en-US', width: 260, screenshot: false },
    { name: 'en-light-220', themeId: 'agenteam-light', mode: 'light', lang: 'en-US', width: 220, screenshot: true },
  ];

  for (const sc of scenarios) {
    await page.evaluate(async ({ themeId, mode, lang }) => {
      window.audit.themeId(themeId);
      window.audit.theme(mode);
      await window.audit.language(lang);
    }, sc);
    await setSidebarWidth(sc.width);
    const snap = await measureScenario();
    const { rows, asideWidth, asideRight, stageClientWidth, stageRectWidth } = snap;

    const axisRows = rows.filter((r) => !r.isPriority && r.indicatorCenterX !== null && r.title !== '管家负责人');
    const axisXs = axisRows.map((r) => r.indicatorCenterX);
    const iconAxisDriftPx = axisXs.length ? Number((Math.max(...axisXs) - Math.min(...axisXs)).toFixed(2)) : 0;

    // Right-edge alignment measured on actual text Range bounds (not .sidebar-value box),
    // so overflow: visible text protrusion (e.g. English "Waiting 99") is explicitly visible.
    const isEnExtremeWaiting99 = (r) => sc.lang === 'en-US' && r.valueText === 'Waiting 99';
    const nonPillRows = rows.filter((r) => !r.hasPill && !r.isPriority && r.textRight !== null);
    const allTextRightXs = nonPillRows.map((r) => r.textRight);
    const textRightDriftAllNonPillPx = allTextRightXs.length
      ? Number((Math.max(...allTextRightXs) - Math.min(...allTextRightXs)).toFixed(2))
      : 0;
    const standardTextRightXs = nonPillRows.filter((r) => !isEnExtremeWaiting99(r)).map((r) => r.textRight);
    const textRightDriftStandardPx = standardTextRightXs.length
      ? Number((Math.max(...standardTextRightXs) - Math.min(...standardTextRightXs)).toFixed(2))
      : 0;

    for (const r of rows) {
      if (r.hasPill || r.isPriority) {
        report.skippedAssertions.push(
          `${sc.name}/${r.title} ("${r.valueText}"): pill/priority row excluded from right-edge drift & scrollWidth<=clientWidth (uses text bounds <= clientWidth because .sidebar-status-pill has margin-inline:-5px)`,
        );
      }
      if (isEnExtremeWaiting99(r) && r.valueClipped) {
        report.skippedAssertions.push(
          `${sc.name}/${r.title} ("${r.valueText}"): known Option A --tail-w:4.6em boundary (scrollW=${r.valueScrollWidth}px > clientW=${r.valueClientWidth}px, textRight=${r.textRight}px, gap=${r.gapIndicatorToTextPx}px, overflowX=${r.valueOverflowX})`,
        );
      }
    }

    const clipped = rows.filter((r) => {
      if (r.textLineRects > 1) return true;
      if (isEnExtremeWaiting99(r)) {
        return r.valueOverflowX !== 'visible' || (r.gapIndicatorToTextPx !== null && r.gapIndicatorToTextPx <= 0);
      }
      return r.valueClipped;
    });
    const extremeOverflowNotes = rows
      .filter((r) => isEnExtremeWaiting99(r) && r.valueClipped)
      .map((r) => ({
        title: r.title,
        valueText: r.valueText,
        scrollW: r.valueScrollWidth,
        clientW: r.valueClientWidth,
        textRight: r.textRight,
        baselineTextRight: standardTextRightXs[0] ?? null,
        protrusionPx: standardTextRightXs[0] != null ? Number((r.textRight - standardTextRightXs[0]).toFixed(2)) : null,
        gapPx: r.gapIndicatorToTextPx,
        overflowX: r.valueOverflowX,
      }));
    const rowOverflowingAside = rows
      .filter((r) => r.rowRight > asideRight + 0.5)
      .map((r) => ({ title: r.title, rowRight: r.rowRight, asideRight }));
    const byTitle = Object.fromEntries(rows.map((r) => [r.title, r]));

    report.measurements[sc.name] = {
      targetWidth: sc.width,
      asideWidth,
      asideRight,
      stageClientWidth,
      stageRectWidth,
      lang: sc.lang,
      themeId: sc.themeId,
      mode: sc.mode,
      iconAxisDriftPx,
      textRightDriftStandardPx,
      textRightDriftAllNonPillPx,
      clippedCount: clipped.length,
      clippedRows: clipped.map((r) => ({ title: r.title, valueText: r.valueText, scrollW: r.valueScrollWidth, clientW: r.valueClientWidth, rects: r.textLineRects })),
      extremeOverflowNotes,
      rowOverflowingAside,
      narrowContainerCheck: sc.width <= 240 ? {
        leaderTotalBadges: byTitle['管家负责人']?.badgeCountTotal ?? 0,
        leaderVisibleBadges: byTitle['管家负责人']?.badgeCountVisible ?? 0,
        leaderFirstBadgeDisplay: byTitle['管家负责人']?.badgeDisplays?.[0] ?? null,
        branchTotalBadges: byTitle['Claude 视觉专员']?.badgeCountTotal ?? 0,
        branchVisibleBadges: byTitle['Claude 视觉专员']?.badgeCountVisible ?? 0,
        branchFirstBadgeDisplay: byTitle['Claude 视觉专员']?.badgeDisplays?.[0] ?? null,
      } : null,
      spinnerWorkingGapPx: byTitle['Gemini 视觉专员']?.gapIndicatorToTextPx ?? null,
      wechatSpinnerWorkingGapPx: byTitle['Claude 视觉专员']?.gapIndicatorToTextPx ?? null,
      dotWait1GapPx: byTitle['Gemini 员工二号']?.gapIndicatorToTextPx ?? null,
      dotWait99GapPx: byTitle['DeepSeek 员工一号']?.gapIndicatorToTextPx ?? null,
      dotTimeGapPx: byTitle['Gemini 员工三号']?.gapIndicatorToTextPx ?? null,
      dotYesterdayGapPx: byTitle['前端体验助理']?.gapIndicatorToTextPx ?? null,
      dot2dGapPx: byTitle['内核与渠道助理']?.gapIndicatorToTextPx ?? null,
      dotDateGapPx: byTitle['平台与生态助理']?.gapIndicatorToTextPx ?? null,
      nameWidthWorkingPx: byTitle['Gemini 视觉专员']?.titleWidth ?? null,
      nameWidthYesterdayPx: byTitle['前端体验助理']?.titleWidth ?? null,
      rows,
    };

    if (sc.screenshot) {
      await page.screenshot({
        path: resolve(output, `${prefix}-${sc.name}.png`),
        clip: { x: 0, y: 0, width: sc.width + 20, height: 640 },
      });
    }
  }

  // Hover check in zh-light-256 (default expanded width)
  await page.evaluate(async () => {
    window.audit.themeId('agenteam-light');
    window.audit.theme('light');
    await window.audit.language('zh-CN');
  });
  await setSidebarWidth(256);
  const targetRow = page.locator('[data-global-sidebar-session-row]').filter({ hasText: '前端体验助理' });
  const beforeHover = await targetRow.evaluate((row) => {
    const t = row.querySelector('[data-global-sidebar-session-title]').getBoundingClientRect();
    return { left: Number(t.left.toFixed(2)), width: Number(t.width.toFixed(2)) };
  });
  await targetRow.hover();
  await page.waitForTimeout(120);
  const duringHover = await targetRow.evaluate((row) => {
    const t = row.querySelector('[data-global-sidebar-session-title]').getBoundingClientRect();
    const tail = getComputedStyle(row.querySelector('.sidebar-tail')).visibility;
    const overlay = getComputedStyle(row.querySelector('[data-global-sidebar-session-action-overlay]')).display;
    return { left: Number(t.left.toFixed(2)), width: Number(t.width.toFixed(2)), tailVisibility: tail, overlayDisplay: overlay };
  });
  report.measurements.hover = {
    beforeHover,
    duringHover,
    titleLeftDeltaPx: Number(Math.abs(duringHover.left - beforeHover.left).toFixed(2)),
    titleWidthDeltaPx: Number(Math.abs(duringHover.width - beforeHover.width).toFixed(2)),
  };

  // Collapsed rail check
  await page.keyboard.press('Control+b');
  await page.waitForTimeout(240);
  const railVisible = await page.locator('[data-global-sidebar-workspace-rail]').isVisible();
  report.measurements.collapsedRailVisible = railVisible;
  report.consoleErrors = consoleErrors;

  // Assertions (Option A contract + anti-no-op geometry guards)
  const check = (cond, msg) => {
    if (!cond) report.failures.push(msg);
  };

  check(consoleErrors.length === 0, `Console/page errors: ${JSON.stringify(consoleErrors)}`);
  check(railVisible === true, 'Collapsed rail should remain visible');
  check(report.measurements.hover.duringHover.tailVisibility === 'hidden', `Hover should hide .sidebar-tail, got ${report.measurements.hover.duringHover.tailVisibility}`);
  check(['inline-flex', 'flex'].includes(report.measurements.hover.duringHover.overlayDisplay), `Hover should show overlay, got ${report.measurements.hover.duringHover.overlayDisplay}`);
  check(report.measurements.hover.titleLeftDeltaPx === 0, `Hover moved title left by ${report.measurements.hover.titleLeftDeltaPx}px`);
  check(report.measurements.hover.titleWidthDeltaPx === 0, `Hover changed title width by ${report.measurements.hover.titleWidthDeltaPx}px`);

  for (const sc of scenarios) {
    const m = report.measurements[sc.name];
    // Anti-no-op width assertions
    check(Math.abs(m.asideWidth - sc.width) <= 1, `${sc.name}: asideWidth=${m.asideWidth} !== target ${sc.width}`);
    check(Math.abs(m.stageClientWidth - sc.width) <= 1, `${sc.name}: stageClientWidth=${m.stageClientWidth} !== target ${sc.width}`);
    check(m.rowOverflowingAside.length === 0, `${sc.name}: rows overflow aside right edge: ${JSON.stringify(m.rowOverflowingAside)}`);

    if (sc.width <= 240) {
      const nc = m.narrowContainerCheck;
      check(nc && nc.leaderFirstBadgeDisplay === 'none' && nc.leaderVisibleBadges === 2,
        `${sc.name}: @container (max-width: 240px) did not hide leader 3rd badge: ${JSON.stringify(nc)}`);
      check(nc && nc.branchFirstBadgeDisplay === 'none' && nc.branchVisibleBadges === 1,
        `${sc.name}: @container (max-width: 240px) did not hide branch 2nd badge: ${JSON.stringify(nc)}`);
    }

    check(m.clippedCount === 0, `${sc.name}: clipped/wrapped rows: ${JSON.stringify(m.clippedRows)}`);
    check(m.iconAxisDriftPx <= 0.5, `${sc.name}: iconAxisDriftPx=${m.iconAxisDriftPx} > 0.5`);
    // Standard non-pill text Range right-edge drift: <= 1.0px allows sub-pixel CJK glyph rounding
    // ("等 1 个"/"等99个" ~37.3px vs 3.05em=36.6px, 0.73px) while still catching real overflow.
    check(m.textRightDriftStandardPx <= 1.0, `${sc.name}: textRightDriftStandardPx=${m.textRightDriftStandardPx} > 1.0`);
    for (const row of m.rows) {
      check(row.fontSize === '12px', `${sc.name}/${row.title}: fontSize=${row.fontSize} !== 12px`);
    }
  }

  for (const key of ['zh-light-256', 'zh-light-260', 'zh-light-220']) {
    const zh = report.measurements[key];
    check(zh.spinnerWorkingGapPx !== null && zh.spinnerWorkingGapPx <= 3.5, `${key}: spinnerWorkingGapPx=${zh.spinnerWorkingGapPx} > 3.5`);
    check(zh.dotYesterdayGapPx !== null && zh.dotYesterdayGapPx <= 21.5, `${key}: dotYesterdayGapPx=${zh.dotYesterdayGapPx} > 21.5`);
    check(zh.dotTimeGapPx !== null && zh.dotTimeGapPx <= 17.0, `${key}: dotTimeGapPx=${zh.dotTimeGapPx} > 17.0`);
  }

  await writeFile(resolve(output, `${prefix}-metrics.json`), JSON.stringify(report, null, 2));

  const summarize = (key) => {
    const m = report.measurements[key];
    return {
      targetWidth: m.targetWidth,
      asideWidth: m.asideWidth,
      stageClientWidth: m.stageClientWidth,
      spinnerWorkingGapPx: m.spinnerWorkingGapPx,
      wechatSpinnerWorkingGapPx: m.wechatSpinnerWorkingGapPx,
      dotWait1GapPx: m.dotWait1GapPx,
      dotWait99GapPx: m.dotWait99GapPx,
      dotTimeGapPx: m.dotTimeGapPx,
      dotYesterdayGapPx: m.dotYesterdayGapPx,
      dot2dGapPx: m.dot2dGapPx,
      dotDateGapPx: m.dotDateGapPx,
      iconAxisDriftPx: m.iconAxisDriftPx,
      textRightDriftStandardPx: m.textRightDriftStandardPx,
      textRightDriftAllNonPillPx: m.textRightDriftAllNonPillPx,
      nameWidthWorkingPx: m.nameWidthWorkingPx,
      nameWidthYesterdayPx: m.nameWidthYesterdayPx,
      clippedCount: m.clippedCount,
      narrowContainerCheck: m.narrowContainerCheck,
      extremeOverflowNotes: m.extremeOverflowNotes,
    };
  };

  console.log(JSON.stringify({
    result: report.failures.length === 0 ? 'PASS' : 'FAIL',
    output,
    zh220: summarize('zh-light-220'),
    zh256: summarize('zh-light-256'),
    zh260: summarize('zh-light-260'),
    en220: summarize('en-light-220'),
    en256: summarize('en-light-256'),
    en260: summarize('en-light-260'),
    hover: report.measurements.hover,
    collapsedRailVisible: railVisible,
    skippedAssertionsCount: report.skippedAssertions.length,
    failures: report.failures,
  }, null, 2));

  assert.equal(report.failures.length, 0, `Option A verification failed:\n${report.failures.join('\n')}`);
} finally {
  await browser.close();
  await server.close();
}
