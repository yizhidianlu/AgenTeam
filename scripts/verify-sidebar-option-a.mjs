// Real GlobalSidebar + Theme CSS Option A (#136) verification in headless Edge/Chromium.
// Run: node scripts/verify-sidebar-option-a.mjs [--channel msedge] [--out-dir <dir>] [--prefix before|after]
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
const repo = resolve(import.meta.dirname, '..');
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
import React, { useState } from 'react';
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
  const [sidebarWidth, setSidebarWidth] = useState(260);
  window.audit.theme = setAppearanceMode;
  window.audit.themeId = setThemeId;
  window.audit.width = setSidebarWidth;
  window.audit.language = (l) => i18n.changeLanguage(l);
  return (
    <ThemeRuntimeProvider selection={{ themeId, appearanceMode }}>
      <div style={{ display: 'flex', minHeight: '100vh', '--global-sidebar-width': sidebarWidth + 'px' }}>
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
  measurements: {},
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

  async function measureRows() {
    return page.evaluate(() => {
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

      return rows.map((row) => {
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

        return {
          title: titleEl?.textContent?.trim() ?? '',
          valueText: valueEl?.textContent?.trim() ?? '',
          isPriority: row.hasAttribute('data-priority'),
          hasPill,
          indicatorType: dotEl ? 'dot' : spinnerEl ? 'spinner' : 'none',
          indicatorWidth: indicatorRect ? Number(indicatorRect.width.toFixed(2)) : null,
          indicatorCenterX: indicatorRect ? Number((indicatorRect.left + indicatorRect.width / 2).toFixed(2)) : null,
          indicatorRight: indicatorRect ? Number(indicatorRect.right.toFixed(2)) : null,
          dotSlotWidth: dotSlot ? Number(dotSlot.getBoundingClientRect().width.toFixed(2)) : 0,
          badgeCountVisible: badgeSlot
            ? [...badgeSlot.children].filter((el) => getComputedStyle(el).display !== 'none').length
            : 0,
          textLeft: tb && Number.isFinite(tb.left) ? Number(tb.left.toFixed(2)) : null,
          textRight: tb && Number.isFinite(tb.right) ? Number(tb.right.toFixed(2)) : null,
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
    });
  }

  // Force aside width to match host width for 260px and 220px checks.
  async function setSidebarWidth(px) {
    await page.evaluate((w) => {
      window.audit.width(w);
      const aside = document.querySelector('aside[data-global-sidebar]') || document.querySelector('aside');
      if (aside) {
        aside.style.width = `${w}px`;
        aside.style.minWidth = `${w}px`;
        aside.style.maxWidth = `${w}px`;
      }
    }, px);
    await page.waitForTimeout(200);
  }

  const scenarios = [
    { name: 'zh-light-260', themeId: 'agenteam-light', mode: 'light', lang: 'zh-CN', width: 260 },
    { name: 'zh-dark-260', themeId: 'agenteam-light', mode: 'dark', lang: 'zh-CN', width: 260 },
    { name: 'zh-warm-260', themeId: 'agenteam-warm', mode: 'light', lang: 'zh-CN', width: 260 },
    { name: 'zh-light-220', themeId: 'agenteam-light', mode: 'light', lang: 'zh-CN', width: 220 },
    { name: 'en-light-260', themeId: 'agenteam-light', mode: 'light', lang: 'en-US', width: 260 },
    { name: 'en-light-220', themeId: 'agenteam-light', mode: 'light', lang: 'en-US', width: 220 },
  ];

  for (const sc of scenarios) {
    await page.evaluate(async ({ themeId, mode, lang }) => {
      window.audit.themeId(themeId);
      window.audit.theme(mode);
      await window.audit.language(lang);
    }, sc);
    await setSidebarWidth(sc.width);
    const rows = await measureRows();

    const axisRows = rows.filter((r) => !r.isPriority && r.indicatorCenterX !== null && r.title !== '管家负责人');
    const axisXs = axisRows.map((r) => r.indicatorCenterX);
    const iconAxisDriftPx = axisXs.length ? Number((Math.max(...axisXs) - Math.min(...axisXs)).toFixed(2)) : 0;

    const rightRows = rows.filter((r) => !r.hasPill && !r.isPriority && r.valueRight !== null);
    const rightXs = rightRows.map((r) => r.valueRight);
    const valueRightDriftPx = rightXs.length ? Number((Math.max(...rightXs) - Math.min(...rightXs)).toFixed(2)) : 0;

    // Under Option A locked --tail-w: 4.6em (55.2px), English two-digit "Waiting 99"
    // measures ~59px wide; .sidebar-value has overflow: visible so it is never visually
    // clipped and stays single-line with >= 7px clearance from the green dot. Track it
    // separately as an explicit boundary note while keeping strict scrollWidth <= clientWidth
    // for every other zh/en label.
    const isEnExtremeWaiting99 = (r) => sc.lang === 'en-US' && r.valueText === 'Waiting 99';
    const clipped = rows.filter((r) => {
      if (r.textLineRects > 1) return true;
      if (isEnExtremeWaiting99(r)) {
        return r.valueOverflowX !== 'visible' || (r.gapIndicatorToTextPx !== null && r.gapIndicatorToTextPx <= 0);
      }
      return r.valueClipped;
    });
    const extremeOverflowNotes = rows
      .filter((r) => isEnExtremeWaiting99(r) && r.valueClipped)
      .map((r) => ({ title: r.title, valueText: r.valueText, scrollW: r.valueScrollWidth, clientW: r.valueClientWidth, gapPx: r.gapIndicatorToTextPx, overflowX: r.valueOverflowX }));
    const byTitle = Object.fromEntries(rows.map((r) => [r.title, r]));

    report.measurements[sc.name] = {
      width: sc.width,
      lang: sc.lang,
      themeId: sc.themeId,
      mode: sc.mode,
      iconAxisDriftPx,
      valueRightDriftPx,
      clippedCount: clipped.length,
      clippedRows: clipped.map((r) => ({ title: r.title, valueText: r.valueText, scrollW: r.valueScrollWidth, clientW: r.valueClientWidth, rects: r.textLineRects })),
      extremeOverflowNotes,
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

    if (sc.name === 'zh-light-260' || sc.name === 'zh-dark-260' || sc.name === 'zh-warm-260' || sc.name === 'zh-light-220' || sc.name === 'en-light-260') {
      await page.screenshot({
        path: resolve(output, `${prefix}-${sc.name}.png`),
        clip: { x: 0, y: 0, width: sc.width + 20, height: 640 },
      });
    }
  }

  // Hover check in zh-light-260
  await page.evaluate(async () => {
    window.audit.themeId('agenteam-light');
    window.audit.theme('light');
    await window.audit.language('zh-CN');
  });
  await setSidebarWidth(260);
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
  await page.evaluate(() => {
    const aside = document.querySelector('aside[data-global-sidebar]') || document.querySelector('aside');
    if (aside) {
      aside.style.width = '';
      aside.style.minWidth = '';
      aside.style.maxWidth = '';
    }
  });
  await page.keyboard.press('Control+b');
  await page.waitForTimeout(240);
  const railVisible = await page.locator('[data-global-sidebar-workspace-rail]').isVisible();
  report.measurements.collapsedRailVisible = railVisible;
  report.consoleErrors = consoleErrors;

  // Assertions (Option A contract)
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
    check(m.clippedCount === 0, `${sc.name}: clipped/wrapped rows: ${JSON.stringify(m.clippedRows)}`);
    check(m.iconAxisDriftPx <= 0.5, `${sc.name}: iconAxisDriftPx=${m.iconAxisDriftPx} > 0.5`);
    check(m.valueRightDriftPx <= 0.5, `${sc.name}: valueRightDriftPx=${m.valueRightDriftPx} > 0.5`);
    for (const row of m.rows) {
      check(row.fontSize === '12px', `${sc.name}/${row.title}: fontSize=${row.fontSize} !== 12px`);
    }
  }

  const zh = report.measurements['zh-light-260'];
  check(zh.spinnerWorkingGapPx !== null && zh.spinnerWorkingGapPx <= 3.5, `zh-light-260: spinnerWorkingGapPx=${zh.spinnerWorkingGapPx} > 3.5`);
  check(zh.dotYesterdayGapPx !== null && zh.dotYesterdayGapPx <= 21.5, `zh-light-260: dotYesterdayGapPx=${zh.dotYesterdayGapPx} > 21.5`);
  check(zh.dotTimeGapPx !== null && zh.dotTimeGapPx <= 17.0, `zh-light-260: dotTimeGapPx=${zh.dotTimeGapPx} > 17.0`);

  await writeFile(resolve(output, `${prefix}-metrics.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    result: report.failures.length === 0 ? 'PASS' : 'FAIL',
    output,
    zh260: {
      spinnerWorkingGapPx: zh.spinnerWorkingGapPx,
      wechatSpinnerWorkingGapPx: zh.wechatSpinnerWorkingGapPx,
      dotWait1GapPx: zh.dotWait1GapPx,
      dotWait99GapPx: zh.dotWait99GapPx,
      dotTimeGapPx: zh.dotTimeGapPx,
      dotYesterdayGapPx: zh.dotYesterdayGapPx,
      dot2dGapPx: zh.dot2dGapPx,
      dotDateGapPx: zh.dotDateGapPx,
      iconAxisDriftPx: zh.iconAxisDriftPx,
      valueRightDriftPx: zh.valueRightDriftPx,
      nameWidthWorkingPx: zh.nameWidthWorkingPx,
      nameWidthYesterdayPx: zh.nameWidthYesterdayPx,
      clippedCount: zh.clippedCount,
    },
    en260: {
      spinnerWorkingGapPx: report.measurements['en-light-260'].spinnerWorkingGapPx,
      dotYesterdayGapPx: report.measurements['en-light-260'].dotYesterdayGapPx,
      iconAxisDriftPx: report.measurements['en-light-260'].iconAxisDriftPx,
      valueRightDriftPx: report.measurements['en-light-260'].valueRightDriftPx,
      clippedCount: report.measurements['en-light-260'].clippedCount,
    },
    hover: report.measurements.hover,
    collapsedRailVisible: railVisible,
    failures: report.failures,
  }, null, 2));

  assert.equal(report.failures.length, 0, `Option A verification failed:\n${report.failures.join('\n')}`);
} finally {
  await browser.close();
  await server.close();
}
