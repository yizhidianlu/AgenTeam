import { renderHook, act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { provisionTeamFromTemplate } from '../team-templates/templateProvisioner';
import { i18n } from '@/i18n';
import * as seatService from './saveReviewSeats';
import { otherReviewTeams, persistPeerReviewPreferences, usableSeat } from './peerReviewConfig';
import { snapshotReviewTeam } from './reviewTeam';
import { attempt, reviewRun, seat } from './peerReviewTestData';
import { PeerReviewToggle } from './PeerReviewToggle';
import { useReviewComposer } from './ReviewComposer';
import { PeerReviewProgressBar } from './PeerReviewProgressBar';
import { getPeerReviewPreferences, updatePeerReviewPreferences, resolveAdvisoryTeamCandidates, resetPeerReviewPreferencesForTest, evaluatePeerReviewSend, resolvePeerReviewStopAction } from './peerReviewConfig';
import { peerReviewRunStore } from './peerReviewRunStore';

const old = {id:'old',name:'智囊Alpha',displayName:'顾问团队B',path:'/old',templateId:'atmer'};
const main = {templateId:'advisory-team',id:'team',path:'/team',name:'Advisory',displayName:'顾问团队'};
let projects: (typeof old & {peerReviewReadOnlyAdapted?:boolean})[] = [];
let short = false;
let loadFailure = '';
const patchProject = vi.fn();
const send = vi.fn();
const start = vi.fn();
const stop = vi.fn();
vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({
  isLoading:false, error:loadFailure==='projects'?'offline':null,
  patchProject, projects: loadFailure==='projects'?[]:projects, config: { agents: [] },
}) }));
vi.mock('@/config/services/employeeService', () => ({
  subscribeEmployees: () => () => undefined,
  listEmployees: async () => loadFailure==='employees'?Promise.reject(new Error('offline')):['team','old'].flatMap(teamAgentId=>['主持人','Advisor','Gemini','圆桌主持专员'].map((name,i) => ({
    name, roleTitle: i === 3 ? '主持' : '', id: teamAgentId==='team'?String(i):'old'+i, teamAgentId, activeSessionId: String(i),
    coordinatorGuardrails: { forbidDirectCodeWrites: false },
    defaultTarget: { runtime: 'builtin', providerId: 'p', model: short && i===2?'':'m' },
  }))),
}));
vi.mock('@/api/sessionClient', () => ({ getSessions: async () => [{ id: '1', runtime: 'builtin', model: 'live', providerId: 'p' }] }));
vi.mock('../team-templates/useTemplateModelCatalogs', () => ({ useTemplateModelCatalogs: () => ({visibleProviders: [], defaultModelSelection:{}}) }));
vi.mock('../team-templates/TemplateConfigView', () => ({ MemberModelPicker: ({disabled, onSelect}: {disabled:boolean; onSelect:(target:object)=>void}) =>
  <button disabled={disabled} onClick={()=>onSelect({runtime:'builtin',providerId:'p',model:'fixed'})}>model</button> }));
vi.mock('../team-templates/templateProvisioner', () => ({ provisionTeamFromTemplate: vi.fn() }));
function Harness() {
  const review = useReviewComposer({sessionId: 'test', workspacePath: '/work', messages: [], tabApi: { apiGet: vi.fn(), apiPost: start }}, send);
  return <>
    {review.entry()}
    {review.panel}
    <button onClick={() => void review.send('question')}>send</button>
  </>;
}
beforeEach(async () => {
  projects=[old,main]; short=false;
  await i18n.changeLanguage('zh-CN');
  resetPeerReviewPreferencesForTest();
  start.mockResolvedValue({ run: reviewRun() });
  vi.spyOn(peerReviewRunStore, 'follow').mockImplementation(() => undefined);
  vi.spyOn(peerReviewRunStore, 'loadSession').mockResolvedValue();
});
afterEach(() => { loadFailure = ''; cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); localStorage.clear(); });
it('arms only after linking and resets on successful submit', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '多模型评审', pressed: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  fireEvent.click(await screen.findByText('关联并开启'));
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(await screen.findByRole('button', { name: '多模型评审', pressed: false })).toBeVisible();
  fireEvent.click(screen.getByText('send'));
  expect(send).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][1].request.seats.map((s: { employeeId: string }) => s.employeeId)).toEqual(['1','2']);
});
it('keeps pinned review enabled and does not discard failed drafts', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team', pinned: true });
  render(<Harness />);
  await waitFor(() => expect(screen.getByRole('button', {name: /常驻/}).querySelector('.peer-review-seats')).toBeTruthy());
  start.mockRejectedValueOnce({ error: 'specific', message: 'generic' });
  fireEvent.click(screen.getByText('send'));
  expect(await screen.findByText('specific')).toBeVisible();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: '多模型评审 · 常驻', pressed: true })).toBeVisible();
});
it('progress expands per seat and cancels only by explicit action', () => {
  const run = reviewRun({phase: 'round1_running'});
  const view = render(<PeerReviewProgressBar run={run} onCancel={stop} />);
  fireEvent.click(screen.getByText(/第 1 轮独立初审中/));
  expect(screen.getByText(run.seats[0].spec.displayName)).toBeVisible();
  fireEvent.click(screen.getByText('取消'));
  view.unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it('routes idle stop only to review and never reviews a decision turn', () => {
  const activeExecutingRun = reviewRun({phase: 'round1_running'});
  expect(resolvePeerReviewStopAction({activeExecutingRun, isMainTurnBusy: false})).toBe('cancel_peer_review');
  expect(resolvePeerReviewStopAction({activeExecutingRun, isMainTurnBusy: true})).toBe('stop_main_turn');
  expect(evaluatePeerReviewSend({activeExecutingRun, armed:true, hasAttachments:false, isDecisionTurn:true}).kind).toBe('passthrough');
});

vi.mock('../team-templates/teamFolderPath', () => ({findAvailablePath: async () => '/new', resolveDefaultParentDir: async () => '/'}));
it('creates a persistent team with two reviewers without rendering their prompts', async () => {
  vi.mocked(provisionTeamFromTemplate).mockResolvedValue({teamAgentId: 'team'} as Awaited<ReturnType<typeof provisionTeamFromTemplate>>);
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '多模型评审', pressed: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  fireEvent.click(screen.getByRole('radio',{name:'新建顾问团队'}));
  expect(screen.getByTestId('peer-review-setup-card').closest('[data-floating-ui-portal]')).toBeTruthy();
  expect(screen.getByText('Claude 顾问').closest('.overflow-y-auto')).toBeTruthy();
  expect(screen.getByText('2 轮交叉互挑')).toBeVisible();
  expect(screen.getByText(/每次提问/)).toBeVisible();
  expect(screen.getAllByText('model')).toHaveLength(3);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByLabelText('Claude 顾问'));
  expect(screen.getByText(/每次提问 7 次/)).toBeVisible();
  fireEvent.click(screen.getByLabelText('Claude 顾问'));
  fireEvent.click(screen.getByText('创建顾问团队并开启'));
  await waitFor(() => expect(provisionTeamFromTemplate).toHaveBeenCalledOnce());
  expect(vi.mocked(provisionTeamFromTemplate).mock.calls[0][0].displayName).toBe('顾问团队-2');
  expect(vi.mocked(provisionTeamFromTemplate).mock.calls[0][0].members).toHaveLength(3);
});

it.each(['projects', 'agents', 'employees'])('handles malformed %s without crashing the chat', key => {
  const input = { projects: [{ id: 'team' }], agents: [], employees: [], [key]: {} };
  expect(resolveAdvisoryTeamCandidates(input as unknown as Parameters<typeof resolveAdvisoryTeamCandidates>[0])).toEqual([]);
});

it('keeps review armed through menu and configuration changes', async () => {
  const { container } = render(<Harness />);
  const trigger = screen.getByRole('button', { name: '多模型评审' });
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger.querySelector('.app-icon-scale')).toBeTruthy();
  fireEvent.click(trigger);
  await screen.findByTestId('peer-review-setup-card');
  fireEvent.click(await screen.findByText('关联并开启'));
  expect(screen.queryByTestId('peer-review-composer-bar')).toBeNull();
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getAllByRole('menuitem')[0].querySelector('.app-icon-sliders-horizontal')).toBeTruthy();
  expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual(['配置顾问团队','切换团队','关闭']);
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyDown(document, {key:'Escape'});
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.mouseDown(document.body);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText('配置顾问团队'));
  const drawer = await screen.findByTestId('peer-review-config-drawer');
  expect(container.contains(drawer)).toBe(false);
  expect(drawer.closest('.overflow-y-auto')).toBeTruthy();
  expect(drawer).not.toHaveTextContent('默认提示词');
  fireEvent.click(screen.getByText(/添加席位/));
  fireEvent.click(screen.getByRole('menuitem',{name:'Claude'}));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getAllByText('model')).toHaveLength(4);
  fireEvent.keyDown(document, {key:'Escape'});
  expect(trigger).toHaveFocus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText('关闭'));
  expect(trigger).toHaveAttribute('aria-pressed','false');
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('keeps vendor icons outside the narrow label and counts distinct overflow vendors', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team', pinned: true });
  const { result } = renderHook(() => useReviewComposer({
    sessionId: null, workspacePath: '/work', messages: [],
  }, send));
  await waitFor(() => expect(result.current.review.linkedCandidate).toBeTruthy());
  const review = result.current.review;
  const team = review.linkedCandidate!;
  const seats = ['gpt-4o','gpt-5','gemini','claude','deepseek'].map(modelId =>
    ({ ...seat(modelId, modelId).spec, modelId, providerId:"p" }));
  const linkedCandidate = { ...team, snapshot: { ...team.snapshot, seats } };
  const { rerender } = render(<PeerReviewToggle review={{ ...review, linkedCandidate }} />);
  const trigger = screen.getByRole('button', { name: '多模型评审 · 常驻' });
  expect(trigger.querySelector('.toolbar-label')).toHaveTextContent('多模型评审');
  expect(trigger.querySelector('.toolbar-label [data-vendor]')).toBeNull();
  expect([...trigger.querySelectorAll('[data-vendor]')].map(el => el.getAttribute('data-vendor')))
    .toEqual(['openai','gemini','claude']);
  expect(trigger).toHaveTextContent('+1');
  rerender(<PeerReviewToggle review={{ ...review, linkedCandidate: null }} />);
  expect(trigger.querySelector('.peer-review-seats')).toBeNull();
});

it('starts a launcher one-shot on the materialized owner even with local toggle off', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team' });
  const { result } = renderHook(() => useReviewComposer({
    sessionId: 'pending-tab', workspacePath: '/work', messages: [],
    materializeOwner: async () => ({ sessionId: 'created' }),
    tabApi: { apiGet: vi.fn(), apiPost: start },
  }, send));
  await waitFor(() => expect(result.current.review.linkedCandidate).toBeTruthy());
  expect(result.current.review.armed).toBe(false);
  await act(async () => {
    expect(await result.current.startReviewForPrompt('first', {
      launch: { teamId: 'team', roundMode: 'one_round' },
    })).toBe('started');
  });
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][1].request).toMatchObject({ callerSessionId: 'created', roundMode: 'one_round' });
  expect(send).not.toHaveBeenCalled();
});

it('blocks running reviews and renders the running indicator', () => {
  const { result } = renderHook(() => useReviewComposer({
    sessionId: null, workspacePath: '/work', messages: [],
  }, send));
  const review = { ...result.current.review, activeExecutingRun: reviewRun({ phase: 'round1_running' }) };
  render(<PeerReviewToggle review={review} />);
  const trigger = screen.getByRole('button', { name: '多模型评审 · 评审中' });
  expect(trigger).toBeDisabled();
  expect(trigger.closest('[data-state]')).toHaveAttribute('data-state', 'running');
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
});

it('matches the idle permission and plugin toolbar typography, spacing and icon size', () => {
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: '多模型评审', pressed: false });
  expect(trigger).toHaveClass('h-[30px]', 'items-center', 'gap-1.5', 'px-2', 'text-sm', 'font-medium', 'text-[var(--ink-muted)]');
  expect(trigger.querySelector('svg')).toHaveClass('h-4', 'w-4', 'shrink-0');
  expect(trigger.querySelector('.toolbar-label')).toHaveTextContent('多模型评审');
});

it('selects additional moderators explicitly and sends only checked legacy reviewers', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', {name:'多模型评审'}));
  const team = await screen.findByLabelText('团队');
  const card = screen.getByTestId('peer-review-setup-card');
  expect(card.querySelector('header')).toHaveTextContent('顾问团队');
  expect(screen.queryByText('团队')).toBeNull();
  fireEvent.keyDown(team,{key:'ArrowDown'});
  fireEvent.keyDown(screen.getByRole('menuitem'),{key:'Escape'});
  expect(team).toHaveFocus();
  expect(card).toBeVisible();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  expect(screen.getByText(/每次提问 5 次/)).toBeVisible();
  const box = screen.getByLabelText('Advisor');
  box.focus();
  fireEvent.click(box);
  expect(box).toHaveFocus();
  expect(screen.getByText('至少选择 2 个可用席位')).toBeVisible();
  expect(screen.getByText('关联并开启')).toBeDisabled();
  fireEvent.click(screen.getByText(/其他成员/));
  const other = screen.getByLabelText('圆桌主持专员');
  expect(other).not.toBeChecked();
  fireEvent.click(other);
  fireEvent.keyDown(screen.getAllByRole('radio',{checked:true})[1],{key:'ArrowLeft'});
  expect(screen.getAllByRole('radio',{checked:true})[1]).toHaveTextContent('1 轮');
  expect(screen.getByText(/每次提问 3 次/)).toBeVisible();
  fireEvent.click(screen.getByText('关联并开启'));
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  const request = start.mock.calls[0][1].request;
  expect(request.selectedSeatEmployeeIds).toEqual(['2','3']);
  expect(request.seats.map((s:{employeeId:string}) => s.employeeId)).toEqual(['2','3']);
});

it('saves the overlay selection independently of another team', async () => {
  updatePeerReviewPreferences({linkedTeamId:'team', pinned:true, seatsByTeam:{other:['x','y']}});
  render(<Harness/>);
  const trigger = screen.getByRole('button',{name:/常驻/});
  await waitFor(() => expect(trigger.querySelector('.peer-review-seats')).toBeTruthy());
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText('配置顾问团队'));
  const drawer = await screen.findByTestId('peer-review-config-drawer');
  expect(drawer.querySelector('header')).toHaveTextContent('顾问团队');
  expect(screen.getByLabelText('Advisor 思考')).toBeVisible();
  fireEvent.click(screen.getByText(/其他成员/));
  fireEvent.click(screen.getByLabelText('圆桌主持专员'));
  fireEvent.click(screen.getByText('保存'));
  await waitFor(() => expect(drawer).not.toBeInTheDocument());
  expect(JSON.parse(localStorage.getItem('agenteam.peerReview.preferences.v1')!).seatsByTeam)
    .toEqual({other:['x','y'],team:['1','2','3']});
});

it('keeps the conversation header outside the review overlay', async () => {
  updatePeerReviewPreferences({linkedTeamId:'team', pinned:true});
  const {container} = render(<main data-chat-conversation><header data-chat-header/><Harness/></main>);
  vi.spyOn(container.querySelector('main')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(240,44,1200,856));
  vi.spyOn(container.querySelector('header')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(240,44,1200,48));
  const trigger = screen.getByRole('button',{name:/常驻/});
  await waitFor(() => expect(trigger.querySelector('.peer-review-seats')).toBeTruthy());
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText('配置顾问团队'));
  const drawer = await screen.findByTestId('peer-review-config-drawer');
  expect(drawer.parentElement).toHaveStyle({top:'92px',height:'808px',left:'240px',width:'1200px'});
});

it('clears legacy pin on Close and reopens as a one-shot', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team', pinned: true });
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: /常驻/ });
  await waitFor(() => expect(trigger.querySelector('.peer-review-seats')).toBeTruthy());
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: '关闭' }));
  expect(trigger).toHaveAttribute('aria-pressed', 'false');
  expect(JSON.parse(localStorage.getItem('agenteam.peerReview.preferences.v1')!).pinned).toBe(false);
  fireEvent.click(trigger);
  expect(trigger).toHaveAccessibleName('多模型评审 · 本轮');
});

it('rejects a stale two-seat snapshot that resolves to just one reviewer', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team' });
  const { result } = renderHook(() => useReviewComposer({
    sessionId: null, workspacePath: '/work', messages: [],
  }, send));
  await waitFor(() => expect(result.current.review.linkedCandidate).toBeTruthy());
  const team = result.current.review.linkedCandidate!;
  await expect(snapshotReviewTeam({
    ...team, employees: team.employees.filter(e => e.id !== '2'),
  })).rejects.toThrow();
});

it('filters by active project template even with misleading team names', () => {
  const projects = [{}, {templateId:'atmer'}, {templateId:'project-execution'}, {hidden:true},
    {internal:true}, {automationTaskAgent:true}, {archivedAt:'then'}].map((fields,i) =>
    ({templateId:'advisory-team', name:'顾问团队', id:String(i), path:'/'+i, ...fields}));
  const employees = projects.map(p => ({teamAgentId:p.id, id:p.id, name:'Reviewer',
    defaultTarget:{runtime:'builtin', providerId:'p', model:'m'}}));
  expect(resolveAdvisoryTeamCandidates({projects, employees, agents:[]} as never).map(c=>c.projectId)).toEqual(['0']);
});


async function setupCard() {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button',{name:'多模型评审'}));
  return screen.findByTestId('peer-review-setup-card');
}
it('never exposes ordinary teams or native legacy controls',async()=>{
  projects=['AgenTeam','KY','管家团队','EENT'].map(name=>({...old,id:name,name,displayName:name}));
  const card=await setupCard();
  expect(card.querySelector('details,input[type=radio]')).toBeNull();
  expect(card).not.toHaveTextContent(/AgenTeam|KY|管家团队|EENT/);
  fireEvent.click(screen.getByRole('radio',{name:'新建顾问团队'}));
  expect(card.querySelector('details,input[type=radio]')).toBeNull();
});
it('distinguishes template and adapted candidates even without employees',()=>{
  const candidates=resolveAdvisoryTeamCandidates({projects:[main,{...old,peerReviewReadOnlyAdapted:true}],employees:[],agents:[]} as never);
  expect(candidates.map(c=>[c.teamId,c.isAdvisoryTemplate])).toEqual([['team',true],['old',false]]);
});
it('shows only eligible teams with their actual qualification',async()=>{
  projects=[main,{...old,peerReviewReadOnlyAdapted:true},{...old,id:'other',displayName:'KY'}];
  const card=await setupCard();
  fireEvent.click(screen.getByLabelText('团队'));
  expect(screen.getAllByRole('menuitem').map(el=>el.textContent)).toEqual(['顾问团队顾问团队模板','顾问团队B只读评审已启用']);
  expect(card).not.toHaveTextContent('KY');
  const items = screen.getAllByRole('menuitem');
  expect(items[0].querySelector('span.ck > svg')).toHaveClass('size-3.5');
  expect(items[1].querySelector('.ck')).toBeNull();
  fireEvent.click(items[1]);
  fireEvent.click(screen.getByLabelText('团队'));
  const switched = screen.getAllByRole('menuitem');
  expect(switched[0].querySelector('.ck')).toBeNull();
  expect(switched[1].querySelector('span.ck > svg')).toHaveClass('size-3.5');
});
it('offers creation when no teams exist',async()=>{
  projects=[];
  const card=await setupCard();
  expect(screen.getByRole('radio',{name:'关联已有顾问团队',checked:true})).toBeVisible();
  expect(card).toHaveTextContent('暂无可关联的团队');
  expect(card).not.toHaveTextContent('从其他团队');
  fireEvent.click(screen.getByRole('button',{name:'新建顾问团队'}));
  expect(screen.getByText('创建顾问团队并开启')).toBeVisible();
});
it('keeps a shortage visible and opens independent configuration',async()=>{
  short=true;
  const card=await setupCard();
  expect(await screen.findByText('模型不可用')).toBeVisible();
  expect(card).toHaveTextContent('至少需 2 席方可开启评审');
  expect(screen.getByLabelText('Gemini')).toBeDisabled();
  expect(card).toHaveTextContent('至少选择 2 个可用席位');
  expect(screen.getByText('关联并开启')).toBeDisabled();
  fireEvent.click(screen.getByText('配置顾问团队'));
  const drawer=await screen.findByTestId('peer-review-config-drawer');
  expect(drawer.querySelector('header .sg,.pr-team-btn')).toBeNull();
  expect(drawer.querySelector('header .pr-lead-tag')).toHaveTextContent('顾问团队');
});
it('shows disabled pickers on unchecked seats and counts only usable selections', async () => {
  short = true;
  await setupCard();
  fireEvent.click(screen.getByText('配置顾问团队'));
  const drawer = await screen.findByTestId('peer-review-config-drawer');
  const box = screen.getByLabelText('Gemini');
  const model = box.closest('.sr')?.querySelector<HTMLButtonElement>('.pr-pickers button');
  expect(box).not.toBeChecked();
  expect(model).toBeDisabled();
  expect(screen.getByLabelText('Gemini 思考')).toBeDisabled();
  fireEvent.click(box);
  expect(model).toBeEnabled();
  expect(drawer).toHaveTextContent('至少选择 2 个可用席位');
  expect(screen.getByText('保存')).toBeDisabled();
  fireEvent.click(model!);
  expect(drawer).not.toHaveTextContent('至少选择 2 个可用席位');
  expect(screen.getByText('保存')).toBeEnabled();
});

it('does not arm or launch a pinned shortage',async()=>{
  short=true;
  updatePeerReviewPreferences({linkedTeamId:'team',pinned:true});
  const {result}=renderHook(()=>useReviewComposer({sessionId:'test',workspacePath:'/work',messages:[],tabApi:{apiGet:vi.fn(),apiPost:start}},send));
  await waitFor(()=>expect(result.current.review.candidates[0]?.employees.length).toBe(4));
  expect(result.current.review.armed).toBe(false);
  await act(async()=>{await result.current.startReviewForPrompt('q',{launch:{teamId:'team',roundMode:'one_round'}})});
  expect(start).not.toHaveBeenCalled();
});
it('does not publish a failed link',async()=>{
  const card=await setupCard();
  vi.spyOn(Storage.prototype,'setItem').mockImplementationOnce(()=>{throw Error('quota')});
  fireEvent.click(await screen.findByText('关联并开启'));
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(card).toBeVisible();
  expect(getPeerReviewPreferences().linkedTeamId).toBeNull();
});
it.each([false,true])('adapts only by explicit choice and retries storage alone (failure %s)',async fail=>{
  projects=[old];
  patchProject.mockImplementationOnce(async()=>{projects=[{...old,peerReviewReadOnlyAdapted:true}]});
  const card=await setupCard();
  expect(card).toHaveTextContent('暂无已启用的顾问团队');
  fireEvent.click(screen.getByText('从其他团队启用只读评审'));
  expect(screen.queryByRole('option',{selected:true})).toBeNull();
  for(const value of ['智囊','顾问',' ALPHA ']){
    fireEvent.change(screen.getByRole('textbox'),{target:{value}});
    expect(screen.getByRole('option')).toHaveTextContent('顾问团队B');
  }
  fireEvent.click(screen.getByRole('option'));
  expect(patchProject).not.toHaveBeenCalled();
  expect(screen.getByText('仅启用只读评审，保留原团队配置')).toBeVisible();
  const quota=()=>{throw Error('quota')};
  if(fail) vi.spyOn(Storage.prototype,'setItem').mockImplementationOnce(quota).mockImplementationOnce(quota);
  fireEvent.click(screen.getByText('启用只读评审并关联'));
  if(fail){
    expect(await screen.findByText('已启用只读评审，关联未完成，请重试关联')).toBeVisible();
    expect(screen.getByText('只读评审已启用')).toBeVisible();
    fireEvent.click(screen.getByText('重试关联'));
    await waitFor(()=>expect(screen.getByText('重试关联')).toBeEnabled());
    fireEvent.click(screen.getByText('重试关联'));
  }
  await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('button',{pressed:true})).toBeVisible();
  expect(patchProject.mock.calls).toEqual([['old',{peerReviewReadOnlyAdapted:true}]]);
  expect(start).not.toHaveBeenCalled();
});

it('only searches active ordinary teams, with both aliases and no sorting',()=>{
 const rows=[old,main,{...old,id:'hidden',hidden:true},{...old,id:'adapted',peerReviewReadOnlyAdapted:true}];
 expect(otherReviewTeams(rows as never,' alpha ')).toEqual([old]);
 expect(otherReviewTeams(rows as never,'顾问')).toEqual([old]);
});
it('requires resolved builtin model and provider and reports failed persistence',()=>{
 expect(usableSeat({runtime:'builtin',providerId:null,modelId:'m'})).toBe(false);
 expect(usableSeat({runtime:'builtin',providerId:'p',modelId:' '})).toBe(false);
 expect(usableSeat({runtime:'codex',providerId:null,modelId:null})).toBe(true);
 vi.spyOn(Storage.prototype,'setItem').mockImplementationOnce(()=>{throw Error('quota')});
 expect(persistPeerReviewPreferences({linkedTeamId:'old'})).toBe(false);
 expect(getPeerReviewPreferences().linkedTeamId).toBeNull();
});
it.each(['create','configure'])('does not repeat %s when retrying a failed preference write',async mode=>{
 const saveSeats=vi.spyOn(seatService,'saveReviewSeats').mockResolvedValue(['1','2']);
 vi.mocked(provisionTeamFromTemplate).mockResolvedValue({teamAgentId:'team'} as never);
 await setupCard();
 if(mode==='create'){
   fireEvent.keyDown(screen.getByRole('radio',{name:'关联已有顾问团队'}),{key:'ArrowRight'});
   expect(screen.getByRole('radio',{name:'新建顾问团队',checked:true})).toHaveFocus();
 }else{
   fireEvent.click(screen.getByText('关联并开启'));
   fireEvent.click(screen.getByRole('button',{pressed:true}));
   fireEvent.click(screen.getByText('配置顾问团队'));
   await screen.findByTestId('peer-review-config-drawer');
 }
 vi.spyOn(Storage.prototype,'setItem').mockImplementationOnce(()=>{throw Error('quota')});
 fireEvent.click(screen.getByText(mode==='create'?'创建顾问团队并开启':'保存'));
 expect(await screen.findByRole('alert')).toHaveTextContent('关联保存失败');
 fireEvent.click(screen.getByText('重试关联'));
 await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
 expect(mode==='create'?provisionTeamFromTemplate:saveSeats).toHaveBeenCalledOnce();
 expect(start).not.toHaveBeenCalled();
});

async function armedHook() {
  updatePeerReviewPreferences({linkedTeamId:'team', pinned:true});
  const hook = renderHook(({sessionId,count,signature}) => useReviewComposer({sessionId, attachmentSignature:signature, workspacePath:'/work',
    messages:Array.from({length:count}, () => ({role:'user' as const, content:'message'})),
    tabApi:{apiGet:vi.fn(), apiPost:start}},send), {initialProps:{sessionId:'a',count:0,signature:'one' as string | undefined}});
  await waitFor(()=>expect(hook.result.current.review.linkedCandidate).toBeTruthy());
  return hook;
}
it('allows a materialized image for review', () => {
  expect(evaluatePeerReviewSend({armed:true, activeExecutingRun:null, hasAttachments:true, images:[{id:'i', file:new File(['hi'],'test.png',{type:'image/png'}), preview:'data:image/png;base64,aGk='}]}).kind).toBe('start_review');
});
it.each(['off','session','message','drawer'])('clears attachment alert on %s', async action => {
  const {result,rerender} = await armedHook();
  await act(async()=>{await result.current.startReviewForPrompt('q',{hasAttachments:true});});
  const view = render(result.current.panel);
  expect(screen.getByRole('alert')).toHaveTextContent('请检查附件类型');
  if(action==='off') act(()=>result.current.review.setArmed(false));
  else if(action==='drawer') act(()=>result.current.review.openDrawer());
  else rerender({signature:'one',sessionId:action==='session'?'b':'a',count:action==='message'?1:0});
  view.rerender(result.current.panel);
  expect(screen.queryByRole('alert')).toBeNull();
});
it.each(['start','cancel','resume'])('ignores a late %s failure from another session', async action => {
  const {result,rerender} = await armedHook();
  const pending = Promise.withResolvers<never>();
  start.mockReturnValueOnce(pending.promise);
  const review = result.current.review;
  let request!: Promise<unknown>;
  act(() => {
    request = action === 'start' ? review.startReviewForPrompt('q')
      : action === 'cancel' ? review.cancelRun('run') : review.resumeRun('run', 'continue_synthesis');
  });
  await waitFor(()=>expect(start).toHaveBeenCalled());
  rerender({sessionId:'b',count:0,signature:'one'});
  await act(async()=>{pending.reject(new Error('late')); await request;});
  render(result.current.panel);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['projects', 'employees', ''])('preserves stored links and disarms confirmed invalid teams (failure: %s)', async failure => {
  loadFailure = failure;
  updatePeerReviewPreferences({linkedTeamId:'old', pinned:true});
  const {result} = renderHook(() => useReviewComposer({
    sessionId:'s', workspacePath:'/work', messages:[], tabApi:{apiGet:vi.fn(), apiPost:start},
  },send));
  await waitFor(()=>expect(result.current.review.ready).toBe(true));
  expect(getPeerReviewPreferences().linkedTeamId).toBe('old');
  expect(result.current.review.armed).toBe(Boolean(failure));
});

it.each(['', 'two'])('clears only the attachment alert on signature change to %s', async signature => {
  const {result,rerender} = await armedHook();
  await act(async()=>{await result.current.startReviewForPrompt('q',{hasAttachments:true});});
  const view = render(result.current.panel);
  expect(screen.getByRole('alert')).toBeTruthy();
  rerender({sessionId:'a',count:0,signature});
  view.rerender(result.current.panel);
  expect(screen.queryByRole('alert')).toBeNull();
});
it('reuses the key after lost start response, with only a snapshot on start', async () => {
  const {result} = await armedHook();
  const images = [{id:'one', file:new File(['hi'],'test.png',{type:'image/png'}), preview:'data:image/png;base64,aGk='}];
  const ref = {inputSnapshotId:'frozen',inputSnapshotDigest:'digest'};
  start.mockResolvedValueOnce(ref).mockRejectedValueOnce(new Error('timeout'));
  await act(async()=>{
    expect(await result.current.startReviewForPrompt('',{images})).toBe('rejected');
    expect(await result.current.startReviewForPrompt('',{images})).toBe('started');
  });
  expect(start.mock.calls[0][1].images[0].data).toBe('aGk=');
  expect(start.mock.calls[1][1].request.inputSnapshotId).toBe('frozen');
  expect(JSON.stringify(start.mock.calls[1][1])).not.toContain('aGk=');
  expect(start.mock.calls[2][1].request.idempotencyKey).toBe(start.mock.calls[1][1].request.idempotencyKey);
});

it('ignores a late image error after replacement within the same session', async () => {
  const {result,rerender} = await armedHook();
  const pending = Promise.withResolvers<never>();
  start.mockReturnValueOnce(pending.promise);
  let promise!: Promise<unknown>;
  act(() => { promise = result.current.startReviewForPrompt('@photo.png'); });
  await waitFor(() => expect(start).toHaveBeenCalled());
  rerender({sessionId:'a',count:0,signature:'replacement'});
  await act(async () => {
    pending.reject(Object.assign(new Error('expired'), {errorCode: 'review_input'}));
    await promise;
  });
  render(result.current.panel);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['failed', 'interrupted'] as const)('localizes peer review activity errors (%s)', status => {
  const errorMessage = 'Peer review r1 exceeded inactivity_timeout';
  const run = reviewRun({ phase: 'round1_running', seats: [
    seat('one', 'One', { r1: attempt({ status, errorMessage, errorCode: 'inactivity_timeout' }) }),
    seat('two', 'Two', { r1: attempt({ errorMessage: 'stale exception' }) }),
  ], synthesis: attempt({ status, errorCode: 'seat_draft_unreadable' }) });
  const { container } = render(<PeerReviewProgressBar run={run} onCancel={stop} />);
  fireEvent.click(screen.getByText(/第 1 轮独立初审中/));
  expect.soft(container.innerHTML).not.toContain('exceeded inactivity_timeout');
  expect.soft(container.innerHTML).not.toContain('stale exception');
  expect.soft(container.textContent).toContain('长时间无响应，已超时');
  expect(container.textContent).toContain('未能读取席位评审稿件');
});
