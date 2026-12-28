// Real Sidebar + Theme CSS regression for session-row tail spacing, alignment, and zero-truncation (Part B).
// Run: node scripts/verify-sidebar-tail-spacing.mjs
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
const output = customOut ? resolve(customOut) : await mkdtemp(resolve(tmpdir(), 'agenteam-sidebar-tail-qa-'));
await mkdir(output, { recursive: true });
const viteCacheDir = resolve(tmpdir(), 'agenteam-sidebar-tail-vite-cache');

const now = new Date();
const isoAt = (hoursAgo, minsAgo = 0) => new Date(now.getTime() - (hoursAgo * 60 + minsAgo) * 60_000).toISOString();
const sameDayTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 6, 53, 0).toISOString();
const yesterdayTime = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 14, 20, 0).toISOString();
const twoDaysAgoTime = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 10, 0, 0).toISOString();
const olderDateTime = new Date(now.getFullYear(), now.getMonth() - 1, 28, 10, 0, 0).toISOString();

const fixtureSessions = [
  { id: 's-working', agentDir: '/fixture/atmer', title: '前端体验助理', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-wait1', agentDir: '/fixture/atmer', title: '架构顾问一号', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-wait12', agentDir: '/fixture/atmer', title: '并行研发统筹', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-wait99', agentDir: '/fixture/atmer', title: '全量回归队列', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-needs', agentDir: '/fixture/atmer', title: '发版审批确认', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-error', agentDir: '/fixture/atmer', title: '构建诊断席位', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-ext', agentDir: '/fixture/atmer', title: '外部接口轮询', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-confirm', agentDir: '/fixture/atmer', title: '权限待确认行', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-dot-time', agentDir: '/fixture/atmer', title: '绿点时间行', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-dot-yest', agentDir: '/fixture/atmer', title: '绿点昨天行', createdAt: isoAt(30), lastActiveAt: yesterdayTime },
  { id: 's-2days', agentDir: '/fixture/atmer', title: '两天前普通行', createdAt: isoAt(60), lastActiveAt: twoDaysAgoTime },
  { id: 's-older', agentDir: '/fixture/atmer', title: '跨月日期行', createdAt: isoAt(900), lastActiveAt: olderDateTime },
  { id: 's-unread99', agentDir: '/fixture/atmer', title: '高未读计数行', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-wechat', agentDir: '/fixture/atmer', title: '微信渠道会话', createdAt: isoAt(5), lastActiveAt: sameDayTime },
  { id: 's-wechat-dot', agentDir: '/fixture/atmer', title: '微信加绿点行', createdAt: isoAt(5), lastActiveAt: sameDayTime },
];

const entryId = repoPosix + '/src/renderer/__sidebar_tail_qa.tsx';
const stub = new Map(Object.entries({
  '@/hooks/useConfig': `const noop=()=>{}; const value={config:{defaultWorkspacePath:'/fixture/atmer',agents:[]},projects:[{id:'atmer',name:'AgenTeam',path:'/fixture/atmer',icon:'lightning'}],isLoading:false,error:null,removeProject:noop,patchProject:noop,touchProject:noop,refreshConfig:noop};export const useConfig=()=>value;`,
  '@/hooks/useTaskCenterData': `const sessions=${JSON.stringify(fixtureSessions)};
const tags=new Map([
  ['s-wechat',[{type:'im',platform:'微信'}]],
  ['s-wechat-dot',[{type:'im',platform:'微信'}]],
]);
const data={sessions,isSessionsLoading:false,error:null,sessionTagsMap:tags,workspaceSessionStates:new Map(),deleteProtectedSessionIds:new Set(),refresh:()=>{},actions:{}};
export const useGlobalSidebarTaskCenterData=()=>data;`,
  '@/hooks/useEmployees': `export * from "/hooks/useEmployees.ts?fixture-original";
const employees=[
  {id:'e-working',agentId:'atmer',workspacePath:'/fixture/atmer',name:'前端体验助理',activeSessionId:'s-working'},
  {id:'e-wait1',agentId:'atmer',workspacePath:'/fixture/atmer',name:'架构顾问一号',activeSessionId:'s-wait1'},
  {id:'e-wait12',agentId:'atmer',workspacePath:'/fixture/atmer',name:'并行研发统筹',activeSessionId:'s-wait12'},
  {id:'e-wait99',agentId:'atmer',workspacePath:'/fixture/atmer',name:'全量回归队列',activeSessionId:'s-wait99'},
  {id:'e-needs',agentId:'atmer',workspacePath:'/fixture/atmer',name:'发版审批确认',activeSessionId:'s-needs'},
  {id:'e-error',agentId:'atmer',workspacePath:'/fixture/atmer',name:'构建诊断席位',activeSessionId:'s-error'},
  {id:'e-ext',agentId:'atmer',workspacePath:'/fixture/atmer',name:'外部接口轮询',activeSessionId:'s-ext'},
];
export const useEmployees=()=>employees;`,
  '@/hooks/useSessionActivity': `const activity=new Map([
  ['s-working','running'],
  ['s-wait1','running'],
  ['s-wait12','running'],
  ['s-wait99','running'],
  ['s-confirm','waiting_for_user'],
  ['s-dot-time','completed'],
  ['s-dot-yest','completed'],
  ['s-wechat-dot','completed'],
]);
export const useSessionActivity=()=>activity;`,
  '@/api/employeeCapsules': `const map={
  's-working':{status:'working',count:0},
  's-wait1':{status:'waiting_agents',count:1},
  's-wait12':{status:'waiting_agents',count:12},
  's-wait99':{status:'waiting_agents',count:99},
  's-needs':{status:'needs_you',count:0},
  's-error':{status:'error',count:0},
  's-ext':{status:'waiting_external',count:0},
};
export const useEmployeeCapsules=()=>map;`,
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
localStorage.setItem('agenteam:global-sidebar:v1', JSON.stringify({
  version: 1,
  preferredMode: 'expanded',
  collapsedWorkspaceKeys: [],
  showAutomationSessions: true,
  sessionView: 'all',
  expandedWidth: 264,
}));
await i18n.changeLanguage('zh-CN');
const noop=()=>{};
const yes=async()=>true;
const tab={id:'launcher',view:'launcher',title:'Launcher'};
const unread=new Map([['s-unread99', 120]]);
window.tailAudit={};
function Fixture(){
  const [appearanceMode,setAppearanceMode]=useState('light');
  const [themeId,setThemeId]=useState('agenteam-warm');
  const [width,setWidth]=useState(264);
  window.tailAudit.setState=async(id,mode,lang,w=264)=>{
    setThemeId(id);
    setAppearanceMode(mode);
    setWidth(w);
    await i18n.changeLanguage(lang);
  };
  return (
    <ThemeRuntimeProvider selection={{themeId,appearanceMode}}>
      <div style={{display:'flex','--global-sidebar-expanded-width': width + 'px'}}>
        <GlobalSidebar
          tabs={[tab]}
          activeTab={tab}
          activeWorkspacePath={null}
          teamSpaceAvailable
          sessionNotificationBadgeCounts={unread}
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
          <p style={{color:'var(--ink-muted)'}}>AgenTeam Sidebar Tail QA</p>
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
    name: 'sidebar-tail-qa-fixture',
    enforce: 'pre',
    resolveId(id) {
      if (id === '/__sidebar_tail_qa.tsx') return entryId;
      const norm = id.replace(/\\/g, '/');
      for (const key of stub.keys()) {
        if (norm === key || norm === repoPosix + '/src/renderer/' + key.slice(2)) return '\0sidebar-tail-qa:' + key;
      }
    },
    load(id) {
      if (id.replace(/\\/g, '/') === entryId) return entry;
      if (id.startsWith('\0sidebar-tail-qa:')) return stub.get(id.slice(17));
    },
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url !== '/__sidebar_tail_qa') return next();
        res.setHeader('Content-Type', 'text/html');
        res.end(await vite.transformIndexHtml(
          req.url,
          '<html><body><div id="root"></div><script type="module" src="/__sidebar_tail_qa.tsx"></script></body></html>',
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 2 });
  page.on('pageerror', (err) => console.error('[pageerror]', err));
  await page.route('**/*', (route) => (
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  ));
  await page.goto(`http://127.0.0.1:${port}/__sidebar_tail_qa`, { timeout: 60_000 });
  await page.locator('[data-global-sidebar-workspace-list]').waitFor();

  // Expand "load more" if present so all 15 fixture sessions are visible.
  const loadMoreBtn = page.locator('[data-global-sidebar-load-more]');
  for (let i = 0; i < 3; i++) {
    if (await loadMoreBtn.count() > 0 && await loadMoreBtn.first().isVisible()) {
      await loadMoreBtn.first().click();
      await page.waitForTimeout(80);
    }
  }

  const measureRows = () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-global-sidebar-session-row]')];
    return rows.map((row) => {
      const title = row.querySelector('[data-global-sidebar-session-title]')?.textContent?.trim() ?? '';
      const tail = row.querySelector('.sidebar-tail');
      const valueEl = row.querySelector('.sidebar-value');
      const spinnerEl = row.querySelector('[data-session-spinner]');
      const dotEl = row.querySelector('[data-session-status-dot="completed"]');
      const imTagEl = row.querySelector('[data-session-tag="im"]');
      const rowRect = row.getBoundingClientRect();
      const valueRect = valueEl?.getBoundingClientRect() ?? null;
      const tailStyle = tail ? getComputedStyle(tail) : null;
      const valueStyle = valueEl ? getComputedStyle(valueEl) : null;

      // Measure actual ink text bounds inside .sidebar-value via Range.
      let textLeft = null;
      let textRight = null;
      let textWidth = null;
      let textLineCount = 0;
      const textNodeHost = valueEl?.querySelector('.sidebar-status-text')
        || valueEl?.querySelector('[data-global-sidebar-session-date-text] > span')
        || valueEl;
      if (textNodeHost) {
        const range = document.createRange();
        range.selectNodeContents(textNodeHost);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
        textLineCount = rects.length;
        if (rects.length > 0) {
          textLeft = Math.min(...rects.map((r) => r.left));
          textRight = Math.max(...rects.map((r) => r.right));
          textWidth = textRight - textLeft;
        }
      }

      const indicatorEl = dotEl || spinnerEl || imTagEl;
      const indicatorType = dotEl ? 'dot' : spinnerEl ? 'spinner' : imTagEl ? 'im' : 'none';
      const indRect = indicatorEl ? indicatorEl.getBoundingClientRect() : null;
      const indCenterX = indRect ? indRect.left + indRect.width / 2 : null;
      const indCenterY = indRect ? indRect.top + indRect.height / 2 : null;
      const rowCenterY = rowRect.top + rowRect.height / 2;

      return {
        title,
        text: valueEl?.textContent?.trim() ?? '',
        indicatorType,
        hasSpinner: Boolean(spinnerEl),
        hasDot: Boolean(dotEl),
        hasIm: Boolean(imTagEl),
        tailGap: tailStyle?.gap ?? null,
        valueMarginLeft: valueStyle?.marginLeft ?? null,
        valueWidth: valueRect ? Math.round(valueRect.width * 100) / 100 : null,
        valueScrollWidth: valueEl ? valueEl.scrollWidth : null,
        valueClientWidth: valueEl ? valueEl.clientWidth : null,
        valueOverflow: valueRect && textWidth !== null ? textWidth > valueRect.width + 0.5 : false,
        textWidth: textWidth !== null ? Math.round(textWidth * 100) / 100 : null,
        textLineCount,
        valueRightX: valueRect ? Math.round(valueRect.right * 100) / 100 : null,
        textRightX: textRight !== null ? Math.round(textRight * 100) / 100 : null,
        indicatorCenterX: indCenterX !== null ? Math.round(indCenterX * 100) / 100 : null,
        indicatorOffsetY: indCenterY !== null ? Math.round((indCenterY - rowCenterY) * 100) / 100 : null,
        gapIndicatorRightToTextLeft: indRect && textLeft !== null
          ? Math.round((textLeft - indRect.right) * 100) / 100
          : null,
      };
    });
  });

  const themes = ['agenteam-warm', 'agenteam-light', 'court', 'river'];
  const modes = ['light', 'dark'];
  const languages = ['zh-CN', 'en-US'];
  const results = [];

  for (const themeId of themes) {
    for (const mode of modes) {
      for (const language of languages) {
        await page.evaluate(async ({ themeId, mode, language }) => {
          await window.tailAudit.setState(themeId, mode, language, 264);
        }, { themeId, mode, language });
        await page.waitForTimeout(120);
        // Ensure load more stays expanded if re-rendered.
        if (await loadMoreBtn.count() > 0 && await loadMoreBtn.first().isVisible()) {
          await loadMoreBtn.first().click();
          await page.waitForTimeout(80);
        }

        const rows = await measureRows();
        const spinnerRows = rows.filter((r) => r.indicatorType === 'spinner');
        const dotRows = rows.filter((r) => r.indicatorType === 'dot');
        const imOnlyRows = rows.filter((r) => r.indicatorType === 'im');

        const spinnerCenterX = spinnerRows[0]?.indicatorCenterX ?? null;
        const dotCenterX = dotRows[0]?.indicatorCenterX ?? null;
        const imCenterX = imOnlyRows[0]?.indicatorCenterX ?? null;
        const deltaX_dot_vs_spinner = dotCenterX !== null && spinnerCenterX !== null
          ? round2(dotCenterX - spinnerCenterX) : null;
        const deltaX_im_vs_spinner = imCenterX !== null && spinnerCenterX !== null
          ? round2(imCenterX - spinnerCenterX) : null;

        const valueRightXs = rows.map((r) => r.valueRightX).filter((v) => v !== null);
        const maxRightXSpread = valueRightXs.length > 0
          ? round2(Math.max(...valueRightXs) - Math.min(...valueRightXs))
          : null;

        const overflows = rows.filter((r) => r.valueOverflow || r.textLineCount !== 1);

        const summary = {
          themeId,
          mode,
          language,
          rowCount: rows.length,
          spinnerCenterX,
          dotCenterX,
          imCenterX,
          deltaX_dot_vs_spinner,
          deltaX_im_vs_spinner,
          maxRightXSpread,
          overflowCount: overflows.length,
          sampleGaps: {
            working_spinner: rows.find((r) => r.title === '前端体验助理')?.gapIndicatorRightToTextLeft ?? null,
            wait1_spinner: rows.find((r) => r.title === '架构顾问一号')?.gapIndicatorRightToTextLeft ?? null,
            dot_time: rows.find((r) => r.title === '绿点时间行')?.gapIndicatorRightToTextLeft ?? null,
            dot_yesterday: rows.find((r) => r.title === '绿点昨天行')?.gapIndicatorRightToTextLeft ?? null,
            wechat_time: rows.find((r) => r.title === '微信渠道会话')?.gapIndicatorRightToTextLeft ?? null,
          },
          rows,
        };
        results.push(summary);

        if (!isBeforeMode) {
          assert.ok(rows.length >= 15, `${themeId}/${mode}/${language}: expected 15 rows, got ${rows.length}`);
          assert.equal(deltaX_dot_vs_spinner, 0, `${themeId}/${mode}/${language}: dot vs spinner deltaX !== 0 (${deltaX_dot_vs_spinner})`);
          assert.equal(deltaX_im_vs_spinner, 0, `${themeId}/${mode}/${language}: im vs spinner deltaX !== 0 (${deltaX_im_vs_spinner})`);
          assert.equal(maxRightXSpread, 0, `${themeId}/${mode}/${language}: valueRightX spread !== 0 (${maxRightXSpread})`);
          assert.equal(overflows.length, 0, `${themeId}/${mode}/${language}: overflow/wrap detected: ${JSON.stringify(overflows)}`);
          for (const r of [...spinnerRows, ...dotRows]) {
            assert.ok(Math.abs(r.indicatorOffsetY) <= 0.5, `${themeId}/${mode}/${language}: ${r.title} indicatorOffsetY=${r.indicatorOffsetY}`);
          }
          // Verify tightened spacing vs old baseline (zh: working_spinner 10.8->4.4px, dot_time 25.3->17.9px; en: working_spinner 19.4->15.4px, dot_time 29.2->24.2px).
          if (language === 'zh-CN') {
            assert.ok(summary.sampleGaps.working_spinner <= 5.5, `${themeId}/${mode}/${language}: working_spinner gap too wide (${summary.sampleGaps.working_spinner})`);
            assert.ok(summary.sampleGaps.dot_time <= 19, `${themeId}/${mode}/${language}: dot_time gap too wide (${summary.sampleGaps.dot_time})`);
          } else {
            assert.ok(summary.sampleGaps.working_spinner <= 16.5, `${themeId}/${mode}/${language}: working_spinner gap too wide (${summary.sampleGaps.working_spinner})`);
            assert.ok(summary.sampleGaps.dot_time <= 25.5, `${themeId}/${mode}/${language}: dot_time gap too wide (${summary.sampleGaps.dot_time})`);
          }
        }
      }
    }
  }

  // Hover state verification (default theme zh-CN).
  await page.evaluate(async () => {
    await window.tailAudit.setState('agenteam-warm', 'light', 'zh-CN', 264);
  });
  await page.waitForTimeout(120);
  const screenshotName = isBeforeMode ? 'partb-before.png' : 'partb-after.png';
  await page.screenshot({ path: resolve(output, screenshotName), clip: { x: 0, y: 240, width: 280, height: 640 } });

  const hoverTarget = page.locator('[data-global-sidebar-session-row]').filter({ hasText: '绿点时间行' });
  const titleBeforeHover = await hoverTarget.locator('[data-global-sidebar-session-title]').boundingBox();
  await hoverTarget.hover();
  await page.waitForTimeout(100);
  const hoverCheck = await hoverTarget.evaluate((row) => ({
    tailVisibility: getComputedStyle(row.querySelector('.sidebar-tail')).visibility,
    overlayDisplay: getComputedStyle(row.querySelector('[data-global-sidebar-session-action-overlay]')).display,
  }));
  const titleAfterHover = await hoverTarget.locator('[data-global-sidebar-session-title]').boundingBox();
  if (!isBeforeMode) {
    assert.equal(hoverCheck.tailVisibility, 'hidden', 'Hovered non-priority row should hide .sidebar-tail');
    assert.ok(['flex', 'inline-flex'].includes(hoverCheck.overlayDisplay), `Hovered row should reveal action overlay, got ${hoverCheck.overlayDisplay}`);
    assert.equal(round2(titleAfterHover.x - titleBeforeHover.x), 0, 'Title shifted horizontally on hover');
  }
  await page.mouse.move(500, 500);

  // Narrow container <= 240px verification.
  await page.evaluate(async () => {
    await window.tailAudit.setState('agenteam-warm', 'light', 'zh-CN', 228);
  });
  await page.waitForTimeout(120);
  const narrowRows = await measureRows();
  const narrowOverflows = narrowRows.filter((r) => r.valueOverflow || r.textLineCount !== 1);
  if (!isBeforeMode) {
    assert.equal(narrowOverflows.length, 0, `Narrow 228px overflow/wrap: ${JSON.stringify(narrowOverflows)}`);
  }

  const jsonName = isBeforeMode ? 'partb-before.json' : 'partb-after.json';
  const payload = {
    mode: isBeforeMode ? 'before' : 'after',
    engine,
    channel,
    statesChecked: results.length,
    hoverCheck,
    narrowOverflowCount: narrowOverflows.length,
    results,
    screenshot: resolve(output, screenshotName),
  };
  await writeFile(resolve(output, jsonName), JSON.stringify(payload, null, 2));

  const zhSample = results.find((r) => r.themeId === 'agenteam-warm' && r.mode === 'light' && r.language === 'zh-CN');
  const enSample = results.find((r) => r.themeId === 'agenteam-warm' && r.mode === 'light' && r.language === 'en-US');
  console.log(JSON.stringify({
    result: isBeforeMode ? 'PARTB_BEFORE_CAPTURED' : 'PASS',
    engine,
    channel,
    states: results.length,
    zhSample: {
      deltaX_dot_vs_spinner: zhSample.deltaX_dot_vs_spinner,
      deltaX_im_vs_spinner: zhSample.deltaX_im_vs_spinner,
      maxRightXSpread: zhSample.maxRightXSpread,
      overflowCount: zhSample.overflowCount,
      sampleGaps: zhSample.sampleGaps,
      rowWidths: zhSample.rows.map((r) => ({ title: r.title, text: r.text, textWidth: r.textWidth, valueWidth: r.valueWidth, gap: r.gapIndicatorRightToTextLeft })),
    },
    enSample: {
      deltaX_dot_vs_spinner: enSample.deltaX_dot_vs_spinner,
      maxRightXSpread: enSample.maxRightXSpread,
      overflowCount: enSample.overflowCount,
      sampleGaps: enSample.sampleGaps,
      rowWidths: enSample.rows.map((r) => ({ title: r.title, text: r.text, textWidth: r.textWidth, valueWidth: r.valueWidth, gap: r.gapIndicatorRightToTextLeft })),
    },
    narrowOverflowCount: narrowOverflows.length,
    output: resolve(output, jsonName),
  }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
