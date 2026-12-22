import { afterEach, describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { readFile } from 'node:fs/promises';
import type { Account, ResetCredit, ResetCredits } from '../src/models';

const windows: Window[] = [];
const futureExpiry = Date.UTC(2099, 0, 2, 12) / 1000;
const credit = (id: string, extra: Partial<ResetCredit> = {}): ResetCredit => ({ id, resetType: 'codex_rate_limits', status: 'available', expiresAt: futureExpiry, title: id, ...extra });
const account = (id: string, resets?: ResetCredits, extra: Partial<Account> = {}): Account => ({ id, accountId: `official-${id}`, email: `${id}@example.invalid`, enabled: true, resetCredits: resets, ...extra });
const snapshot = (credits: ResetCredit[], availableCount = credits.length): ResetCredits => ({ availableCount, credits, checkedAt: Date.now() });

afterEach(async () => { for (const window of windows.splice(0)) { await window.happyDOM.abort(); window.close(); } });

async function setup() {
  const window = new Window(); windows.push(window);
  const messages: Record<string, unknown>[] = [];
  const ids = ['notice', 'count', 'queue-path', 'current-email', 'current-plan', 'current-subscription', 'current-order', 'current-quota', 'updated', 'accounts', 'antigravity-accounts'];
  const settings = ['autoSwitchEnabled', 'autoResumeEnabled', 'hourlyThreshold', 'weeklyThreshold', 'refreshMinutes', 'currentRefreshSeconds'];
  window.document.body.innerHTML = ids.map(id => `<div id="${id}"></div>`).join('') + ['import', 'export', 'refresh', 'refresh-login', 'recover', 'antigravity-capture', 'antigravity-add', 'antigravity-refresh'].map(id => `<button id="${id}"></button>`).join('') + settings.map(id => `<input id="${id}">`).join('');
  Object.assign(window, { acquireVsCodeApi: () => ({ postMessage: (message: Record<string, unknown>) => messages.push(message) }) });
  window.eval(await readFile('media/panel.js', 'utf8'));
  const deliver = (accounts: Account[], activeId = 'active', message = '就绪') => window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'state', accounts, activeId, settings: {}, pending: 0, message } }));
  const card = (id: string) => Array.from(window.document.querySelectorAll('article.account')).find(node => node.querySelector('h3')?.textContent === `${id}@example.invalid`)!;
  const button = (node: Element, text: string) => Array.from(node.querySelectorAll('button')).find(item => item.textContent === text) as HTMLButtonElement | undefined;
  return { window, messages, deliver, card, button };
}

describe('manual reset card account UI', () => {
  it('offers an explicit force switch while retaining the normal switch message', async () => {
    const {messages,deliver,card,button}=await setup();
    deliver([account('active'),account('other'),account('disabled',undefined,{enabled:false})]);
    expect(button(card('active'),'强制切换')).toBeUndefined();
    expect(button(card('disabled'),'强制切换')?.disabled).toBe(true);
    const force=button(card('other'),'强制切换');expect(force).toBeDefined();
    force!.click();force!.click();
    expect(messages.filter(message=>message.type==='switch')).toEqual([{type:'switch',id:'other',force:true}]);
    expect(button(card('other'),'切换账号 →')?.disabled).toBe(true);
  });
  it('defaults expiration automation off per account, independently of rotation participation', async () => {
    const { deliver, card, messages } = await setup();
    deliver([
      account('default', snapshot([], 0)),
      account('opted-in', snapshot([], 0), { enabled: false, autoResetBeforeExpiry: true }),
    ]);
    const toggle = (id: string) => card(id).querySelector('.reset-auto input') as HTMLInputElement | null;
    expect(toggle('default')).not.toBeNull();
    expect(toggle('default')?.checked).toBe(false);
    expect(toggle('opted-in')?.checked).toBe(true);
    expect((card('opted-in').querySelector('.participation input') as HTMLInputElement).checked).toBe(false);
    expect(card('default').textContent).toContain('到期前 1 小时自动使用');
    expect(card('default').textContent).toContain('VS Code');
    expect(card('default').textContent).toContain('最早到期');
    expect(messages.some(message => message.type === 'auto_reset' || message.type === 'use_reset')).toBe(false);
  });

  it('sends one account-specific automation change and waits for confirmed state before reenabling', async () => {
    const { deliver, card, messages } = await setup();
    const saved = [account('active', snapshot([], 0)), account('other', snapshot([], 0), { enabled: false })];
    deliver(saved);
    const first = card('other').querySelector('.reset-auto input') as HTMLInputElement;
    expect(first).not.toBeNull();first.click();first.click();
    expect(messages.filter(message => message.type === 'auto_reset')).toEqual([{ type: 'auto_reset', id: 'other', enabled: true }]);
    expect(first.disabled).toBe(true);
    expect(messages.some(message => message.type === 'use_reset' || message.type === 'enable' || message.type === 'switch')).toBe(false);
    deliver(saved);
    const cancelled = card('other').querySelector('.reset-auto input') as HTMLInputElement;
    expect(cancelled.checked).toBe(false);expect(cancelled.disabled).toBe(false);
    deliver([saved[0]!, { ...saved[1]!, autoResetBeforeExpiry: true }]);
    const enabled = card('other').querySelector('.reset-auto input') as HTMLInputElement;enabled.click();
    expect(messages.at(-1)).toEqual({ type: 'auto_reset', id: 'other', enabled: false });
  });

  it('shows the last automatic check in Beijing time and renders result messages as text', async () => {
    const { deliver, card, window } = await setup();
    deliver([
      account('checked', snapshot([], 0), { autoResetCheckedAt: Date.UTC(2099, 0, 2, 12), autoResetMessage: '<img src=x onerror=bad()>官方暂不允许使用' }),
      account('unseen', snapshot([], 0)),
    ]);
    expect(card('checked').textContent).toContain('最近自动检查');
    expect(card('checked').textContent).toContain('2099');
    expect(card('checked').textContent).toContain('20:00');
    expect(card('checked').textContent).toContain('北京时间');
    expect(card('checked').textContent).toContain('<img src=x onerror=bad()>官方暂不允许使用');
    expect(card('unseen').textContent).toContain('尚未自动检查');
    expect(window.document.querySelector('img')).toBeNull();
  });

  it('shows each account count and per-card expiration, retaining unknown and incomplete details', async () => {
    const { window, deliver, card, button, messages } = await setup();
    deliver([
      account('known', snapshot([credit('活动赠送'), credit('长期卡', { expiresAt: null })], 3), { enabled: false, quota: { hourly: 67, weekly: 73, hourlyReset: Date.UTC(2099, 0, 2, 20) / 1000, weeklyReset: Date.UTC(2099, 6, 2, 20) / 1000, checkedAt: Date.UTC(2099, 0, 2, 12) } }),
      account('unknown', undefined, { resetCreditsError: '本次查询失败' }),
      account('zero', snapshot([], 0)),
    ], 'known');
    expect(card('known').textContent).toContain('可用 3 张');
    expect(card('known').querySelector('.quota')?.textContent).toContain('1/3 04:00（北京时间）');
    expect(card('known').querySelectorAll('.quota')[1]?.textContent).toContain('7/3 04:00（北京时间）');
    expect(window.document.querySelector('#current-quota')?.textContent).toContain('1/3 04:00（北京时间）');
    expect(window.document.querySelector('#current-quota')?.textContent).toContain('7/3 04:00（北京时间）');
    expect(window.document.querySelector('#updated')?.textContent).toContain('1/2 20:00（北京时间）');
    expect(card('known').textContent).toContain('2099');
    expect(card('known').textContent).toContain('20:00');
    expect(card('known').textContent).toContain('北京时间');
    expect(card('known').textContent).toContain('无到期日');
    expect(card('known').textContent).toContain('明细可能未全部提供');
    expect(card('unknown').textContent).toContain('数量未知');
    expect(card('unknown').textContent).toContain('本次查询失败');
    expect(card('unknown').textContent).not.toContain('可用 0 张');
    expect(card('zero').textContent).toContain('可用 0 张');
    expect(card('known').classList.contains('disabled')).toBe(true);
    button(card('unknown'), '查询重置卡')!.click();
    expect(messages.at(-1)).toEqual({ type: 'refresh_resets', id: 'unknown' });
    expect(window.document.querySelector('img')).toBeNull();
  });

  it('binds use to the selected inactive account and card and ignores a double click', async () => {
    const { messages, deliver, card, button } = await setup();
    const saved = [account('active', snapshot([credit('active-card')])), account('other', snapshot([credit('other-card')]), { enabled: false })];
    deliver(saved);
    const use = button(card('other'), '使用这张重置卡')!;
    expect(use).toBeDefined(); expect(use.disabled).toBe(false);
    use.click(); use.click();
    expect(messages.filter(item => item.type === 'use_reset')).toEqual([{ type: 'use_reset', id: 'other', creditId: 'other-card' }]);
    expect(use.disabled).toBe(true);
    expect(use.textContent).toContain('正在核对卡片');
    expect(messages.some(item => item.type === 'switch')).toBe(false);
    deliver(saved);
    expect(button(card('other'), '使用这张重置卡')?.disabled).toBe(false);
  });

  it('shows the official manual outcome inside its account even when a recovery notice is present', async () => {
    const { deliver, card, window } = await setup();
    deliver([
      account('active', snapshot([credit('untouched')])),
      account('other', snapshot([credit('not-consumed')]), { resetAttempts: [{ creditId: 'not-consumed', requestId: 'manual-request', state: 'finished', startedAt: Date.now(), automatic: false, outcome: 'nothing_to_reset' }] }),
    ], 'active', '恢复任务失败，请核实');
    expect(window.document.querySelector('#notice')?.textContent).toContain('恢复任务失败');
    expect(card('other').textContent).toContain('官方本次未执行重置');
    expect(card('other').textContent).toContain('未消耗重置卡');
    expect(card('active').textContent).not.toContain('官方本次未执行重置');
  });

  it('never offers use for expired, used, unsupported or expiration-unknown cards', async () => {
    const { deliver, card, button } = await setup();
    deliver([account('blocked', snapshot([
      credit('已到期', { expiresAt: 1 }),
      credit('已用过', { status: 'redeemed' }),
      credit('处理中卡', { status: 'redeeming' }),
      credit('其它类型', { resetType: 'other_limit' }),
      credit('到期未知', { expiresAt: undefined }),
      credit('无效到期', { expiresAt: 1e99 }),
    ]))]);
    expect(button(card('blocked'), '使用这张重置卡')).toBeUndefined();
    expect(card('blocked').textContent).toContain('已过期');
    expect(card('blocked').textContent).toContain('已使用');
    expect(card('blocked').textContent).toContain('处理中');
    expect(card('blocked').textContent).toContain('到期时间未提供');
  });

  it('keeps a clearly redeemed card unavailable even if the card snapshot is stale', async () => {
    const { deliver, card, button } = await setup();
    deliver([account('used', snapshot([credit('already-used')]), { resetAttempts: [{ creditId: 'already-used', requestId: 'finished-request', state: 'finished', startedAt: Date.now(), outcome: 'reset' }] })]);
    expect(card('used').textContent).toContain('已使用');
    expect(button(card('used'), '使用这张重置卡')).toBeUndefined();
  });

  it('detects missing available details even when used rows make the total row count match', async () => {
    const { deliver, card } = await setup();
    deliver([account('incomplete', snapshot([credit('one-available'), credit('used-row', { status: 'redeemed' })], 2))]);
    expect(card('incomplete').textContent).toContain('可用 2 张');
    expect(card('incomplete').textContent).toContain('明细可能未全部提供');
  });

  it('never reopens a card whose redemption was already observed by a read-only refresh', async () => {
    const { deliver, card, button } = await setup();
    deliver([account('observed', snapshot([credit('observed-card')]), { resetAttempts: [{ creditId: 'observed-card', requestId: 'observed-request', state: 'finished', startedAt: Date.now(), observedRedeemed: true }] })]);
    expect(card('observed').textContent).toContain('已使用');
    expect(button(card('observed'), '使用这张重置卡')).toBeUndefined();
  });

  it.each(['pending', 'unknown'] as const)('blocks this account during an %s attempt and leaves other accounts usable', async state => {
    const { deliver, card, button } = await setup();
    deliver([
      account('blocked', snapshot([credit('first'), credit('second')]), { resetAttempts: [{ creditId: 'first', requestId: 'test-request', state, startedAt: Date.now() }] }),
      account('other', snapshot([credit('other-card')])),
    ]);
    expect(button(card('blocked'), '使用这张重置卡')).toBeUndefined();
    expect(card('blocked').textContent).toContain(state === 'pending' ? '正在处理' : '结果待核实');
    expect(button(card('blocked'), '查询重置卡')?.disabled).toBe(false);
    expect(button(card('other'), '使用这张重置卡')?.disabled).toBe(false);
  });

  it('renders official strings as text and keeps existing sorting and switching messages intact', async () => {
    const { window, messages, deliver, card, button } = await setup();
    deliver([account('active', snapshot([credit('unsafe', { title: '<img src=x onerror=bad()>', status: '<script>bad()</script>' }), credit('unknown-status', { status: 'constructor' })])), account('other', snapshot([], 0))]);
    expect(card('active').textContent).toContain('<img src=x onerror=bad()>');
    expect(window.document.querySelector('img,script')).toBeNull();
    expect(card('active').textContent).toContain('状态：constructor');
    const up = Array.from(card('other').querySelectorAll('button')).find(node => node.getAttribute('aria-label') === '上移账号 2') as HTMLButtonElement;
    up.click(); expect(messages.at(-1)).toEqual({ type: 'move', id: 'other', position: 0 });
    button(card('other'), '切换账号 →')!.click(); expect(messages.at(-1)).toEqual({ type: 'switch', id: 'other' });
  });
});

it("requests deletion only for the selected provider and account, even on double click", async () => {
  const {window, messages, button, card} = await setup();
  const state = {type: "state", settings: {}, accounts: [account("codex", undefined, {enabled: false})],
    antigravity: {accounts: [account("gemini"), account("pending")], pendingId: "pending"}};
  window.dispatchEvent(new window.MessageEvent("message", {data: state}));
  const remove = button(card("gemini"), "删除账号")!;
  remove.click(); remove.click();
  button(card("codex"), "删除账号")!.click();
  expect(button(card("pending"), "删除账号")?.disabled).toBe(true);
  expect(messages.slice(1)).toEqual([{type: "antigravity_delete", id: "gemini"}, {type: "delete", id: "codex"}]);
  window.dispatchEvent(new window.MessageEvent("message", {data: state}));
  expect(button(card("gemini"), "删除账号")?.disabled).toBe(false);
});

it("sends distinct Antigravity capture, add and account-specific switch actions", async () => {
  const {window,messages,deliver} = await setup();
  deliver([]);
  const state = {type:"state",accounts:[],settings:{},pending:0,message:"就绪",antigravity:{
    accounts:[{id:"fixture-a",email:"one@example.invalid"},{id:"fixture-b",email:"two@example.invalid"}],currentId:"fixture-a",
  }};
  window.dispatchEvent(new window.MessageEvent("message",{data:state}));
  (window.document.getElementById("antigravity-capture") as HTMLButtonElement).click();
  (window.document.getElementById("antigravity-add") as HTMLButtonElement).click();
  const buttons=Array.from(window.document.querySelectorAll(".antigravity-switch")) as HTMLButtonElement[];
  expect(buttons[0].disabled).toBe(true);
  buttons[1].click(); buttons[1].click();
  expect(messages.filter(message => String(message.type).startsWith("antigravity_"))).toEqual([
    {type:"antigravity_capture"},{type:"antigravity_add"},{type:"antigravity_switch",id:"fixture-b"},
  ]);
});

it("shows Codex billing and Antigravity quotas without Antigravity billing controls", async () => {
  const {window, messages, card} = await setup();
  const end = Date.UTC(2099, 0, 2, 12);
  const accounts = [account("active", undefined, {subscription: {periodEnd: end, willRenew: false, checkedAt: end}}),
    account("other", undefined, {subscription: {periodEnd: end, unavailable: true, checkedAt: end}})];
  const antigravity = {currentId: "current", accounts: [
    {id: "current", email: "current@example.invalid", plan: "Pro", subscriptionDate: "2099-01-02",
      quota: {checkedAt: end, groups: [{name: "Gemini Models", buckets: [{label: "五小时", remaining: 0, resetAt: end / 1000}]}]}},
    {id: "backup", email: "backup@example.invalid", quotaUnavailable: true,
      quota: {checkedAt: end, groups: [{name: "Claude and GPT models", buckets: [{label: "每周", remaining: 75}]}]}},
  ]};
  window.dispatchEvent(new window.MessageEvent("message", {data: {type: "state", activeId: "active", accounts, antigravity, settings: {}}}));
  expect(window.document.getElementById("current-subscription")?.textContent).toContain("不自动续费");
  expect(card("active").querySelector(".subscription")?.textContent).toContain("2099");
  expect(card("other").querySelector(".subscription")?.textContent).toContain("上次查到");
  expect(card("current").querySelector(".plan-badge")?.textContent).toBe("Pro");
  expect(card("current").querySelector(".subscription")).toBeNull();
  expect(card("backup").querySelector(".subscription")).toBeNull();
  expect(card("current").querySelectorAll(".actions button")).toHaveLength(1);
  expect(card("current").querySelector(".quota-label strong")?.textContent).toBe("0%");
  expect(card("backup").querySelector(".quota-label strong")?.textContent).toBe("75%");
  expect(card("backup").textContent).toContain("上次更新");
  window.document.getElementById("antigravity-refresh")?.click();
  expect(messages).toContainEqual({type: "antigravity_refresh"});
});

it("sends only an export action from the account toolbar", async () => {
  const { window, messages } = await setup();
  (window.document.getElementById("export") as HTMLButtonElement).click();
  expect(messages.filter(message => message["type"] === "export")).toEqual([{ type: "export" }]);
});
