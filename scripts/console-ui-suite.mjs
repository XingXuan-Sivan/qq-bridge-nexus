#!/usr/bin/env node
/** Real-browser tests against an isolated fixture. Never starts qq-bridge or sends real messages. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startConsoleFixture } from './console-ui-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const original = args.includes('--original');
// --record-baseline 只允许对改版前的控制台录基线（真正的 oracle）。
// --accept-contracts 是有意为之的「按当前控制台重录」：仅在契约确实变了、且准备把差异
// 写进提交说明时使用；它会打印受影响的条数，避免悄悄放宽断言。
const acceptContracts = args.includes('--accept-contracts');
const record = args.includes('--record-baseline') || acceptContracts;
const artifacts = args.find(x => x.startsWith('--artifacts='))?.slice('--artifacts='.length);
const views = ['overview', 'config', 'sessions', 'persona', 'plugins', 'skills', 'mcp', 'commands', 'scheduler', 'operations', 'platforms'];
const retiredIds = new Set(existsSync(join(here, 'console-ui-retired-ids.json'))
  ? JSON.parse((await readFile(join(here, 'console-ui-retired-ids.json'), 'utf8')).replace(/^\uFEFF/, ''))
  : []);
const legacyIds = JSON.parse((await readFile(join(here, 'console-ui-legacy-ids.json'), 'utf8')).replace(/^\uFEFF/, ''));
const baselinePath = join(here, 'console-ui-contracts.json');
if (record && !original && !acceptContracts) throw new Error('--record-baseline requires --original; use --accept-contracts to re-record from the current console on purpose.');

async function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(candidate); } catch {}
  }
  throw new Error('Playwright not found. Install with npm install --no-save playwright, or set PLAYWRIGHT_MODULE to its package directory.');
}

const { chromium } = await loadPlaywright();
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || [
  join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
].find(x => existsSync(x));
const fixture = await startConsoleFixture({ original });
let browser;
const results = [];
const errors = [];
const blockedRequests = [];
// 用例失败时弹窗往往还开着，后面每个用例都会卡在「拦截点击」上：收尾先把遗留遮罩关掉，
// 让失败只影响它自己。
let activePage = null;
function closeStrayOverlays() {
  if (!activePage) return Promise.resolve();
  return activePage.evaluate(() => {
    for (const overlay of document.querySelectorAll('.modal-overlay.open')) {
      overlay.querySelector('[data-modal-close]')?.click();
      overlay.classList.remove('open');
      overlay.setAttribute('aria-hidden', 'true');
    }
  }).catch(() => {});
}
async function test(name, fn) {
  const start = Date.now();
  try { await fn(); results.push({ name, ok: true, durationMs: Date.now() - start }); console.log(`PASS ${name}`); }
  catch (error) {
    results.push({ name, ok: false, error: error.message, durationMs: Date.now() - start });
    console.error(`FAIL ${name}: ${error.message}`);
    await closeStrayOverlays();
  }
}

try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  // Even if a future console accidentally references an external endpoint, tests cannot reach it.
  await context.route('**/*', async route => {
    const requested = new URL(route.request().url());
    if (requested.origin === fixture.url) return route.continue();
    blockedRequests.push(route.request().url());
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  activePage = page;
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  // 控制台把失败请求打到 console 时只有「Failed to load resource」，看不出是哪一个：
  // 这里补记一条带状态码与路径的，便于定位是哪个接口在报错。
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
  });
  page.on('dialog', (dialog) => { dialog.accept().catch(() => {}); });
  // 控制台的 confirm/alert 已换成 in-page 的 message-box（confirmBox/alertBox）。
  // 既有用例默认「弹确认就点确定」，与上面原生 dialog 的 accept 行为保持一致。
  await page.addInitScript(() => {
    const clickConfirm = () => {
      document.querySelectorAll('[data-box-confirm]').forEach((button) => button.click());
    };
    const start = () => {
      clickConfirm();
      new MutationObserver(clickConfirm).observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  });
  await page.goto(fixture.url);
  // 控制台已片段化：各页 HTML 在第一次进入该页时才注入（router.hydratePage）。
  // 所以这里先逐页 hydrate 一遍，后面「全量 legacy ID 都在」以及按 id 取元素才有东西可取。
  await page.waitForFunction(() => document.querySelectorAll('#mainNav [data-view]').length > 0);
  const allPages = await page.evaluate(() => [...document.querySelectorAll('#mainNav [data-view]')].map(node => node.dataset.view));
  // 导航的初始形态要在逐页 hydrate 前断言。
  await test('Navigation ships three flat groups', async () => {
    assert.deepEqual(await page.$$eval('#mainNav .nav-label', (nodes) => nodes.map((node) => node.textContent.trim())),
      ['管理', '聊天行为', '扩展'], '导航按三组排列');
    assert.equal(await page.locator('#mainNav details').count(), 0, '导航不再用折叠分组');
    assert.equal(await page.locator('#mainNav [data-view]').count(), 12, '三组下共 12 个入口：注入块独立成页，导航为 11 页 + 注入块');
  });
  if (!original) await test('终端按容器宽度排列实例前缀，自动折行与正文换行对齐', async () => {
    const [wide,narrow] = await page.evaluate(async () => {
      const {logViewer} = await import('/console/components/terminal/log-reader.js');
      const host = document.body.appendChild(document.createElement('div'));
      const row = { id:'1', source:'platform', ts:Date.now(), component:'stdout', level:'WARN',
        message:'首行'+'消息正文'.repeat(36)+'\n换行' };
      const viewer = logViewer(host,{ toolbar:false, history:false, details:false,
        formatPrefix:()=>'[snowluma-main]',
        client:{follow(filter,receive){ receive({rows:[row]},true); return ()=>{}; }} });
      try {
        viewer.open();
        const line = host.querySelector('.terminal-line');
        const text = line.querySelector('.terminal-text').firstChild;
        const range = document.createRange();
        return [940,460].map(width=>{
          host.style.width = width+'px';
          range.selectNodeContents(text);
          const rects = [...range.getClientRects()].filter(r=>r.width>0);
          return { prefix:line.textContent.includes('[snowluma-main]'), wrapped:rects.length>2,
            aligned:rects.every(r=>Math.abs(r.left-rects[0].left)<1),
            indent:Math.round(rects[0].left-line.getBoundingClientRect().left) };
        });
      } finally { viewer.leave(); host.remove(); }
    });
    assert.equal(narrow.indent,0);
    assert.ok(wide.indent>0);
    for (const result of [wide,narrow]) assert.ok(result.prefix && result.wrapped && result.aligned);
  });
  async function hydrate(view) {
    await page.evaluate(v => { if (location.hash !== `#${v}`) location.hash = `#${v}`; }, view);
    // 片段 HTML 到位 ≠ 页面可用：字段由 fields.js 的规格在 init() 里渲染（router 在 init 之后打 pageReady）。
    try {
      await page.waitForFunction(v => (document.querySelector(`[data-page="${v}"]`)?.children.length ?? 0) > 0, view);
      await page.waitForFunction(v => document.querySelector(`[data-page="${v}"]`)?.dataset.pageReady === '1', view);
    } catch (error) {
      // init() 抛错时 pageReady 永远不会打上：把页面自己的报错带出来，否则只剩一行超时。
      const detail = errors.length ? `；页面错误：${errors.join(' | ')}` : '';
      throw new Error(`页面 ${view} 未就绪：${error.message}${detail}`);
    }
  }
  if (!original) await test('MCP 首屏在扫描完成前可用，补齐工具保留搜索焦点', async () => {
    let finish;
    const gate = new Promise(resolve => { finish = resolve; });
    const reads = [];
    const match = fixture.url + '/api/extensions*';
    const intercept = async route => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/extensions') return route.fallback();
      reads.push(url.search);
      if (url.searchParams.has('preview')) {
        return route.fulfill({ json: { ok: true, pending: true, mcp: [
          { id: 'bridge', name: 'Bridge', source: 'builtin', status: 'loading' },
          { id: 'test-ext', name: 'External', source: 'external', status: 'online' },
        ] } });
      }
      await gate;
      return route.fallback();
    };
    await page.route(match, intercept);
    try {
      await hydrate('mcp');
      await page.waitForSelector('#mcpSplit [data-mcp-toggle="test-ext"]');
      assert.match(await page.locator('#mcpSummary').innerText(), /正在读取工具/);
      await page.locator('#mcpServerSearch').focus();
      finish();
      await page.waitForFunction(() => document.querySelector('#mcpSummary')?.textContent.includes('17 个工具'));
      assert.equal(await page.evaluate(() => document.activeElement.id), 'mcpServerSearch');
      assert.deepEqual(reads, ['?preview=1', '']);
    } finally {
      finish();
      await page.unroute(match, intercept);
    }
  });
  for (const view of allPages) await hydrate(view);
  await hydrate('overview');
  // 片段化之后，「某个 id 属于哪一页」不能在元素不存在时反查（reveal 的老写法会直接超时）。
  // 这里在全部页面都已注入的时刻拍一张 id → 页面的快照；刷新后各页 DOM 会被清掉，
  // 但快照仍然有效，reveal() 先按快照切页再定位。
  const idPage = await page.evaluate(() => {
    const map = {};
    for (const section of document.querySelectorAll('main section[data-page]')) {
      for (const node of section.querySelectorAll('[id]')) map[node.id] = section.dataset.page;
    }
    return map;
  });

  async function navigate(view) {
    if (original) return;
    if (await page.locator(`[data-page="${view}"]:visible`).count()) {
      await hydrate(view);
      return;
    }
    const nav = page.locator(`[data-view="${view}"]`).first();
    if (!await nav.isVisible()) {
      const toggle = page.locator('#navToggle, [data-nav-toggle], [aria-controls="sidebar"], button[aria-label*="导航"]').first();
      if (await toggle.count()) await toggle.click();
    }
    await nav.click();
    // 配置页有未保存修改时会拦下切页（三选一弹窗）：测试里一律按「不保存，直接离开」继续，
    // 弹窗本身在专门的用例里断言。
    const leaveDialog = page.locator('#unsavedLeaveModal [data-leave="discard"]');
    if (await leaveDialog.count()) await leaveDialog.click();
    await hydrate(view);
  }
  async function reveal(selector) {
    // 片段化之后元素只存在于自己那一页里：先按 id 快照切页，再定位。
    // 元素不存在时老写法（对 locator 调 evaluate 反查父页）会直接超时。
    const id = selector.match(/^#([\w-]+)/)?.[1];
    const view = id ? idPage[id] : null;
    if (view) await navigate(view);
    const target = page.locator(selector).first();
    for (const details of await target.locator('xpath=ancestor::details').all()) {
      if (await details.getAttribute('open') === null) await details.locator(':scope > summary').click();
    }
    return target;
  }
  // 平台页是清单 + 二级页：卡片在折叠组里，先展开所在组再点卡片，等地址栏落到子路由。
  async function openPlatform(key) {
    await navigate('platforms');
    const tile = page.locator(`[data-tile-id="${key}"]`).first();
    await tile.waitFor({ state: 'attached', timeout: 5000 });
    for (const details of await tile.locator('xpath=ancestor::details').all()) {
      if (await details.getAttribute('open') === null) await details.locator(':scope > summary').click();
    }
    await tile.click();
    await page.waitForFunction((k) => location.hash === `#platforms/${k}`, key);
    await page.waitForSelector('[data-platform-view="detail"]:not([hidden]) [data-platform-panel-body] > *', { timeout: 5000 });
  }
  async function fill(id, value) { await (await reveal(`#${id}`)).fill(String(value)); }
  async function check(id, checked) { await (await reveal(`#${id}`)).setChecked(checked); }
  async function clickWrite(selector, path, method = 'POST') {
    const target = await reveal(selector);
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method),
      target.click(),
    ]);
    assert.equal(response.status(), 200, `${method} ${path} should succeed`);
    assert.equal((await response.json()).ok, true);
    return fixture.requests.at(-1)?.body;
  }
  // 页面级保存：右下角 action-dock 的保存动作。输入事件到「脏」有 60ms 合并窗口，先等它可用，再点保存。
  async function saveBarWrite(path, method = 'POST') {
    // 保存按钮常驻：等它可用（=当前确有脏分区）再点，否则会点到禁用态。
    await page.waitForFunction(() => {
      const btn = document.getElementById('actionDock-save');
      return !!btn && !btn.disabled && !document.getElementById('actionDock')?.hidden;
    }, null, { timeout: 5000 });
    return clickWrite('#actionDock-save', path, method);
  }

  await test('Legacy config IDs remain present and every DOM ID is unique', async () => {
    const ids = await page.locator('[id]').evaluateAll(nodes => nodes.map(x => x.id));
    // G3 删除了 social-v1 / social-v2 / access 三页；这些页的旧 id 记在 retired 基线里，
    // 其余历史 id 仍必须存在，避免后续改版悄悄删掉仍在用的字段。
    assert.equal(legacyIds.length, 195);
    const missing = legacyIds.filter(x => !ids.includes(x) && !retiredIds.has(x));
    assert.deepEqual(missing, []);
    const dupIds = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
    assert.equal(new Set(ids).size, ids.length, `Duplicate DOM IDs detected: ${dupIds.join(',')}`);
  });

  if (!original) await test('All navigation destinations work and preserve unsaved form values across polling', async () => {
    for (const view of views) {
      await navigate(view);
      // page-stack 是 display:contents，section 自身没有盒子，不能用 getClientRects 判断可见性；
      // 这里只认 main 的直接子 section，按 hidden 属性判断。
      const visiblePages = await page.locator('main section[data-page]').evaluateAll(nodes => nodes.filter(x => !x.hidden).map(x => x.dataset.page));
      assert(visiblePages.length > 0, `${view} has no visible content`);
      assert(visiblePages.every(x => x === view), `${view} exposes another page: ${visiblePages.join(', ')}`);
    }
    // 轮询每秒刷新状态，但不应覆盖尚未提交的草稿；分页保持，避免把“页面重新初始化”误判为轮询。
    await navigate('config');
    await page.locator('[data-config-section="runtime"]').click();
    // 分段内容是挂载后才有：先等输入框落位，再填，避免与分段切换的挂载赛跑。
    await page.waitForSelector('#compactWan', { state: 'visible', timeout: 10000 });
    await fill('compactWan', '7');
    await page.waitForTimeout(3300);
    assert.equal(await page.locator('#compactWan').inputValue(), '7', 'compactWan lost its draft');
    await navigate('operations');
    if (!original) {
      assert.deepEqual(await page.locator('#opsTabs [data-tab]').allTextContents(), ['日志','对话','运维操作']);
      await page.locator('#opsReplies summary').filter({hasText:'今天这本书真好看'}).waitFor();
      await page.click('#opsReplies summary');
      assert.equal(await page.locator('#opsReplies img').count(),0);
      assert.match(await page.locator('#opsReplies li').innerText(),/测试角色.*<img src=x>/);
      assert.ok(!(await page.locator('#opsReader').innerText()).includes('今天这本书真好看'));
      await page.click('#opsReplies summary');
      await page.click('#opsReader [data-act=settings]');
      await page.waitForFunction(()=>document.querySelector('#logSettings .log-stat')?.textContent.includes('state/logs/nexus'));
      assert.ok(await page.locator('#logSettings .modal-foot [data-act=save]').isVisible());
      assert.equal(await page.locator('#logSettings [data-table-refresh]').count(),0);
      assert.deepEqual(await page.locator('#log-policy h4, #log-policy summary').allTextContents(),['日志策略','清理日志','高级设置']);
      const cleanup = page.locator('#log-cleanup.card--surface [data-act=cleanup]');
      assert.equal(await cleanup.innerText(),'清理');
      await cleanup.click();
      await page.locator('#logSettings .modal-status').filter({hasText:'请选择'}).waitFor();
      await page.click('#logSettings #log-policy summary');
      await page.locator('#logSettings [role=switch]').waitFor({timeout:3000});
      await page.click('#logSettings .modal-close');
      await page.waitForSelector('#opsReader .terminal .terminal-line .terminal-text');
      const colors = await page.locator('#opsReader .terminal').evaluate(el=>{
        const root = document.documentElement, original = root.getAttribute('data-theme');
        const backgrounds = ['light','dark'].map(theme=>{
          root.setAttribute('data-theme',theme);
          return getComputedStyle(el).backgroundColor;
        });
        if (original===null) root.removeAttribute('data-theme');
        else root.setAttribute('data-theme',original);
        return backgrounds;
      });
      assert.notEqual(colors[0],colors[1]);
      await page.locator('#opsReader .terminal').evaluate(node=>{node.scrollTop=0;});
      await page.waitForFunction(()=>document.querySelector('#opsReader .terminal')?.textContent.includes('历史记录 0'));
      fixture.run.append({level:'INFO',message:'入站会话测试',event:'inbound.admission',attributes:{key:'mock'}});
      fixture.run.append({level:'WARN',message:'离线订阅测试\n\t第二行',component:'turn',event:'turn.accepted',attributes:{key:'mock',turnId:'turn01',pluginId:'fixture',platform:'example'}});
      await page.waitForFunction(()=>document.querySelector('#opsReader [data-act=bottom]')?.textContent.includes('条'));
      await page.click('#opsReader [data-act=bottom]');
      assert.match(await page.locator('#opsReader .terminal').innerText(),/离线订阅测试/);
      await page.locator('#opsReader .terminal-line').filter({hasText:'离线订阅测试'}).click();
      const detail = page.locator('#logDetail');
      assert.deepEqual(await detail.locator('summary').allTextContents(),['完整记录','关联日志']);
      await detail.locator('#logRelated summary').click();
      await detail.getByText('平台回执',{exact:true}).waitFor();
      assert.match(await detail.innerText(),/本次查询无记录/);
      assert.doesNotMatch(await detail.innerText(),/入站会话测试/);
      await detail.locator('[data-filter=range]').selectOption('session');
      await detail.locator('td').filter({hasText:'入站会话测试'}).waitFor();
      assert.ok(await detail.locator('.table-wrap').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await detail.locator('tr').filter({hasText:'入站会话测试'}).locator('button').click();
      await detail.locator('[data-act=back]').click();
      await detail.locator('.modal-close').click();
      const toolbar = page.locator('#opsReader .table-toolbar');
      assert.deepEqual(await toolbar.locator('.table-toolbar-side button').allTextContents(),['日志设置','清屏','全屏']);
      assert.ok(await toolbar.evaluate(host=>{
        const first = host.querySelector('.table-toolbar-main').firstElementChild;
        return first.contains(host.querySelector('[data-act=filters]')) &&
          host.querySelector('[data-act=filters]').getBoundingClientRect().right <= host.querySelector('[data-table-search]').getBoundingClientRect().left &&
          host.querySelector('[data-filter=level]').getBoundingClientRect().right <= host.querySelector('[data-filter=runId]').getBoundingClientRect().left &&
          host.querySelector('[data-filter=runId]').getBoundingClientRect().right <= host.querySelector('[data-table-search]').getBoundingClientRect().left;
      }));
      const batch = toolbar.locator('[data-filter=runId]');
      await batch.locator('option').nth(1).waitFor({state:'attached'});
      await batch.selectOption({index:1});
      assert.ok(await batch.inputValue());
      await page.locator('#opsReader .terminal-line').filter({hasText:'离线订阅测试'}).waitFor();
      await toolbar.locator('[data-act=clear]').click();
      assert.equal(await page.locator('#opsReader .terminal-line').count(),0);
      fixture.run.append({level:'INFO',message:'清屏后新记录',event:'test'});
      await page.locator('#opsReader .terminal-line').filter({hasText:'清屏后新记录'}).waitFor();
      assert.doesNotMatch(await page.locator('#opsReader .terminal').innerText(),/离线订阅测试/);
      await page.click('#opsReader [data-act=filters]');
      await page.click('#logFilters [data-act=reset]');
      await page.locator('#opsReader .terminal-line').filter({hasText:'离线订阅测试'}).waitFor();
      await page.click('#opsReader [data-act=filters]');
      assert.equal(await batch.inputValue(),'');
      assert.equal(await page.locator('#logFilters #log-runId').count(),0);
      await page.locator('#logFilters [type=datetime-local]').first().waitFor();
      await page.selectOption('#log-component','turn');
      assert.deepEqual(await page.locator('#log-event option').allTextContents(),['全部','turn.accepted']);
      await page.selectOption('#log-platform','example');
      await page.selectOption('#log-plugin','fixture');
      await page.click('#logFilters .modal-close');
      assert.match(await page.locator('#opsReader .terminal').innerText(),/离线订阅测试/);
      await page.click('#opsReader [data-act=filters]');
      await page.selectOption('#log-event','turn.accepted');
      await page.click('#logFilters [data-act=query]');
      await page.locator('#opsReader .terminal-line').filter({hasText:'离线订阅测试'}).waitFor();
      assert.doesNotMatch(await page.locator('#opsReader .terminal').innerText(),/入站会话测试/);
      await page.fill('#opsReader [data-table-search]','__no_matching_log_record__');
      await page.waitForFunction(()=>document.querySelector('#opsReader .terminal-empty')?.textContent.includes('暂无匹配'));
      await page.click('#opsReader [data-act=filters]');
      await page.click('#logFilters [data-act=reset]');
      await page.waitForSelector('#opsReader .terminal .terminal-line');
      await page.click('#opsTabs [data-tab=conversations]');
      assert.equal(await page.locator('#opsReplies li').count(),0);
      await page.click('#conversationList [data-preview]');
      const preview = page.locator('#conversationPreview');
      await preview.getByText('<img src=x> 消息 49',{exact:true}).waitFor();
      assert.equal(await preview.locator('img').count(),0);
      await preview.locator('.modal-body').evaluate(el=>{ el.scrollTop=0; });
      await preview.getByText('最早消息').waitFor();
      assert.equal(await preview.locator('article').count(),51);
      await preview.locator('.modal-close').click();
      await page.click('#opsTabs [data-tab=actions]');
    }
    await page.waitForSelector('#tsMsg', { state: 'visible', timeout: 10000 });
    await fill('tsMsg', '未发送的测试消息');
    await page.waitForTimeout(3300);
    assert.equal(await page.locator('#tsMsg').inputValue(), '未发送的测试消息', 'tsMsg lost its draft');
    // Restore fixture defaults so the independent payload baseline remains deterministic.
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('#mainNav [data-view]').length > 0);
    await hydrate('config');
  });

  await test('Commands page renders paths as a tree and writes switches back to the registry', async () => {
    await navigate('commands');
    await page.waitForSelector('[data-command-tree] tr[data-tree-row]', { timeout: 5000 });
    const rows = await page.locator('[data-command-tree] tr[data-tree-row]').evaluateAll((nodes) => nodes.map((n) => ({ id: n.dataset.id, depth: Number(n.dataset.depth), hidden: n.hidden })));
    assert.ok(rows.some((r) => r.id === 'remind.add' && r.depth === 2), '子命令按路径缩进到第二层');
    const daily = rows.find((r) => r.id === 'remind.add.daily');
    assert.ok(daily && daily.depth === 3 && daily.hidden, '默认展开一级，孙级收起');
    // 组关闭后，子命令的权限与开关都不可单独改。
    assert.equal(await page.locator('[data-command-tree] tr[data-id="remind.add.daily"] [data-command-permission]').isDisabled(), true, '组关闭时子命令权限不可改');
    assert.equal(await page.locator('[data-command-tree] tr[data-id="remind.add.daily"] [data-command-enabled]').isDisabled(), true, '组关闭时子命令开关不可点');
    assert.match(await page.locator('[data-command-tree] .table-toolbar').innerText(), /命令 6 条 · 命令组 4 个 · 已关闭 2 条/);
    // 首列默认宽度取页面声明（260px）；展开更深的路径后自动加宽，收起回到默认值。
    const treeWidth = () => page.locator('[data-command-tree] thead th').first().evaluate((node) => node.getBoundingClientRect().width);
    const defaultWidth = await treeWidth();
    assert.ok(Math.abs(defaultWidth - 260) <= 6, `命令列默认宽度 260px，实际 ${defaultWidth}px`);
    await page.locator('[data-command-tree] tr[data-id="remind.add"] [data-tree-toggle]').click();
    await page.waitForTimeout(200);
    const grownWidth = await treeWidth();
    assert.ok(grownWidth > defaultWidth + 10, `展开更深的路径后命令列加宽：${defaultWidth} → ${grownWidth}`);
    await page.locator('[data-command-tree] tr[data-id="remind.add"] [data-tree-toggle]').click();
    await page.waitForTimeout(200);
    // 搜索按命令文本过滤，祖先组跟着留下（先测过滤，避免与随后的重绘抢时序）。
    await page.fill('[data-command-tree] [data-table-search]', 'note add');
    await page.waitForTimeout(300);
    const visible = await page.locator('[data-command-tree] tr[data-tree-row]:not([hidden])').evaluateAll((nodes) => nodes.map((n) => n.dataset.id));
    assert.ok(visible.includes('note.add'), '命中的命令留在表里');
    assert.equal(visible.includes('person'), false, '未命中的命令被过滤掉');
    await page.fill('[data-command-tree] [data-table-search]', '');
    await page.waitForTimeout(200);
    const writes = () => fixture.requests.filter(r => r.method === 'POST' && r.path.startsWith('/api/commands'));
    const save = page.locator('#commandsSave');
    assert.ok(await save.isDisabled());
    await page.click('[data-command-enabled="remind"]');
    assert.ok(await page.isEnabled('[data-command-permission="remind.add.daily"]'));
    await page.selectOption('[data-command-permission="note.add"]', 'admin');
    assert.equal(writes().length, 0);
    await save.click();
    await page.waitForSelector('#commandsSave:disabled');
    assert.equal(writes().length, 1);
    assert.deepEqual(writes()[0].body.changes, [{ id: 'remind', enabled: true }, { id: 'note.add', permission: 'admin' }]);
    assert.equal(await page.inputValue('[data-command-permission="note.add"]'), 'admin');
  });

  await test('MCP page merges the tool reference and shows the real tool inventory', async () => {
    await navigate('mcp');
    // 主从布局：左栏是 server 列表，右栏是选中 server 的详情与工具清单。
    await page.waitForFunction(() => document.querySelectorAll('#mcpSplit .split-item').length >= 2);
    // 右栏是两节卡（属性 / 工具），两节都由表格组件渲染（分页与筛选也在组件里）。
    assert.equal(await page.locator('#mcpSplit [data-split-detail] > .card').count(), 2, 'MCP 详情是属性与工具两张卡');
    assert.equal(await page.locator('#mcpSplit [data-split-detail] [data-table]').count(), 2, 'MCP 详情应使用表格组件');
    // 工具栏在左栏：筛选与搜索只作用于这份清单，页面级不再有一整条工具栏。
    assert.equal(await page.locator('#mcpSplit .split-toolbar #mcpServerSearch').count(), 1, '工具栏在 split-view 的工具栏槽里');
    assert.match(await page.locator('#mcpSplit .split-item').first().innerText(), /个工具/, '列表项带一行摘要');
    const summary = await page.locator('#mcpSummary').innerText();
    assert.match(summary, /3 个 server · 17 个工具 · 1 个技能/);
    assert.ok(await page.locator('#mcpSplit .split-item').first().getAttribute('aria-selected') === 'true', '默认选中第一个 server');
    const detail = page.locator('#mcpList [data-split-detail]');
    assert.match(await detail.innerText(), /web_search/, '内置 server 详情应列出工具');

    await page.locator('#mcpSplit .split-item[data-split-key="test-ext"]').click();
    await page.waitForFunction(() => document.querySelector('#mcpList [data-split-detail]')?.textContent.includes('demo_tool'));
    const externalActions = detail.locator('[data-mcp-act]');
    assert.equal(await externalActions.count(), 4, '外部 MCP 操作有编辑/测试/日志/删除');
    assert.equal(await page.locator('#mcpFilterSource').count(), 1);
    assert.equal(await page.locator('#mcpFilterStatus').count(), 1);
    assert.equal(await page.locator('#mcpServerSearch').count(), 1);

    // 筛选：只看外部 → 左栏剩 test-ext；清空后恢复两条。
    await page.selectOption('#mcpFilterSource', 'external');
    await page.waitForTimeout(120);
    assert.equal(await page.locator('#mcpSplit .split-item').count(), 1, '按来源筛选只留外部 server');
    await page.selectOption('#mcpFilterSource', 'all');

    // 外部 server 行尾有启用开关（它就是全局默认工具面）；内置 server 不给开关。
    assert.equal(await page.locator('[data-mcp-toggle="platform"]').count(), 0, '内置 server 不给启用开关');
    assert.equal(await page.locator('[data-mcp-toggle="test-ext"]').getAttribute('aria-checked'), 'true', '外部 server 默认启用');
    await page.locator('[data-mcp-toggle="test-ext"]').click();
    await page.waitForFunction(() => document.querySelector('[data-mcp-toggle="test-ext"]')?.getAttribute('aria-checked') === 'false');
    await page.waitForFunction(() => document.querySelector('#mcpSplit .split-item[data-split-key="test-ext"]')?.textContent.includes('已停用'));
    const toggledRequests = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    assert.ok(
      toggledRequests.requests.some((entry) => entry.method === 'PATCH' && entry.path === '/api/extensions/mcp/test-ext' && entry.body?.enabled === false),
      '开关应 PATCH enabled=false',
    );
    await page.locator('[data-mcp-toggle="test-ext"]').click();
    await page.waitForFunction(() => document.querySelector('[data-mcp-toggle="test-ext"]')?.getAttribute('aria-checked') === 'true');

    await detail.locator('[data-mcp-act="delete"]').click();
    await page.waitForTimeout(350);
    const recorded = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    assert.ok(
      recorded.requests.some((entry) => entry.method === 'DELETE' && entry.path === '/api/extensions/mcp/test-ext'),
      '删除按钮应发出无 body 的 DELETE /api/extensions/mcp/test-ext',
    );
    assert.equal(await page.locator('[data-view="reference"]').count(), 0, '工具参考已并入 MCP 页，不再有独立导航');
    assert.equal(await page.locator('#section-reference').count(), 0, '旧工具参考容器应已移除');
  });

  await test('MCP editor uses a transport template and exposes a draft test button', async () => {
    await navigate('mcp');
    await page.click('[data-mcp-new]');
    await page.waitForFunction(() => document.getElementById('mcpEditor')?.classList.contains('open'));
    assert.equal(await page.locator('#mcpEditTest').count(), 1, '弹窗底栏应有测试连接');
    assert.match(await page.locator('#mcpEditConfig').inputValue(), /"command"/, '新建 stdio 默认带模板');
    await page.selectOption('#mcpEditTransport', 'streamable_http');
    assert.match(await page.locator('#mcpEditConfig').inputValue(), /"url"/, '切换 HTTP 应换成 URL 模板');
    assert.equal(await page.locator('#mcpEditAllowPrivate').isVisible(), true);
    assert.equal(await page.locator('#mcpEditAllowArbitrary').isVisible(), false);
    await page.click('#mcpEditor [data-modal-close]');
  });

  await test('Skills page lists the skill library and toggles per-skill switches', async () => {
    await navigate('skills');
    await page.waitForFunction(() => document.querySelectorAll('#skillsList tbody tr').length >= 2);
    // 技能只有技能库一处来源：不再有「注入外部技能」开关与只读来源提示。
    assert.equal(await page.locator('#skillsInjectExternal').count(), 0, '不再有注入外部技能开关');
    assert.equal(await page.locator('#skills-inject-off').count(), 0, '不再有只读来源提示');
    // 来源筛选保留：选项由后端登记表下发（当前 internal / plugin），页面不硬编码。
    assert.equal(await page.locator('#skillsList [data-filter="source"]').count(), 1, '来源筛选保留');
    const sourceOptions = await page.locator('#skillsList [data-filter="source"] option').allInnerTexts();
    assert.deepEqual(sourceOptions, ['全部来源', '内部', '插件'], '来源展示名由后端登记表给');
    assert.equal(await page.locator('#skillsList [data-filter="status"]').count(), 1, '状态筛选始终显示');
    // 内容只在 SKILL.md 里：没有编辑入口；技能库里的技能都能删。
    assert.equal(await page.locator('#skillsList [data-skill-act="edit"]').count(), 0, '没有编辑按钮');
    assert.equal(await page.locator('#skillsList tbody tr [data-skill-act="delete"]').count(), 2, '技能库里的技能都可删除');
    // 查看弹窗：属性表 + 完整正文。
    await page.locator('#skillsList tbody tr[data-filter-source="internal"] [data-skill-act="view"]').first().click();
    await page.waitForSelector('#skillViewer');
    assert.ok(await page.locator('#skillViewer').innerText().then((text) => text.includes('SKILL.md') && text.includes('extensions/skills/demo-skill')), '查看弹窗展示路径与正文');
    await page.locator('#skillViewer [data-modal-close]').last().click();
    await page.waitForFunction(() => !document.getElementById('skillViewer'));
    // 单个技能可独立启停。
    const repoRow = page.locator('#skillsList tbody tr[data-skill-id="demo-repo"]');
    await repoRow.locator('[data-skill-act="disable"]').click();
    await page.waitForFunction(() => document.querySelector('#skillsList tbody tr[data-skill-id="demo-repo"]')?.textContent.includes('停用'));
    const toggleRequests = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    assert.ok(
      toggleRequests.requests.some((entry) => entry.method === 'PATCH' && entry.path === '/api/extensions/skills/demo-repo' && entry.body?.active === false),
      '技能启停应 PATCH /api/extensions/skills/demo-repo { active: false }',
    );
    // 状态筛选能筛出停用项，筛完要还原，否则后面点不到被隐藏的行。
    await page.selectOption('#skillsList [data-filter="status"]', 'inactive');
    await page.waitForFunction(() => document.querySelectorAll('#skillsList tbody tr:not([hidden])').length === 1);
    await page.selectOption('#skillsList [data-filter="status"]', 'all');
    await page.waitForFunction(() => document.querySelectorAll('#skillsList tbody tr:not([hidden])').length >= 2);
    await page.locator('#skillsList tbody tr[data-skill-id="demo-repo"] [data-skill-act="enable"]').click();
    await page.waitForFunction(() => document.querySelector('#skillsList tbody tr[data-skill-id="demo-repo"]')?.textContent.includes('启用'));
  });

  await test('Skills page installs from a repo and checks updates', async () => {
    await navigate('skills');
    await page.waitForFunction(() => document.querySelectorAll('#skillsList tbody tr').length >= 2);
    // ZIP 导入已经整条移除；「添加技能」就是唯一的安装入口，不再有独立的手写弹窗。
    assert.equal(await page.locator('#skillsList [data-skill-import]').count(), 0, '不再有导入 ZIP');
    assert.equal(await page.locator('#skillsList [data-skill-install]').count(), 0, '不再有独立的「从仓库安装」');
    await page.locator('#skillsList [data-skill-new]').click();
    await page.waitForSelector('#skillInstaller');
    await page.fill('#skillInstallSource', 'vercel-labs/skills');
    await page.locator('#skillDiscoverBtn').click();
    await page.waitForFunction(() => document.querySelectorAll('#skillInstallResult [data-install-id]').length === 2);
    assert.equal(await page.locator('#skillInstallResult [data-install-id]:checked').count(), 2, '发现的技能默认全选');
    await page.locator('#skillInstallResult [data-install-id="demo-beta"]').uncheck();
    await page.locator('#skillInstallBtn').click();
    await page.waitForFunction(() => !document.getElementById('skillInstaller'));
    const installRequests = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    assert.ok(
      installRequests.requests.some((entry) => entry.method === 'POST'
        && entry.path === '/api/extensions/skills/install'
        && entry.body?.source === 'vercel-labs/skills'
        && JSON.stringify(entry.body?.skills) === '["demo-alpha"]'),
      '安装只提交勾选的技能',
    );
    // 检查更新：有来源且有新版本的行出现「更新」按钮，点它 POST /:id/update。
    await page.locator('#skillsList [data-skill-check]').click();
    await page.waitForFunction(() => document.querySelector('#skillsList tbody tr[data-skill-id="demo-repo"]')?.textContent.includes('更新'));
    await page.locator('#skillsList tbody tr[data-skill-id="demo-repo"] [data-skill-act="update"]').click();
    await page.waitForFunction(() => !document.querySelector('#skillsList tbody tr[data-skill-id="demo-repo"]')?.textContent.includes('更新'));
    const updateRequests = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    assert.ok(
      updateRequests.requests.some((entry) => entry.method === 'POST' && entry.path === '/api/extensions/skills/demo-repo/update'),
      '更新按钮打 /api/extensions/skills/:id/update',
    );
  });

  await test('Plugin list renders before the slow market index returns', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const marketRoute = '**/api/plugins/market*';
    await page.route(marketRoute, async (route) => {
      await gate;
      try { await route.continue(); } catch { /* 用例结束时路由可能已被撤销 */ }
    });
    try {
      const started = Date.now();
      await navigate('plugins');
      await page.waitForSelector('#pluginsList [data-tile-id="demo-plugin"]', { timeout: 1500 });
      assert.ok(Date.now() - started < 1500, '市场索引被拖住时插件列表仍要先出现');
    } finally {
      release();
      await page.unroute(marketRoute);
    }
  });

  await test('Plugin detail renders its configSchema form and posts a draft test', async () => {
    await navigate('plugins');
    await page.waitForSelector('#pluginsList [data-tile-id="demo-plugin"]');
    const tileIcon = page.locator('#pluginsList [data-tile-id="demo-plugin"] .tile-head > .icon');
    assert.equal(await tileIcon.textContent(), '演', '未提供图标时只显示插件名首字');
    const iconMarkup = await tileIcon.evaluate(el => el.outerHTML);
    // 插件详情是二级页：整卡可点，地址栏落到 #plugins/<id>。
    await page.click('#pluginsList [data-tile-id="demo-plugin"]');
    await page.waitForFunction(() => location.hash === '#plugins/demo-plugin');
    // 与平台详情同构：概览 → 配置 → 审计，默认落在概览。
    assert.deepEqual(await page.$$eval('[data-plugin-tab]', (nodes) => nodes.map((node) => node.dataset.pluginTab)),
      ['overview', 'config', 'audit'], '插件详情三页：概览 / 配置 / 审计');
    assert.equal(await page.locator('[data-plugin-tab="overview"].is-active').count(), 1, '默认落在概览');
    assert.equal(await page.locator('[data-plugins-view="detail"] .detail-panel').count(), 1, '插件详情整页是一张大卡');
    assert.equal(await page.locator('[data-plugins-view="detail"] .detail-panel > .detail-head').count(), 1, '页头也在这张卡里');
    const detailIcon = page.locator('[data-plugins-view="detail"] .detail-head-title > .icon');
    assert.equal(await detailIcon.evaluate(el => el.outerHTML), iconMarkup, '插件详情和清单共用图标尺寸、结构及首字回退');
    // 概览固定四张市场卡（版本 / 作者 / 下载量 / 星标）：缺数据也占位，不消失。
    assert.equal(await page.locator('[data-plugin-panel-body] .detail-panel-card--metric').count(), 4, '概览固定四张小卡');
    const overviewText = await page.locator('[data-plugin-panel-body]').innerText();
    for (const label of ['版本', '作者', '下载量', '星标']) {
      assert.ok(overviewText.includes(label), `概览要有「${label}」卡`);
    }
    for (const row of ['仓库', '分类', 'API 版本']) {
      assert.ok(overviewText.includes(row), `基本信息要有「${row}」`);
    }
    assert.ok(!overviewText.includes('加载于'), '加载时间归审计页，不上概览');
    assert.ok(!overviewText.includes('最近变更'), '不能再用会误导的「最近变更」');
    // 装上之后才有的事实全部在审计页：来源、加载时间、入口、声明的能力面。
    await page.click('[data-plugin-tab="audit"]');
    await page.waitForTimeout(150);
    const auditText = await page.locator('[data-plugin-panel-body]').innerText();
    for (const row of ['来源', '加载于', '文件修改于', '入口', '权限', '钩子']) {
      assert.ok(auditText.includes(row), `审计页要有「${row}」`);
    }
    await page.click('[data-plugin-tab="overview"]');
    await page.click('[data-plugin-tab="config"]');
    await page.waitForSelector('[data-plugins-view="detail"]:not([hidden]) #cfg__baseUrl', { timeout: 5000 });
    assert.equal(await page.locator('#cfg__baseUrl').inputValue(), 'http://127.0.0.1:3110');
    assert.equal(await page.locator('#cfg__timeoutMs').inputValue(), '1200');
    assert.equal(await page.locator('#pluginConfigTest').count(), 1, '配置区应有测试按钮');
    assert.equal(await page.locator('#pluginPersistMount').count(), 0, '配置页不再有单独「启用状态」区块');
    const head = await page.locator('[data-plugin-detail] .detail-head').elementHandle();
    const draft = await page.locator('#cfg__baseUrl').elementHandle();
    const loads = [];
    const record = request => {
      if (/\/api\/plugins\/demo-plugin(\/update)?$/.test(request.url())) loads.push(request.url());
    };
    page.on('request', record);
    try {
      await draft.fill('http://localhost:9876');
      await page.press('[data-plugin-tab="config"]', 'ArrowRight');
      await page.waitForSelector('[data-plugin-tab="audit"].is-active');
      await page.click('[data-plugin-tab="config"]');
      await page.waitForSelector('#cfg__baseUrl');
      assert.ok(await head.evaluate(node => node.isConnected), '切标签保留页头');
      assert.equal(await draft.inputValue(), 'http://localhost:9876');
      assert.deepEqual(loads, [], '同一个插件的标签切换不重读详情或更新接口');
      await draft.fill('http://127.0.0.1:3110');
    } finally {
      page.off('request', record);
    }
    await page.click('#pluginConfigTest');
    await page.waitForTimeout(250);
    const recorded = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    const call = recorded.requests.find((entry) => entry.method === 'POST' && entry.path === '/api/plugins/demo-plugin/test');
    assert.ok(call, '测试按钮应 POST /api/plugins/demo-plugin/test');
    assert.equal(call.body.config.timeoutMs, 1200);
    // 返回清单写空 sub：地址栏回到 #plugins，详情视图拆掉、清单重新可见。
    await page.click('[data-detail-back]');
    await page.waitForFunction(() => location.hash === '#plugins');
    assert.equal(await page.locator('[data-plugins-view="detail"]').isHidden(), true, '返回后回到清单');
    // 卡片动作条：配置在最前、卸载是项目自带的红边危险按钮。
    assert.equal(await page.locator('#pluginsList [data-plugin-config="demo-plugin"]').count(), 1, '卡片上应有「配置」按钮');
    assert.match(await page.getAttribute('#pluginsList [data-plugin-action="uninstall"]', 'class'), /\bdanger\b/, '卸载用红边危险按钮');
    // 点「配置」直接落详情页的配置标签。
    await page.click('#pluginsList [data-plugin-config="demo-plugin"]');
    await page.waitForFunction(() => location.hash === '#plugins/demo-plugin/config');
    await page.waitForSelector('[data-plugins-view="detail"]:not([hidden]) #cfg__baseUrl', { timeout: 5000 });
    assert.equal(await page.locator('[data-plugin-tab="config"].is-active').count(), 1, '「配置」落到配置标签');
    await page.click('[data-detail-back]');
    await page.waitForFunction(() => location.hash === '#plugins');
  });

  await test('Plugin market lists index entries and edits sources from the toolbar', async () => {
    await navigate('plugins');
    await page.click('[data-plugins-tab="market"]');
    await page.waitForSelector('[data-plugins-panel="market"]:not([hidden]) [data-tile-id="memory-boost"]');
    // 市场是插件页里的第二张卡：工具栏走 tableToolbarHtml，条目墙走 tile-list。
    assert.equal(await page.locator('[data-plugins-panel="market"] .card').count(), 1, '市场是一张卡');
    assert.equal(await page.locator('[data-plugins-panel="market"] .table-toolbar').count(), 1, '工具栏用 tableToolbarHtml');
    assert.equal(await page.locator('[data-plugins-panel="market"] .tile-list [data-tile-id]').count(), 3, '索引里三条都渲染出来');
    // 筛选只在数据支持时出现：两条源 → 源筛选，索引里有分类 → 分类筛选，有条目 → 排序。
    assert.deepEqual(
      await page.$$eval('[data-plugins-panel="market"] .table-filter', (nodes) => nodes.map((node) => node.dataset.filter)),
      ['marketSource', 'marketCategory', 'marketSort'], '源 / 分类 / 排序三个筛选',
    );
    // 已装且索引里有更新版本的给「更新」，没装的给「安装」。
    assert.equal(await page.locator('[data-plugins-panel="market"] [data-market-update="demo-plugin"]').count(), 1, '已装且落后给更新');
    assert.equal(await page.locator('[data-plugins-panel="market"] [data-market-install="memory-boost"]').count(), 1, '没装给安装');
    // 详情对两种状态都给：没装进市场详情，装了的进本地面板。
    assert.equal(await page.locator('[data-plugins-panel="market"] [data-market-open-entry="memory-boost"]').count(), 1, '没装也给详情');
    assert.equal(await page.locator('[data-plugins-panel="market"] [data-market-open="demo-plugin"]').count(), 1, '装了的详情进本地面板');
    // 索引源弹窗：条目来自配置，可点选生效、可新增，保存统一走一个接口。
    await page.click('[data-market-sources]');
    await page.waitForSelector('#pluginMarketSources');
    assert.equal(await page.locator('#pluginMarketSources [data-market-source]').count(), 2, '两条索引源');
    assert.equal(await page.locator('#pluginMarketSources [data-market-source].is-active').count(), 1, '只有一条生效');
    await page.fill('#marketSourceInput', 'http://127.0.0.1:3899/added/index.json');
    await page.click('#pluginMarketSources [data-market-source-add]');
    try {
      await page.waitForFunction(() => document.querySelectorAll('#pluginMarketSources [data-market-source]').length === 3);
    } catch {
      const state = await page.evaluate(() => ({
        rows: document.querySelectorAll('#pluginMarketSources [data-market-source]').length,
        note: document.querySelector('[data-market-sources-note]')?.textContent ?? '',
        input: document.querySelector('#marketSourceInput')?.value ?? '',
      }));
      throw new Error(`添加索引源没有生效：${JSON.stringify(state)}`);
    }
    await page.click('#pluginMarketSources [data-market-sources-save]');
    try {
      await page.waitForFunction(() => !document.querySelector('#pluginMarketSources.open'));
    } catch {
      const state = await page.evaluate(() => ({
        note: document.querySelector('#pluginMarketSources [data-market-sources-note]')?.textContent ?? '',
      }));
      throw new Error(`保存索引源后弹窗没有关闭：${JSON.stringify(state)}`);
    }
    const saved = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    const call = saved.requests.filter((entry) => entry.method === 'POST' && entry.path === '/api/plugins/market/indexes').pop();
    assert.ok(call, '保存索引源应 POST /api/plugins/market/indexes');
    assert.equal(call.body.indexes.length, 3, '三条源一起提交');
    assert.equal(call.body.active, 'http://127.0.0.1:3899/index.json', '生效源跟着提交');
  });



  await test('Global config renders field rows with aligned labels', async () => {
    await hydrate('config');
    const geom = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#section-config [data-field-wrap]'));
      let worst = 0;
      for (const w of rows) {
        if (w.classList.contains('field-block--checklist') || w.classList.contains('field-block--table') || w.classList.contains('field-block--textarea')) continue;
        const l = w.querySelector('.field-label');
        const c = w.querySelector('.field-control');
        if (!l || !c) continue;
        const lb = l.getBoundingClientRect();
        const cb = c.getBoundingClientRect();
        worst = Math.max(worst, Math.abs((lb.top + lb.height / 2) - (cb.top + cb.height / 2)));
      }
      return { rows: rows.length, worst: Math.round(worst) };
    });
    assert.ok(geom.rows > 0, 'config page should render field rows');
    assert.ok(geom.worst <= 1, 'label and control centres must align, got ' + geom.worst + 'px');
  });

  await test('Config action rows keep one button height', async () => {
    await hydrate('config');
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('#section-config .form-actions')).map((row) => {
      const hs = Array.from(row.querySelectorAll('button')).map((b) => Math.round(b.getBoundingClientRect().height)).filter((h) => h > 0);
      return { cls: row.className, heights: [...new Set(hs)] };
    }));
    const mixed = rows.filter((row) => row.heights.length > 1);
    assert.deepEqual(mixed, [], 'every action row must use a single button height, got ' + JSON.stringify(mixed));
    assert.ok(rows.length > 0, 'expected at least one action row on config');
  });

  await test('行为按平台读写，条目上不再有默认行为', async () => {
    await hydrate('config');
    assert.equal(await page.locator('[data-config-section="behavior"]').count(), 0);
    // 行为不是全局配置项，也不挂在用户平台条目上：只有「平台 behavior 段 + 会话覆盖」两处。
    assert.equal(await page.locator('#runtimeDefaultSelect').count(), 0, '全局配置不再有默认行为下拉');

    await openPlatform('user:qq');
    const tabBar = await page.locator('[data-platform-tab="config"]').first().elementHandle();
    await page.click('[data-platform-tab="config"]');
    assert.ok(await tabBar.evaluate(el => el.isConnected), '平台详情切换保留标签栏');
    await page.waitForSelector('#platformConfigSave', { timeout: 5000 });
    assert.equal(await page.locator('#platformDefaultBehavior').count(), 0, '条目上不再有默认行为下拉');

    // 行为档案层已随统一会话模型删除：字段来自 /api/platforms/:id/behavior 的 spec，不再是 yml 档案。
    await page.click('[data-platform-tab="behavior"]');
    await page.waitForSelector('#platformBehaviorsHost #behaviorForm', { timeout: 5000 });
    await page.locator('#behaviorForm [data-field="nudgeChance"]').fill('0.35');
    await page.locator('#behaviorForm [data-action="submit"]').click({ force: true });
    await page.waitForTimeout(500);
    const saved = fixture.requests.filter((r) => r.method === 'PUT' && r.path === '/api/platforms/qq/behavior').at(-1)?.body;
    assert.equal(saved?.values?.nudgeChance, 0.35, '保存提交扁平值');
    assert.equal('prompt' in (saved ?? {}), false, '保存行为不携带提示词');
    // 还原出厂只动提示词：POST …/behavior/restore。
    await page.locator('#behaviorPromptCard [data-prompt-restore]').click({ force: true });
    await page.waitForTimeout(500);
    assert.ok(fixture.requests.some((r) => r.method === 'POST' && r.path === '/api/platforms/qq/behavior/restore'), '还原出厂提示词走 restore');
  });

  await test('Platform detail keeps the behavior panel and the prompt card apart', async () => {
    await openPlatform('user:qq');
    await page.click('[data-platform-tab="behavior"]');
    await reveal('#behaviorForm');
    assert.equal(await page.locator('#behaviorPromptSave').count(), 0, '提示词卡不再有独立保存按钮');
    // 平台话术卡与平台行为面板同在「行为表现」，但各自有自己的宿主与保存路径。
    assert.equal(await page.locator('#platformPromptCard').count(), 1, '平台话术卡在「行为表现」里');
    await page.waitForSelector('#platformPromptCard .prompt-card-body', { timeout: 5000 });
    // 分段体量行跟着正文一起出来：说清哪两层进唤醒提示、ondemand 有多少留在磁盘上。
    const sectionNote = await page.locator('#platformPromptSections').textContent();
    assert.match(sectionNote, /每轮投递 [\d,]+ 字/, '分段体量行给出每轮投递的字数');
    assert.match(sectionNote, /ondemand [\d,]+ 字/, '分段体量行给出留在磁盘上的体量');
    assert.doesNotMatch(sectionNote, /⚠️/, '分段结构合法时不报警');
    // 行为面板自带两组字段（表达面）；语感提示词是另一张 prompt 卡（编辑/保存/还原 + 与出厂比对都在卡里）。
    assert.equal(await page.locator('#behaviorPromptCard').count(), 1, '语感提示词是一张独立 prompt 卡');
    assert.equal(await page.locator('#behaviorPromptCard [data-prompt-body] .cm-content').count(), 1, '语感提示词正文在 prompt 卡里');
    assert.ok((await page.textContent('#behaviorPromptCard [data-prompt-body] .cm-content')).trim().length > 0, '提示词正文回填平台当前那一份');
    assert.match(await page.locator('#behaviorPromptCard [data-prompt-status]').textContent(), /字 · 与出厂一致/, '提示词卡显示与出厂的比对');
    assert.equal(await page.locator('#behaviorForm [data-field="commands"]').count(), 1, '行为字段来自行为 spec');
    // 两组字段各自是一张 surface 卡：边框、圆角、内边距来自卡片组件的变体，页面不再自绘。
    assert.ok(await page.locator('#platformBehaviorsHost .card--surface').count() >= 2, '分组字段都套在 surface 卡里');
    assert.ok(await page.locator('#platformBehaviorsHost .card').count() >= 2, '两组字段都套在卡片组件里');
    const groupGap = await page.$eval('#behaviorForm', (el) => parseFloat(getComputedStyle(el).rowGap) || 0);
    assert.ok(groupGap > 0, `字段分组之间留出间距（${groupGap}px）`);
  });

  await test('Platform detail opens the scheduling page with a preset select and per-field diffs', async () => {
    await openPlatform('user:qq');
    const reads = [];
    const count = request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'GET' && ['/api/platforms/registry', '/api/platforms/qq/scheduling',
        '/api/platforms/qq/behavior', '/api/platform/prompts/qq'].includes(path)) reads.push(path);
    };
    page.on('request', count);
    await page.click('[data-platform-tab="scheduling"]');
    await page.waitForSelector('#platformSchedulingHost #schedForm', { timeout: 5000 });
    // 面板先读接口再建表单：等预设下拉真的画出来，避免抓到「读取平台调度…」占位。
    await page.waitForSelector('#platformSchedulingHost #schedPreset', { timeout: 5000 });
    // 预设下拉三选一：两套预设 + 自定义；生效预设由后端按当前值算出来下发。
    assert.equal(await page.locator('#schedPreset').count(), 1, '调度页有档位下拉');
    const options = await page.$$eval('#schedPreset option', (nodes) => nodes.map((n) => n.value.toLowerCase()));
    assert.deepEqual(options, ['social-v2', 'social-v1'], '下拉只列可选档位；自定义由后端按当前值算出，不进选项');
    assert.match((await page.textContent('#schedEffective')).trim(), /当前生效：/, '生效档位来自后端');
    // 字段集来自后端 spec：预算组就在里面（发言上限只有这一处能改）。
    assert.equal(await page.locator('#schedForm [data-field="budget.sendPerMinute"]').count(), 1, '预算组渲染出发送减速阈值');
    const spinSections = page.locator('#schedForm details.settings-group').filter({ has: page.locator('[data-field^="spin."]') });
    assert.equal(await spinSections.count(), 3);
    await spinSections.nth(1).locator('summary').click();
    const interval = page.locator('#schedForm [data-field="spin.proactive.intervalMs.min"]');
    assert.equal(await interval.inputValue(), '30');
    await interval.fill('35');
    // 改一个字段 → 页面标未保存，保存时整表扁平值 + 当前档位一起提交。
    await page.locator('#schedForm [data-field="batch.quietMs"]').fill('2500');
    await page.click('[data-platform-tab="behavior"]');
    await page.waitForSelector('#behaviorForm');
    await page.locator('#behaviorForm [data-field="nudgeChance"]').fill('0.27');
    await page.click('[data-platform-tab="scheduling"]');
    await page.click('[data-platform-tab="behavior"]');
    assert.equal(await page.inputValue('#behaviorForm [data-field="nudgeChance"]'), '0.27');
    await page.click('[data-platform-tab="scheduling"]');
    assert.equal(await page.inputValue('#schedForm [data-field="batch.quietMs"]'), '2500');
    page.off('request', count);
    assert.deepEqual(reads.sort(), ['/api/platform/prompts/qq', '/api/platforms/qq/behavior', '/api/platforms/qq/scheduling']);
    assert.match((await page.textContent('#schedEffective')).trim(), /未保存|自定义/, '改了值就标未保存');
    await page.locator('#schedForm [data-action="submit"]').click({ force: true });
    await page.waitForTimeout(500);
    const saved = fixture.requests.filter((r) => r.method === 'PUT' && r.path === '/api/platforms/qq/scheduling').at(-1)?.body;
    assert.deepEqual(saved?.values?.['spin.proactive.intervalMs'], { min: 2100000, max: 5400000 });
    assert.equal(saved?.values?.['spin.idle.maxProbes'], 0);
    assert.equal(saved?.values?.['batch.quietMs'], 2500, '保存提交扁平值（键是 dotted 路径）');
    assert.equal(saved?.preset, 'social-v2', '保存带上当前预设');
  });

  await test('Platform detail splits the prompt card and the tool table across two tabs', async () => {
    await openPlatform('user:qq');
    await page.click('[data-platform-tab="behavior"]');
    await page.waitForSelector('#platformPromptCard .prompt-card-body', { timeout: 5000 });
    assert.equal(await page.locator('#platformSave').count(), 0, '平台机制说明卡不再自带独立保存按钮');
    assert.ok(await page.locator('#platformPromptCard [data-prompt-edit]').count() > 0, '平台提示词卡有编辑按钮');
    await page.click('[data-platform-tab="capabilities"]');
    await page.waitForSelector('[data-platform-panel-body] [data-table]', { timeout: 5000 });
    assert.ok(await page.locator('[data-platform-panel-body] [data-table]').count() > 0, '平台工具走表格组件');
    assert.equal(await page.locator('#platformPromptCard').count(), 0, '机制说明卡只在「行为表现」里');
  });

  await test('Platforms page lists both sides and hides the clean diagnostics card', async () => {
    await navigate('platforms');
    await page.waitForSelector('[data-tile-id="user:qq"]', { timeout: 5000 });
    // 整页是一张非折叠的清单卡：工具栏 + 两个普通下拉分组，分类不以卡片形式出现。
    assert.equal(await page.locator('#platformHost [data-platform-view="list"] > .card').count(), 1, '清单只有一张非折叠卡');
    assert.equal(await page.locator('#platformHost details.settings-group:not(.is-plain)').count(), 0, '清单里不再有折叠卡片');
    assert.equal(await page.locator('#platformToolbar [data-table-search]').count(), 1, '清单带搜索');
    assert.equal(await page.locator('#platformToolbar [data-table-refresh]').count(), 1, '清单带刷新');
    // 诊断为空时那一块是空的（fixture 的 diagnostics: []）。
    assert.equal(await page.locator('#platformDiagnostics [data-table]').count(), 0, '没有诊断时不渲染诊断表');
    assert.equal(await page.locator('[data-tile-id="user:qq"]').count(), 1, '用户平台在清单里');
    assert.equal(await page.locator('[data-tile-id="user:wx"]').count(), 1, '第二条用户实例也在清单里');
    assert.equal(await page.locator('[data-tile-id="agent:dsh"]').count(), 1, 'Agent 平台在清单里');
    assert.equal(await page.locator('[data-tile-id="agent:acp"]').count(), 1, '第二个 Agent 平台也在清单里');
    assert.equal(await page.locator('[data-platform-list] .tile--interactive').count(), 4, '每条注册的平台都是一张可点的卡片');
    assert.equal(await page.locator('#platformGroup-user, #platformGroup-agent').count(), 2, '两侧各一个分类分组');
    assert.equal(await page.locator('#platformGroup-user.is-plain, #platformGroup-agent.is-plain').count(), 2, '分组是普通下拉栏，不是卡片');
    // 条目徽标挂在卡片上：停用的实例不该看起来像在跑。
    const wx = page.locator('[data-tile-id="user:wx"]');
    assert.equal(await wx.locator('.tag').filter({ hasText: '已停用' }).count(), 1, '停用的实例在清单里标出');
    assert.equal(await page.locator('[data-tile-id="user:qq"] .tag').filter({ hasText: '已接管' }).count(), 1, '在跑的实例标出入站结论');
  });

  await test('Platform detail answers its questions with five tabs and one conclusion', async () => {
    await openPlatform('user:qq');
    // 页头那句话由注册表算好下发：前端不拼「能收能发 / 能发几种段」。
    const promise = (await page.textContent('[data-platform-view="detail"] .platform-promise')).trim();
    assert.match(promise, /^能收能发；能发 \d+ 种段；/, `结论行从能力事实开头：${promise}`);
    assert.deepEqual(await page.$$eval('[data-platform-tab]', (nodes) => nodes.map((node) => node.dataset.platformTab)),
      ['overview', 'config', 'capabilities', 'scheduling', 'behavior'], '用户平台：概览 / 配置 / 能力 / 调度机制 / 行为表现');
    assert.equal(await page.locator('[data-platform-tab="overview"].is-active').count(), 1, '默认落在概览');
    assert.equal(await page.locator('[data-platform-tab="advanced"]').count(), 0, '不再有「高级」标签');

    // 概览：整页一张大卡（页头与标签条也在卡里），卡内按「运行事实 / 运行状态」两段排。
    assert.equal(await page.locator('[data-platform-view="detail"] .detail-panel').count(), 1, '整页是一张大卡');
    assert.equal(await page.locator('[data-platform-view="detail"] .detail-panel > .detail-head').count(), 1, '页头就在这张卡里，卡外不留裸露底色');
    assert.equal(await page.locator('[data-platform-view="detail"] .detail-panel > .tabs').count(), 1, '标签条也在卡里');
    assert.deepEqual((await page.$$eval('[data-platform-panel-body] .detail-section-head h2', (nodes) => nodes.map((node) => node.textContent.trim()))).slice(0, 2),
      ['运行事实', '运行状态'], '运行事实在前，运行状态在后');
    // 运行事实是这一侧此刻在扛什么：承载会话 / 最近活动 / 平台工具。磁盘上「有没有 mechanics.md」
    // 与「行为按不按平台配置」都不再单独占卡 —— 前者只有用户平台成立，后者是标签页名字的复述。
    const factCards = await page.$$eval('[data-platform-panel-body] .detail-panel-card--metric', (nodes) => nodes.map((node) => ({
      title: node.querySelector('span')?.textContent?.trim(),
      value: node.querySelector('strong')?.textContent?.trim(),
      hint: node.querySelector('small')?.textContent?.trim(),
    })));
    assert.deepEqual(factCards.map((card) => card.title), ['承载会话', '最近活动', '动作能力'], '用户平台三张卡：会话、最近活动、动作能力');
    assert.equal(factCards[0].value, '3', '承载会话取运行期计数');
    assert.match(factCards[0].hint ?? '', /近 7 天活跃 2 个/, '脚注给活跃数');
    assert.match(factCards[1].value ?? '', /前$/, '最近活动是相对时间');
    assert.ok(!/话术与行为/.test(JSON.stringify(factCards)), '概览不再复述「话术与行为」');
    assert.equal(await page.locator('[data-platform-panel-body] .detail-panel-card--metric').count(), 3, '用户平台运行事实是三张小卡');
    // 同一行的小卡高度由网格拉伸决定：内容长短不再造成参差（逐行比对，不假设一行能摆下四张）。
    const cardRows = await page.$$eval('[data-platform-panel-body] .detail-panel-card--metric', (nodes) => {
      const byRow = new Map();
      for (const node of nodes) {
        const box = node.getBoundingClientRect();
        const key = Math.round(box.top);
        byRow.set(key, [...(byRow.get(key) ?? []), Math.round(box.height)]);
      }
      return [...byRow.values()];
    });
    assert.ok(cardRows.every((heights) => new Set(heights).size === 1), `同一行的小卡等高：${JSON.stringify(cardRows)}`);
    assert.equal(await page.locator('[data-platform-panel-body] [data-table]').count(), 0, '概览不用表格');

    await page.click('[data-platform-tab="capabilities"]');
    await page.waitForSelector('[data-platform-panel-body] [data-table]', { timeout: 5000 });
    // 能力页只摆结论：一组一张带边框小卡，工具表另起一段。
    assert.deepEqual((await page.$$eval('[data-platform-panel-body] .detail-section-head h2', (nodes) => nodes.map((node) => node.textContent.trim()))).slice(0, 2),
      ['能力清单', '声明的动作能力'], '能力页按「能力清单 / 平台工具」两段排');
    assert.deepEqual((await page.$$eval('[data-platform-panel-body] .card--surface .card-head > h4', (nodes) => nodes.map((node) => node.textContent.trim()))).slice(0, 3),
      ['发送能力', '接收能力', '不支持的消息段'], '能力清单按组摆结论');
    assert.ok(await page.locator('[data-platform-panel-body] .cap-pill').count() > 0, '每项是一条药丸（名字 + id）');
    // 能不能做是平台声明的事实，不是控制台能改的开关：结论里没有勾选框。
    assert.equal(await page.locator('[data-platform-panel-body] .cap-pill-row input, [data-platform-panel-body] .cap-pill-row select, [data-platform-panel-body] .cap-pill-row [role="switch"]').count(), 0, '能力清单只读');
    const sources = await page.$$eval('[data-platform-panel-body] .card--surface .card-head .tag', (nodes) => nodes.map((node) => node.textContent.trim()));
    assert.ok(sources.includes('内核段表 ∩ 平台声明') && sources.includes('平台声明'), `来源标签也由注册表给：${[...new Set(sources)].join('/')}`);
  });

  await test('Agent platform keeps the declaration matrix folded inside capabilities', async () => {
    await openPlatform('agent:dsh');
    assert.match(await page.textContent('[data-platform-view="detail"] .platform-promise'), /^装一份桥接预设；权限条目由执行体自带的目录提供；/,
      'Agent 结论行由它自己的声明拼出');
    assert.deepEqual(await page.$$eval('[data-platform-tab]', (nodes) => nodes.map((node) => node.dataset.platformTab)),
      ['overview', 'config', 'capabilities'], 'Agent 平台没有话术页');
    await page.click('[data-platform-tab="capabilities"]');
    await page.waitForSelector('[data-platform-panel-body] [data-table]', { timeout: 5000 });
    assert.deepEqual((await page.$$eval('[data-platform-panel-body] .card--surface .card-head > h4', (nodes) => nodes.map((node) => node.textContent.trim()))).slice(0, 2),
      ['效果', '工具模块'], '能力标签给两组结论');
    assert.equal(await page.locator('[data-platform-panel-body] .cap-pill-row input, [data-platform-panel-body] .cap-pill-row select').count(), 0, 'Agent 侧结论同样只读');

    // 逐条能力位降级到「能力 › 原始声明」，且默认折叠：主标签不拿它占地方。
    const raw = page.locator('details[data-collapse-id="platform-raw-agent-dsh"]');
    await raw.waitFor({ state: 'attached', timeout: 5000 });
    assert.equal(await raw.getAttribute('open'), null, '原始声明默认折叠');
    assert.match(await raw.locator(':scope > summary').textContent(), /原始声明/, '折叠标题说明这是原始声明');
    await raw.locator(':scope > summary').click();
    assert.equal(await raw.getAttribute('open'), '', '点开后展开');
    const rawText = await raw.textContent();
    assert.match(rawText, /能力位/, '展开后是逐条能力位');
    assert.doesNotMatch(rawText, /应用方式|对端权限档|提示注入通道/, '声明面只剩能力位，不再有应用方式与对端权限档');
  });

  await test('Navigation highlights the page a deep link lands on', async () => {
    assert.equal(await page.locator('#mainNav [data-view]').count(), 12, '三组下共 12 个入口：注入块独立成页');
    // 扁平分组不会再展开任何容器：深链落在「全局配置」时高亮项应当在侧边栏里直接可见。
    await navigate('config');
    assert.equal(await page.locator('#mainNav [data-view="config"].active').count(), 1, '导航高亮当前页');
    assert.ok(await page.locator('#mainNav [data-view="config"]').isVisible(), '高亮项在侧边栏里可见');
  });

  await test('Platform detail restores from a deep link and steps back', async () => {
    await navigate('platforms');
    // 深链直接带 sub 与 tab：刷新后应该落到同一个平台的同一个标签。
    await page.evaluate(() => { location.hash = '#platforms/agent:dsh/config'; });
    await page.waitForSelector('[data-platform-view="detail"]:not([hidden]) #platformConfigMount [data-field="cfg__baseUrl"]', { timeout: 5000 });
    assert.equal(await page.locator('[data-platform-tab="config"].is-active').count(), 1, '深链还原到配置标签');
    // 标签与返回都写地址栏：后退回清单，前进回同一个标签。
    await page.evaluate(() => history.back());
    await page.waitForSelector('[data-platform-view="list"]:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('[data-platform-view="detail"]').isHidden(), true, '后退回清单');
    await page.evaluate(() => history.forward());
    await page.waitForSelector('[data-platform-view="detail"]:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('[data-platform-tab="config"].is-active').count(), 1, '前进回同一个标签');
  });

  await test('User platform config is writable and carries the entry switch', async () => {
    await openPlatform('user:qq');
    await page.click('[data-platform-tab="config"]');
    await page.waitForSelector('#platformConfigMount [data-field="cfg__wsUrl"]', { timeout: 5000 });
    // 与 Agent 平台同一张表单：字段来自 configSchema，值来自注册表条目的那一份 config。
    assert.equal(await page.locator('#cfg__wsUrl').inputValue(), 'ws://127.0.0.1:3001');
    // 用户平台多一个条目级开关（不在 schema 里）：它决定这条实例装配不装配。
    assert.equal(await page.locator('[role="switch"][data-field="platformEnabled"]').count(), 1, '条目开关排在表单首位');
    assert.equal(await page.locator('#platformEnabled').getAttribute('aria-checked'), 'true', '启用的实例开关是开的');
    await page.locator('#cfg__wsUrl').fill('ws://127.0.0.1:3002');
    const patch = await clickWrite('#platformConfigSave', '/api/platforms/registry/user/qq/config', 'PATCH');
    assert.equal(patch.wsUrl, 'ws://127.0.0.1:3002', '保存提交改过的连接地址');
    assert.equal(patch.enabled, true, '条目开关随表单一起提交');
    // 保存成功后重新拉快照：标签留在配置页，字段显示刚写进去的值。
    await page.waitForFunction(() => document.getElementById('cfg__wsUrl')?.value === 'ws://127.0.0.1:3002', null, { timeout: 5000 });
  });

  await test('Agent platform config form covers connection fields only', async () => {
    await openPlatform('agent:dsh');
    await page.click('[data-platform-tab="config"]');
    await page.waitForSelector('#platformConfigMount [data-field="cfg__baseUrl"]', { timeout: 5000 });
    // 连接面由 configSchema 生成；模型选择搬到了同一页的模型卡，不再混进这张表单。
    assert.equal(await page.locator('[data-field="cfg__provider"], [data-field="cfg__model"], [data-field="cfg__reasoningEffort"]').count(), 0, '模型字段不再由 configSchema 生成');
    assert.equal(await page.locator('[role="switch"][data-field="cfg__allowRemote"]').count(), 1, '布尔字段走开关');
    await page.locator('#cfg__baseUrl').fill('http://127.0.0.1:3080');
    const patch = await clickWrite('#platformConfigSave', '/api/platforms/registry/agent/dsh/config', 'PATCH');
    // 补丁是整张表单的现值：写口按 schema 校验合并后的整份，只落盘这里给的键。
    assert.equal(patch.baseUrl, 'http://127.0.0.1:3080', '保存应提交改过的连接地址');
    assert.equal(patch.authPrefix, 'Bearer', '未改动的字段照旧提交现值');
    // 保存成功后重新拉快照：标签保留在配置页，字段显示刚写进去的值。
    await page.waitForFunction(() => document.getElementById('cfg__baseUrl')?.value === 'http://127.0.0.1:3080', null, { timeout: 5000 });
  });

  await test('Agent platform probe reports its conclusion in the overview', async () => {
    await openPlatform('agent:dsh');
    await page.waitForSelector('#platformProbe', { timeout: 5000 });
    await clickWrite('#platformProbe', '/api/platforms/registry/agent/dsh/probe');
    // 探活结论进注册表快照（entry.probe），刷新后由「默认与探活」卡画出来。
    await page.waitForFunction(() => document.querySelector('[data-platform-panel-body]')?.textContent.includes('上次探活通过'), null, { timeout: 5000 });
  });

  await test('Session detail run card saves preset / permission and no longer shows a behavior row', async () => {
    await navigate('sessions');
    await page.waitForSelector('#sessionList [data-manage-key="qq:group:100003"]');
    await page.click('#sessionList [data-manage-key="qq:group:100003"]');
    await page.waitForSelector('#detailAgentPreset');
    // 预设轴默认跟随（桥接预设），权限 inherit = 全局默认；行为只有一个入口（平台页），
    // 会话详情里既没有下拉也没有只读行。
    assert.equal(await page.locator('#detailAgentPreset').getAttribute('aria-checked'), 'false', '预设轴默认不勾「使用 Agent 默认预设」');
    assert.equal(await page.locator('#detailBehaviorReadonly').count(), 0, '会话详情不再展示行为行');
    assert.equal(await page.locator('#detailBehavior').count(), 0, '会话上不再有行为下拉');
    assert.equal(await page.locator('#detailPermission').inputValue(), 'inherit');
    await page.locator('#detailAgentPreset').click();
    assert.equal(await page.locator('#detailAgentPreset').getAttribute('aria-checked'), 'true', '点一下切到执行体默认预设（直通）');
    await page.selectOption('#detailPermission', 'read-only');
    assert.deepEqual(await clickWrite('#sessionDetailSave', '/api/sessions/qq%3Agroup%3A100003/profile', 'PATCH'), {
      agentPreset: 'agent-default', permission: 'read-only',
    }, '只提交改过的两项，不混入其它字段');
    await page.locator('#sessionDetailOverlay [data-modal-close]').first().click();
  });

  await test('Session detail is four cards with a run conclusion and folded danger', async () => {
    await navigate('sessions');
    await page.waitForSelector('#sessionList [data-manage-key="qq:group:123456789"]');
    await page.click('#sessionList [data-manage-key="qq:group:123456789"]');
    await page.waitForSelector('#detailAgentPreset');
    // 常驻卡是卡片组件的 surface 变体，标题在 .card-head 里（h4，弹窗标题已占 h3）。
    assert.deepEqual(await page.$$eval('#sessionDetailBody .session-detail-grid > .card--surface > .card-head > h4', (nodes) => nodes.map((node) => node.textContent.trim())),
      ['运行', '人格与提示', '唤醒与准入', '定时任务'], '定时任务与其他常驻卡共用组件');
    assert.equal(await page.locator('#detailDisplayName').count(), 0, '显示名不再有表单字段');
    await page.waitForSelector('#detailTasks .table-wrap');
    assert.ok(await page.locator('#detailTasks .table-wrap').evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.equal(await page.locator('#sessionDetailBody .card--surface:has(#detailTasks) [data-detail-nav="scheduler"]').count(), 1);
    assert.equal(await page.locator('[data-sessions-panel] p.meta:visible').count(), 1);
    const danger = page.locator('#sessionDetailBody details[data-collapse-id="session-danger"]');
    assert.equal(await danger.count(), 1, '危险操作是一张折叠卡');
    assert.equal(await danger.getAttribute('open'), null, '危险操作默认收起');
    // 执行体与工具面的正文不在会话里复述：正文只在「平台 › 该 Agent 平台 › 能力」。
    assert.equal(await page.locator('#sessionDetailBody [data-detail-form="agent"]').count(), 0, '详情不再挂执行体只读卡');
    // 「生效：预设 … · 行为 … · 权限 … · 模型 …」那行结论已删除：四条值各自在卡里，
    // 拼成一行的说法既重复又难读。
    assert.equal(await page.locator('#sessionDetailBody .detail-conclusion').count(), 0, '不再拼结论行');
    await page.locator('#sessionDetailOverlay [data-modal-close]').first().click();
  });

  await test('Session list rename writes the display name through the rename modal', async () => {
    await navigate('sessions');
    await page.waitForSelector('#sessionList [data-rename-key="qq:group:100003"]');
    await page.click('#sessionList [data-rename-key="qq:group:100003"]');
    await page.waitForSelector('#sessionRenameInput');
    assert.equal(await page.locator('#sessionRenameInput').inputValue(), '', '每次都从当前显示名开始改');
    await page.fill('#sessionRenameInput', '开发群');
    assert.deepEqual(await clickWrite('#sessionRenameSave', '/api/session/rename', 'POST'),
      { key: 'qq:group:100003', title: '开发群' }, '改名只交 key 与 title');
    await page.waitForFunction(() => document.querySelector('#sessionList [data-manage-key="qq:group:100003"]')?.closest('tr')?.textContent.includes('开发群'));
  });

  await test('Agent platform capability page lists executor modules read-only', async () => {
    // 执行体模块来自声明目录（注册表的 assets.tools），控制台只把名字摆成只读卡片。
    await openPlatform('agent:dsh');
    await page.click('[data-platform-tab="capabilities"]');
    await page.waitForSelector('[data-platform-panel-body] .cap-pill', { timeout: 5000 });
    const body = await page.locator('[data-platform-panel-body]').textContent();
    assert.match(body, /执行体模块/, '能力页把执行体模块作为一组列出');
    assert.match(body, /tool-fs/, '模块 id 直接来自 tools.yml');
    assert.equal(await page.locator('#platformToolSurface, #capabilitySave, #platformCapabilityList').count(), 0,
      '旧的工具面表与能力档编辑器都不存在了');
    assert.equal(await page.locator('[data-platform-panel-body] input[type="checkbox"], [data-platform-panel-body] [role="switch"]').count(), 0,
      '能力页只读：没有勾选框与开关');
    assert.equal(fixture.requests.filter((r) => r.path.startsWith('/api/runtime/')).length, 0,
      '控制台不再读写 /api/runtime/*');
  });

  await test('Agent platform becomes the default executor only after a successful probe', async () => {
    await openPlatform('agent:acp');
    await page.waitForSelector('#platformSetDefault', { timeout: 5000 });
    const body = await clickWrite('#platformSetDefault', '/api/config/runtime');
    assert.deepEqual(body, { defaultAgent: 'acp' }, '设为默认只提交 Agent 平台 id，不夹带其它配置');
    // 切换只落盘：本进程仍装配 dsh，于是「待重启」同时出现在详情与清单，外加一条可复查的诊断。
    await page.waitForFunction(() => document.querySelector('[data-platform-panel-body]')?.textContent.includes('已设为默认，重启后生效'), null, { timeout: 5000 });
    assert.equal(await page.locator('#platformSetDefault').count(), 0, '已设为默认的平台不再显示同一个按钮');
    // 诊断结论写在本平台的概览里（清单的诊断卡只收 error，这条是 warning）。
    assert.match(await page.textContent('[data-platform-panel-body]'), /active_pending_restart/, '配置面与运行期不一致时给一条诊断');
    // 徽标在清单页：返回后卡片应同时标出待重启与诊断。
    await page.click('[data-detail-back]');
    await page.waitForSelector('[data-platform-view="list"]:not([hidden])');
    assert.equal(await page.locator('[data-tile-id="agent:acp"] .tag').filter({ hasText: '待重启' }).count(), 1, '清单里标出待重启');
    assert.equal(await page.locator('[data-tile-id="agent:acp"] .tag').filter({ hasText: '警告' }).count(), 1, '清单卡片标出诊断结论');
  });

  await test('User instance becomes the default one from the instance card', async () => {
    await openPlatform('user:wx');
    // 概览把这三件事实分开写：条目开关、入站结论、出站实现。
    const overview = await page.textContent('[data-platform-panel-body]');
    assert.match(overview, /已停用/, '停用的实例在概览里写明不会装配');
    assert.match(overview, /插件 transport/, '出站写清楚走的是插件 transport');
    await page.waitForSelector('#platformSetUserDefault', { timeout: 5000 });
    const body = await clickWrite('#platformSetUserDefault', '/api/config/runtime');
    assert.deepEqual(body, { defaultUser: 'wx' }, '设为默认实例只提交实例 id');
    await page.waitForFunction(() => document.querySelector('[data-platform-panel-body]')?.textContent.includes('已设为默认，重启后生效'), null, { timeout: 5000 });
    assert.equal(await page.locator('#platformSetUserDefault').count(), 0, '已设为默认的实例不再显示同一个按钮');
    assert.match(await page.textContent('[data-platform-panel-body]'), /active_pending_restart/, '用户平台的默认实例与运行期不一致时也给一条诊断');
  });

  await test('Role creation, selection, clearing and silent-mode contracts', async () => {
    await navigate('persona');
    const sampleCard = page.locator('#roleList .tile').filter({ hasText: '小鲸鱼' }).first();
    await sampleCard.waitFor({ timeout: 5000 });
    const sampleDesc = await sampleCard.locator('.tile-desc').innerText();
    assert.match(sampleDesc, /^\d+ 字符 · /, '人格卡介绍应以「字符数 · 提示词摘要」开头');
    assert.ok(!sampleDesc.includes('来自') && !sampleDesc.includes('仅绑定'), '人格卡介绍不应再带来源说明');
    assert.equal(await sampleCard.locator('.tile-head small').count(), 0, '来源信息不再挤在标题行下');
    assert.equal(await sampleCard.locator('.tile-desc').getAttribute('title'), null, '人格卡介绍不挂悬停信息框');
    const descBox = await sampleCard.locator('.tile-desc').evaluate((node) => ({ height: node.clientHeight, line: Number.parseFloat(getComputedStyle(node).lineHeight) || 0 }));
    assert.ok(descBox.line > 0 && descBox.height <= descBox.line * 2 + 2, '人格卡介绍最多两行');
    const gaps = await sampleCard.evaluate((card) => {
      const head = card.querySelector('.tile-head').getBoundingClientRect();
      const desc = card.querySelector('.tile-desc').getBoundingClientRect();
      const actions = card.querySelector('.tile-actions .btn').getBoundingClientRect();
      return { top: desc.top - head.bottom, bottom: actions.top - desc.bottom };
    });
    assert.ok(Math.abs(gaps.top - gaps.bottom) <= 1.5, `介绍上下间距应一致：${gaps.top}/${gaps.bottom}`);
    assert.match(sampleDesc, /性格.*说话风格/, '摘要应继续展示下一段，换行合并为空格');
    const linked = page.locator('#roleList [data-tile-id="温柔助手"]');
    assert.equal(await linked.locator('.tile-title-row .tag').innerText(), '读书会');
    assert.equal(await sampleCard.locator('[data-act="sync"]').count(), 0);
    assert.equal(await sampleCard.locator('.btn.small.danger[data-act="delete"]').count(), 1);
    assert.equal(await page.locator('#roleList [data-act="delete"]:not(.danger)').count(), 0);
    assert.equal(await page.locator('#roleList [data-act="restore"]').count(), 0);
    const [syncRequest] = await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/plugin-api/book/role-sync'),
      linked.locator('[data-act="sync"]').click(),
    ]);
    assert.deepEqual(syncRequest.postDataJSON(), { ref: 'ref-温柔助手', revision: 'r1' });
    const bottoms = await page.locator('#roleList .tile').evaluateAll(cards => cards.map(card => {
      const actions = card.querySelector('.tile-actions');
      return card.getBoundingClientRect().bottom - actions.getBoundingClientRect().bottom;
    }));
    assert.ok(Math.max(...bottoms) - Math.min(...bottoms) < 1, '各卡按钮行都应贴底');
    const localCard = page.locator('#roleList .tile').filter({ hasText: '小鲸鱼' }).first();
    await localCard.locator('.tile-desc').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    assert.equal(await page.locator('#personaNameBlock .field-req').count(), 0);
    assert.ok(await page.$eval('#personaName', input => input.required &&
      input.getBoundingClientRect().top >= input.labels[0].getBoundingClientRect().bottom));
    assert.equal(await page.locator('#personaName').inputValue(), '小鲸鱼', '点卡片介绍也应打开对应人格');
    await page.locator('#personaCancel').click();
    await page.waitForSelector('#personaEditor.open', { state: 'detached', timeout: 5000 });
    // 新建人格走弹窗：人格名 + 提示词编辑器（弹窗关闭后列表里出现新卡）。
    await page.locator('#roleNew').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    await page.locator('#personaName').fill('契约测试角色');
    await page.locator('#personaEditor .cm-content').first().click();
    await page.keyboard.type('温柔、有耐心，回答简洁。');
    const [createRequest, createResponse] = await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/roles/create' && r.method() === 'POST'),
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/create' && r.request().method() === 'POST'),
      page.locator('#personaSave').click(),
    ]);
    assert.equal(createResponse.status(), 200);
    // 生效方式已搬到「全局配置 › 人格提示词」：保存人格卡不再自带 apply，由后端取全局默认。
    assert.deepEqual(JSON.parse(createRequest.postData() || '{}'), { name: '契约测试角色', content: '温柔、有耐心，回答简洁。' });
    const [defaultRequest] = await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/config/role-default' && r.method() === 'POST'),
      page.locator('#roleList .tile').filter({ hasText: '契约测试角色' }).locator('[data-act="default"]').click(),
    ]);
    assert.deepEqual(JSON.parse(defaultRequest.postData() || '{}'), { value: '契约测试角色' });
    await page.waitForFunction(() => document.querySelector('#roleList .tile strong')?.textContent === '契约测试角色');
    // 清除默认人格走全局配置页的下拉（空选项 = 不挂人格卡）。
    await navigate('config');
    const roleOptions = await page.$$eval('#roleDefaultSelect option', (els) => els.map((el) => el.textContent));
    assert.ok(roleOptions.includes('契约测试角色'), '默认人格下拉应列出普通人格');
    await page.selectOption('#roleDefaultSelect', '');
    assert.deepEqual(await saveBarWrite('/api/config/role-default'), { value: '' });
    // 手动静默按钮在总览页；这里只校验表单契约与按钮可用，实际写请求由后端测试覆盖。
    await reveal('#silentToggle');
    assert.equal(await page.evaluate(() => document.getElementById('silentToggle').disabled), false);
    assert.equal((await page.textContent('#silentToggle')).trim(), '开启手动静默');
    assert.equal(await page.evaluate(() => document.getElementById('manualSilenceStages').querySelectorAll('input[type="checkbox"]').length), 5);
    assert.deepEqual(await page.evaluate(async () => {
      const res = await fetch('/api/role-mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'silent',
          silent: {
            mode: 'full',
            stages: { passive: true, proactive: true, scheduledAi: true, scheduledText: true, pluginTasks: true },
            adminApplies: false,
            recordMessages: true,
            catchUp: true,
          },
        }),
      });
      return { ok: res.ok, body: await res.json() };
    }), { ok: true, body: { ok: true } });
    assert.deepEqual(await page.evaluate(async () => {
      const res = await fetch('/api/role-mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'active' }),
      });
      return { ok: res.ok, body: await res.json() };
    }), { ok: true, body: { ok: true } });
  });

  await test('Admin list save contract', async () => {
    await navigate('config');
    await page.locator('[data-config-section="security"]').click();
    // 字段语义：这是全局唯一的所有者（owner），不是管理员列表里的管理员。
    assert.equal((await page.locator('[data-field-wrap="owner"] .field-label').innerText()).trim(), '所有者地址');
    // 点「添加管理员」必须真的出现一行：表格 rows 只吃单元格数组，直接塞 <tr> 字符串会在有行时抛错。
    await page.locator('#adminAdd').click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#adminTableHost tbody tr').count(), 1, '点「添加管理员」应出现一行');
    assert.equal(await page.locator('[data-admin-field="qq"]').count(), 1, '新行应带管理员地址输入框');
    await page.locator('[data-admin-remove]').click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#adminTableHost tbody tr').count(), 0, '移除后应回到空表');
    await fill('owner', '100001');
    assert.deepEqual(await clickWrite('#wlSave', '/api/whitelist'), { owner: '100001', admins: [] });
    await check('secInterceptNotify', false);
    assert.deepEqual(await saveBarWrite('/api/security'), { interceptNotify: false });
  });

  // 全局准入不能只靠右下角浮层保存：卡片自己有保存按钮，改完当场落盘。
  await test('Global access card saves from its own button', async () => {
    await navigate('config');
    await page.locator('[data-config-section="access"]').click();
    await page.waitForFunction(() => document.getElementById('accessPassiveEntries')?.value.includes('123456789'));
    await page.locator('#accessPassiveEntries').fill('qq:group:123456789\nqq:group:200002');
    const body = await clickWrite('#globalAccessSave', '/api/access', 'PATCH');
    assert.equal(body.passive.mode, 'allow');
    assert.deepEqual(body.passive.entries, ['qq:group:123456789', 'qq:group:200002']);
    await page.waitForFunction(() => /已保存/.test(document.getElementById('globalAccessSaveMsg')?.textContent || ''));
  });

  // 会话弹窗的权限条目必须与全局配置页同一套措辞：条目名来自执行体目录，不再有总开关与限时授权。
  await test('Session permission entries mirror global wording', async () => {
    await navigate('sessions');
    await page.waitForSelector('#sessionList [data-manage-key="qq:group:123456789"]');
    await page.click('#sessionList [data-manage-key="qq:group:123456789"]');
    await page.waitForSelector('#detailPermission');
    const readOptions = () => page.locator('#detailPermission option').evaluateAll((nodes) => nodes.map((node) => ({
      value: node.value,
      label: node.textContent.trim(),
    })));
    const sessionOptions = await readOptions();
    assert.deepEqual(sessionOptions.map((o) => o.value), ['inherit', 'read-only', 'workspace-write', 'danger-full-access'], '目录三项全部可选，inherit 排在最前');
    assert.match(sessionOptions[0].label, /^跟随全局默认（只读）$/, 'inherit 项的文案带全局默认条目');
    assert.deepEqual(sessionOptions.slice(1).map((o) => o.label), ['只读', '工作区写入', '完全访问'], '条目措辞与目录标签一致');
    await page.locator('#sessionDetailOverlay [data-modal-close]').first().click();

    await navigate('config');
    await page.locator('[data-config-section="security"]').click();
    // 全局默认条目用后端下发的 options / labels 铺选项：页面不自带第二份档位表。
    await page.waitForFunction(() => document.getElementById('permissionDefault')?.options.length === 4);
    const defaultOptions = (await page.locator('#permissionDefault option').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()))).slice(1);
    assert.deepEqual(defaultOptions, ['只读', '工作区写入', '完全访问'], '全局默认条目用同一套标签');
    assert.equal(await page.locator('#permissionDefault').inputValue(), 'read-only', '回填当前默认条目');
    assert.equal(await page.locator('#permissionAllowFull, #permissionTtl').count(), 0, '总开关与限时授权已随权限模型删除');
    // 改一档再存：保存条只在确有未保存修改时才可点。
    await page.locator('#permissionDefault').selectOption('danger-full-access');
    assert.deepEqual(await saveBarWrite('/api/config/permission'), { default: 'danger-full-access' }, '写口径只有 default 一项');
  });

  // state/ 的 ACL 收紧需要管理员权限，未提权时桥接会明确报告 hardened:false。
  // 控制台必须把这件事**显式**呈现（含可复制的提权命令），而不是让用户以为已经安全；
  // 用户按提示处理后点「重新检测」应当转为成功态。
  await test('Unhardened state directory surfaces a warning with the exact command', async () => {
    await navigate('config');
    await page.locator('[data-config-section="security"]').click();
    await page.waitForFunction(() => document.getElementById('stateDirWarn')?.hidden === false);
    const shown = await page.evaluate(() => ({
      path: document.getElementById('stateDirPath').textContent,
      cmd: document.getElementById('stateDirCmd').textContent,
    }));
    assert.match(shown.path, /state/, '应当显示 state 目录路径');
    assert.match(shown.cmd, /icacls/, '应当给出可复制的提权命令');
    // 只验证按钮确实发起「重新检测」请求，**不**写进/触发 baseline 的写载荷契约
    // （baseline 记录的是改版前控制台的表单写载荷，这条不算表单写）。
    await page.waitForFunction(() => document.getElementById('stateDirReharden') !== null);
    const [request] = await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/security' && r.method() === 'POST'),
      page.click('#stateDirReharden'),
    ]);
    assert.deepEqual(JSON.parse(request.postData() || '{}'), { rehardenStateDir: true });
    await page.waitForFunction(() => document.getElementById('stateDirWarn')?.hidden === true);
  });

  await test('Global config no longer edits the send limit', async () => {
    await navigate('config');
    await page.locator('[data-config-section="runtime"]').click();
    assert.equal(await page.locator('#sendLimitMin').count(), 0, '发言上限不在全局配置页改');
    assert.equal(await page.locator('#sendLimitHour').count(), 0, '发言上限不在全局配置页改');
    assert.equal(await page.locator('#sendLimitHits').count(), 0, '发言上限卡已从全局配置页移除');
  });

  await test('Test message and AI notification reach only the mock endpoints', async () => {
    if (!original) { await navigate('operations'); await page.click('#opsTabs [data-tab=actions]'); }
    await fill('tsKey', 'qq:group:123456789');
    await fill('tsMsg', '离线测试，不会发往 QQ。');
    assert.deepEqual(await clickWrite('#tsSend', '/api/test-send'), { key: 'qq:group:123456789', message: '离线测试，不会发往 QQ。' });
    await fill('aiNotifyKey', 'qq:private:100001');
    await fill('aiNotifyMessage', '离线提醒，不会发往 DSH。');
    assert.deepEqual(await clickWrite('#aiNotifySend', '/api/console/notify-ai'), { key: 'qq:private:100001', message: '离线提醒，不会发往 DSH。' });
  });

  if (record) {
    assert(results.every(x => x.ok), 'Cannot record a baseline from a failed suite');
    await writeFile(baselinePath, JSON.stringify(fixture.requests, null, 2) + '\n');
    console.log(`${acceptContracts ? 'Accepted current console contracts' : 'Recorded original API contracts'}: ${baselinePath} (${fixture.requests.length} entries)`);
  } else await test('All submitted payloads exactly match the pre-redesign console baseline', async () => {
    const expected = JSON.parse(await readFile(baselinePath, 'utf8'));
    assert.deepEqual(fixture.requests, expected);
  });

  await test('Market shows stale entries immediately, follows refresh once and preserves results on failure', async () => {
    const probe = await context.newPage();
    probe.setDefaultTimeout(5000);
    const modes = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    try {
      await probe.route('**/api/plugins/market?*', async route => {
        const params = new URL(route.request().url()).searchParams;
        const mode = params.has('wait') ? 'wait' : params.has('refresh') ? 'refresh' : 'read';
        modes.push(mode);
        if (mode === 'wait') await gate;
        if (mode === 'refresh') return route.fulfill({ json: { ok: false, error: 'offline' } });
        const stale = mode === 'read';
        const source = params.get('source');
        const entry = { name: 'shared-test', title: stale ? '上次索引' : '新版索引', version: '1.0.0' };
        await route.fulfill({ json: { ok: true, source, stale, refreshing: stale, entries: [entry] } });
      });
      await probe.goto(fixture.url + '/#plugins');
      await probe.click('[data-plugins-tab="market"]');
      const tile = probe.locator('[data-plugins-panel="market"] [data-tile-id="shared-test"]');
      await tile.waitFor();
      assert.match(await tile.innerText(), /上次索引/);
      assert.equal(await probe.locator('#pluginMarketStale').count(), 0);
      await probe.fill('#marketSearch', 'shared');
      release();
      await probe.waitForSelector('[data-plugins-panel="market"] .tile:has-text("新版索引")');
      const refresh = probe.locator('[data-plugins-panel="market"] [data-table-refresh]');
      await refresh.click();
      await probe.waitForSelector('[data-plugins-panel="market"] [data-table-refresh]:enabled');
      assert.match(await tile.innerText(), /新版索引/);
      assert.equal(await probe.inputValue('#marketSearch'), 'shared');
      assert.deepEqual(modes, ['read', 'wait', 'refresh']);
    } finally {
      release();
      await probe.close();
    }
  });

  await test('Late responses from a previous market cannot replace the selected source', async () => {
    const probe = await context.newPage();
    probe.setDefaultTimeout(5000);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    try {
      await probe.route('**/api/plugins/market?*', async route => {
        const source = new URL(route.request().url()).searchParams.get('source');
        const slow = source.includes('/third/');
        if (slow) await gate;
        const name = slow ? 'late-plugin' : 'first-plugin';
        await route.fulfill({ json: { ok: true, source, entries: [{ name, version: '1.0.0' }] } });
      });
      await probe.goto(fixture.url + '/#plugins');
      await probe.click('[data-plugins-tab="market"]');
      await probe.waitForSelector('[data-market-install="first-plugin"]');
      const source = probe.locator('#marketSourceFilter');
      const first = await source.inputValue();
      const pending = probe.waitForRequest(r => new URL(r.url()).searchParams.get('source')?.includes('/third/'));
      await source.selectOption({ label: '第三方索引' });
      await pending;
      assert.equal(await probe.locator('[data-market-install="first-plugin"]').count(), 0);
      await source.selectOption(first);
      await probe.waitForSelector('[data-market-install="first-plugin"]');
      const done = probe.waitForResponse(r => new URL(r.url()).searchParams.get('source')?.includes('/third/'));
      release();
      await (await done).finished();
      await probe.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await source.inputValue(), first);
      assert.ok(await probe.locator('[data-market-install="first-plugin"]').isVisible());
      assert.equal(await probe.locator('[data-market-install="late-plugin"]').count(), 0);
    } finally {
      release();
      await probe.close();
    }
  });

  await test('Persona source filter combines with search and survives refresh', async () => {
    await navigate('persona');
    await page.waitForFunction(()=>document.querySelector('#roleListHint')?.textContent.includes('当前默认 未设置'));
    const filter = page.locator('#roleSourceFilter');
    const names = () => page.locator('#roleList .tile strong').allTextContents();
    await page.waitForSelector('#roleSourceFilter option[value="plugin:book"]', { state: 'attached' });
    assert.deepEqual(await filter.locator('option').allTextContents(), ['全部来源', '本地', '读书会']);
    const all = await names();
    await filter.selectOption({ label: '读书会' });
    assert.deepEqual(await names(), ['温柔助手']);
    await page.fill('#roleSearch', '小鲸鱼');
    assert.deepEqual(await names(), []);
    assert.match(await page.innerText('#roleListHint'), /匹配 0 \/ /);
    await filter.selectOption('local');
    assert.deepEqual(await names(), ['小鲸鱼']);
    await page.fill('#roleSearch', '');
    await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles'),
      page.click('#roleToolbar [data-table-refresh]'),
    ]);
    assert.equal(await filter.inputValue(), 'local');
    assert.deepEqual(await names(), all.filter(name => name !== '温柔助手'));
    await filter.selectOption('');
    assert.deepEqual(await names(), all);
  });

  // 插件详情是子路由：深链直接落到 #plugins/<id>，前进/后退跟得上。
  // 这里会多发两次 GET，所以放在契约基线比对之后。
  await test('Plugin detail restores from a deep link and steps back', async () => {
    await navigate('plugins');
    await page.evaluate(() => { location.hash = '#plugins/demo-plugin/config'; });
    await page.waitForSelector('[data-plugins-view="detail"]:not([hidden]) #cfg__baseUrl', { timeout: 5000 });
    assert.equal(await page.locator('[data-plugin-tab="config"].is-active').count(), 1, '深链还原到配置标签');
    assert.match(await page.textContent('[data-plugins-view="detail"] .detail-head-main h3'), /演示插件/, '页头写出插件名');
    await page.evaluate(() => history.back());
    await page.waitForSelector('[data-plugins-view="list"]:not([hidden])', { timeout: 5000 });
    assert.equal(await page.locator('[data-plugins-view="detail"]').isHidden(), true, '后退回清单');
    await page.evaluate(() => history.forward());
    await page.waitForSelector('[data-plugins-view="detail"]:not([hidden]) #cfg__baseUrl', { timeout: 5000 });
  });

  // 插件详情页头带完整的插件状态动作：启停 / 重载 / 卸载；与清单卡片同一组接口。
  await test('Plugin detail header carries the state actions and posts them', async () => {
    await navigate('plugins');
    await page.evaluate(() => { location.hash = '#plugins/demo-plugin'; });
    await page.waitForSelector('[data-plugins-view="detail"]:not([hidden]) .detail-head-actions', { timeout: 5000 });
    assert.deepEqual(await page.$$eval('[data-plugin-state]', (nodes) => nodes.map((node) => node.dataset.pluginState)),
      ['reload', 'disable', 'uninstall'], '页头三颗按钮：重载 / 停用 / 卸载');
    assert.match(await page.getAttribute('[data-plugin-state="uninstall"]', 'class'), /\bdanger\b/, '卸载用红边危险按钮');
    await page.click('[data-plugin-state="disable"]');
    await page.waitForSelector('[data-plugin-state="enable"]', { timeout: 5000 });
    const recorded = await (await fetch(`${fixture.url}/__fixture/requests`)).json();
    assert.ok(recorded.requests.some((entry) => entry.method === 'POST' && entry.path === '/api/plugins/demo-plugin/disable'),
      '点停用应 POST /api/plugins/demo-plugin/disable');
    assert.equal(await page.locator('[data-plugin-state="uninstall"]').count(), 1, '状态变了按钮不丢');
  });

  // 会话详情的「运行」卡要写出这一条生效的行为层（平台默认 / 会话覆盖），不能只显示一个破折号；
  // “人格”下拉每次打开都重读目录——人格页新建卡后回来立刻能看到，不需要刷新页面。
  // 这段带写请求，所以必须放在契约基线比对之后。
  await test('Session detail re-reads the persona catalog after creating one on the persona page', async () => {
    const openDetail = async () => {
      await navigate('sessions');
      await page.waitForSelector('#sessionList [data-manage-key]');
      await page.locator('#sessionList [data-manage-key]').first().click();
      await page.waitForSelector('#detailPersonaName');
    };
    const closeDetail = () => page.locator('#sessionDetailOverlay [data-modal-close]').first().click();
    const personaNames = () => page.locator('#detailPersonaName option').allTextContents();

    await openDetail();
    const before = await personaNames();
    await closeDetail();

    const created = '会话下拉回归卡';
    await navigate('persona');
    await page.waitForSelector('#roleNew');
    await page.locator('#roleNew').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    await page.locator('#personaName').fill(created);
    await page.locator('#personaEditor .cm-content').first().click();
    await page.keyboard.type('仅用于下拉刷新回归');
    const [createRes] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/roles/create' && r.request().method() === 'POST'),
      page.locator('#personaSave').click(),
    ]);
    assert.equal(createRes.status(), 200);
    await page.waitForFunction((n) => [...document.querySelectorAll('#roleList .tile strong')].some((el) => el.textContent === n), created);

    await openDetail();
    const after = await personaNames();
    assert.equal(before.some((label) => label.includes(created)), false, '新建前不应该已经在这张卡');
    assert.ok(after.some((label) => label.includes(created)), '新建的人格卡不用刷新页面就该出现在会话下拉里');

    // 收拾现场：回人格页删掉这张回归卡，不影响后面的用例。
    await closeDetail();
    await navigate('persona');
    await page.locator('#roleList .tile').filter({ hasText: created }).locator('[data-act="edit"]').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/roles/delete'),
      page.locator('#personaDelete').click(),
    ]);
  });

  if (!original) await test('Token usage panel renders totals, per-conversation and per-turn cost', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('overview');
    await page.waitForFunction(() => document.getElementById('metricUsageTokens')?.textContent !== '—');

    // 四个总览指标
    assert.match((await page.textContent('#metricUsageCost')).trim(), /^¥\d/, '总花费应渲染成货币金额');
    assert.match((await page.textContent('#metricUsageTokens')).trim(), /\d/, '累计 token 应有数值');
    assert.match((await page.textContent('#metricUsageHitRate')).trim(), /%$/, '缓存命中率应为百分比');
    assert.match((await page.textContent('#metricUsagePerTurn')).trim(), /^¥\d/, '平均每轮应为货币金额');

    // 按会话（平台 / 类型）：平台与类型是两列独立维度，ID 单独一列
    const conversations = await page.textContent('#usageConversations');
    assert.match(conversations, /123456789/, '按会话表应列出群会话');
    assert.match(conversations, /100001/, '按会话表应列出私聊会话');
    assert.match(conversations, /黑话学习/, '按会话表应列出内部（黑话学习）用量');
    assert.match(conversations, /群聊/, '类型列应把 group 画成群聊');
    assert.match(conversations, /私聊/, '类型列应把 private 画成私聊');
    assert.match(conversations, /未归属/, '没有平台前缀的键应标成未归属，而不是替它猜一个 qq');
    assert.match(conversations, /¥/, '按会话表应显示花费列');
    assert.match(conversations, /未命中输入/, '按会话表应拆分缓存命中 / 未命中');
    assert.match(conversations, /lark/, '第二个平台应出现在平台列');

    // 平台汇总挂在按会话表里（工具栏上方），内容跟着这张表的平台筛选走
    assert.equal(await page.locator('#usagePlatformSplit').count(), 1, '平台汇总行应挂在按会话卡里');
    const splitText = (await page.textContent('#usagePlatformSplit')) || '';
    assert.match(splitText, /全部平台/, '未选平台时给各平台合计，而不是逐个列出');
    assert.match(splitText, /¥/, '平台汇总应显示金额合计');
    const legendText = (await page.textContent('#usageChartLegend')) || '';
    assert.match(legendText, /QQ/, '图例应列出 QQ');
    assert.match(legendText, /lark/, '图例应列出第二个平台');

    // 会话名是链接：点它跳到「会话与审批」，并把搜索框预填成这个 key
    await page.click('#usageConversations [data-open-session="qq:group:123456789"]');
    await page.waitForFunction(() => location.hash === '#sessions');
    await page.waitForFunction(
      () => (document.querySelector('[data-sessions-panel="sessions"] [data-table-search]')?.value || '') === 'qq:group:123456789',
    );
    const beforeRefresh = await page.locator('#sessionList [data-table-search]').elementHandle();
    await page.click('#sessionList [data-table-refresh]');
    await page.waitForFunction((el) => !el.isConnected, beforeRefresh);
    assert.equal(
      await page.inputValue('[data-sessions-panel="sessions"] [data-table-search]'),
      'qq:group:123456789',
      '从用量跳转后刷新会话列表时应保留搜索条件',
    );
    await navigate('overview');
    await page.waitForFunction(() => (document.getElementById('usageConversations')?.textContent || '').includes('123456789'));

    // 平台筛选：只留该平台的行（其余行用 hidden 收起，不重建 DOM）
    await page.selectOption('#usageConversations [data-filter="platform"]', 'lark');
    await page.waitForFunction(() => {
      const shown = [...document.querySelectorAll('#usageConversations tbody tr[data-filter-platform]')]
        .filter((tr) => !tr.hidden);
      return shown.length > 0 && shown.every((tr) => tr.dataset.filterPlatform === 'lark');
    });
    // 平台汇总跟着筛选走：选 lark 时只剩 lark 的数字
    await page.waitForFunction(() => {
      const text = document.getElementById('usagePlatformSplit')?.textContent || '';
      return text.includes('lark') && !text.includes('全部平台');
    });
    await page.selectOption('#usageConversations [data-filter="platform"]', 'all');
    await page.waitForFunction(() => (document.getElementById('usagePlatformSplit')?.textContent || '').includes('全部平台'));

    // 三张表统一由表格组件渲染（工具栏 / 分页都在组件内）
    assert.equal(await page.locator('#usageConversations [data-table]').count(), 1, '按会话表应使用表格组件');
    assert.equal(await page.locator('#usageConversations [data-pager]').count(), 1, '按会话表应带分页');
    assert.equal(await page.locator('#usageRecent [data-table]').count(), 1, '最近流水应使用表格组件');

    // 价目表不在总览页：这里只剩一个跳转按钮，夹在「刷新」与「清空账本」之间，样式与刷新一致。
    const actionButtons = await page.$$eval('#section-usage-summary [data-usage-fields="actions"] button',
      (nodes) => nodes.map((node) => ({ id: node.id, cls: node.className })));
    assert.deepEqual(actionButtons.map((b) => b.id), ['usageRefresh', 'usagePricingJump', 'usageClear'], '价目表按钮在刷新与清空账本之间');
    assert.equal(actionButtons[1].cls, actionButtons[0].cls, '价目表按钮与刷新按钮同一样式');
    // 默认模型有价目：状态行照旧提示自动同步（没匹配上时才变成灰色提示）。
    await page.waitForFunction(() => document.getElementById('usageMsg')?.textContent.includes('每 3 秒自动同步'));

    // 下钻逐轮：会话选择器就在工具栏里，选中即加载（不再有「加载」按钮）
    await page.selectOption('#usageTurns [data-filter="key"]', 'qq:group:123456789');
    await page.waitForFunction(() => /#\d+/.test(document.getElementById('usageTurns')?.textContent || ''));
    const turns = await page.textContent('#usageTurns');
    assert.match(turns, /#42/, '逐轮明细应显示轮次编号');
    assert.match(turns, /步数/, '逐轮明细应显示步数');
    assert.match(turns, /空闲|高峰|跨时段/, '逐轮明细应标注峰谷时段');
    assert.match(turns, /¥/, '逐轮明细应显示每轮花费');
    assert.match(turns, /群聊/, '逐轮范围行应按「平台 · 类型 · id」显示，而不是原始 key');
    const turnScope = await page.textContent('#usageTurnScope');
    assert.match(turnScope, /QQ · 群聊 · 123456789/, '范围行应显示平台 · 类型 · id');
    assert.match(turnScope, /逐轮可核/, '范围行应给出可逐轮核对的金额');
    assert.match(turnScope, /已并入开场基线/, '范围行应单列出已并入开场基线的金额');
    assert.match(turnScope, /其中 1 轮金额来自开场基线/, '被基线覆盖的轮次数量要说清楚');
    // 被基线覆盖的那一轮：金额照常显示，但后面挂「含基线」标记（不能相加）
    assert.match(await page.textContent('#usageTurns'), /含基线/, '已并入基线的轮次要挂标记');
    assert.equal(await page.locator('#usageTurns .usage-cost-baseline').count(), 1, '只有被覆盖的那一轮带标记');
    assert.equal(await page.locator('#usageTurns [data-pager]').count(), 1, '逐轮明细应带分页');

    // 会话筛选与逐轮表同步
    assert.equal(await page.inputValue('#usageTurns [data-filter="key"]'), 'qq:group:123456789', '筛选器应跟随选中的会话');

    // 实时流水：接口给的是 time / step / 扁平桶，卡片必须按这三个字段取值
    assert.match(await page.textContent('#usageRecent'), /123456789/, '最近流水应列出采样');
    assert.match(await page.textContent('#usageRecent'), /群聊/, '最近流水应有类型列');
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll('#usageRecent tbody tr')];
      if (!rows.length) return false;
      return rows.every((tr) => {
        const cells = [...tr.children].map((td) => td.textContent.trim());
        // 时间列曾是固定破折号（读 e.at），步 / 未命中 曾恒为 0（读 e.steps / e.buckets）
        return cells[0] !== '—' && /^\d[\d,]*$/.test(cells[5]) && cells[6] !== '0';
      });
    }, null, { timeout: 5000 });
  });

  // 价目表：跟着全局配置里的默认模型匹配，没有平台 / 模型切换；单价在格子里改，
  // 高峰口径走「操作 › 编辑高峰」的弹窗，写进本机覆盖层。
  // 这段带写请求，所以放在契约基线比对之后。
  if (!original) await test('Pricing card follows the default model and only writes price overrides', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('overview');
    await page.waitForFunction(() => document.getElementById('usageMsg')?.textContent.includes('每 3 秒自动同步'));
    const costBefore = (await page.textContent('#metricUsageCost')).trim();

    // 总览「价目表」按钮 → 「全局配置 › 行为与模型」的最后一张卡（切标签 + 滚动都由路由负责）。
    await page.click('#usagePricingJump');
    await page.waitForFunction(() => location.hash.startsWith('#config'));
    await page.waitForFunction(() => document.querySelector('#configTabs [data-config-section="runtime"]')?.classList.contains('is-active'));
    await page.waitForFunction(() => {
      const card = document.getElementById('section-pricing');
      if (!card) return false;
      const top = card.getBoundingClientRect().top;
      return top >= -2 && top < 200;
    }, null, { timeout: 5000 });

    const card = '#section-pricing';
    assert.match(await page.textContent(card), /价目表/, '最后一张卡是价目表');
    assert.match(await page.textContent(`${card} [data-pricing-agent]`), /DSH/, '平台自动取活动 Agent 平台');
    assert.match(await page.textContent(`${card} [data-pricing-model]`), /deepseek-flash/, '模型自动取全局配置里的默认模型');
    assert.equal(await page.locator(`${card} [data-pricing-table] [data-table]`).count(), 1, '价目表用表格组件渲染');
    assert.equal(await page.locator(`${card} [data-pricing-table] [data-table-search]`).count(), 1, '工具栏带搜索');
    assert.equal(await page.locator(`${card} [data-pricing-table] [data-table-refresh]`).count(), 1, '工具栏带刷新');
    assert.equal(await page.locator(`${card} [data-price-row="deepseek-flash"] [data-price-peak]`).count(), 1, '高峰时段有编辑入口（操作列）');
    assert.equal(await page.locator(`${card} [data-price-row="deepseek-flash"] .row-actions`).count(), 1, '操作列用表格统一的 .row-actions');
    assert.equal(await page.locator(`${card} [data-pricing-scope]`).count(), 0, '不再有平台 / 模型的手动切换');

    // 默认模型命中申报价：结论行、来源与峰谷口径都只读展示。
    assert.match(await page.textContent(`${card} [data-pricing-status]`), /当前为|已匹配价目/);
    assert.match(await page.textContent(`${card} [data-pricing-source]`), /平台申报/);
    const flashRow = `${card} [data-price-row="deepseek-flash"]`;
    assert.equal(await page.inputValue(`${flashRow} [data-price-key="output"]`), '4', '输入框回填申报的输出价');
    assert.match(await page.textContent(flashRow), /工作日 09:00–12:00、14:00–18:00 ×2/, '峰谷列只展示口径');
    assert.match(await page.textContent(`${card} [data-pricing-policy]`), /非高峰单价.*按模型编辑高峰/, '口径提示写明可以按模型覆盖');

    // 账本里出现过、表里没有的模型：单独一行，并说清楚已经记了多少 token。
    const gapRow = `${card} [data-price-row="deepseek-chat-0715"]`;
    assert.match(await page.textContent(gapRow), /待补价目/, '没有价目的模型标出来');
    assert.match(await page.textContent(gapRow), /账本已记 51\.2k token/, '说明这部分 token 已经记着');
    assert.match(await page.textContent(`${card} [data-pricing-gap]`), /deepseek-chat-0715/);

    // 给它补上单价：只提交这个模型与改过的字段（没改的字段回落申报）。
    await page.fill(`${gapRow} [data-price-key="cacheMiss"]`, '2');
    await page.fill(`${gapRow} [data-price-key="output"]`, '8');
    const [saved] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/pricing' && r.request().method() === 'PUT'),
      page.click(`${card} #pricingSave`),
    ]);
    assert.equal(saved.status(), 200);
    assert.deepEqual(fixture.requests.at(-1)?.body, { models: { 'deepseek-chat-0715': { cacheMiss: 2, output: 8 } } }, '只提交补价的那个模型');
    await page.waitForFunction(() => document.getElementById('pricingSaveMsg')?.textContent.includes('已保存覆盖（1 个模型）'));
    await page.waitForFunction(() => (document.querySelector('#section-pricing [data-pricing-source]')?.textContent || '').includes('本机覆盖'));
    assert.doesNotMatch(await page.textContent(gapRow), /待补价目/, '补价后这一行不再缺价');

    // 已经记着的 token 按新表重算：总览的总花费与缺价提示当场变化，不需要重新记账。
    await navigate('overview');
    await page.waitForFunction((prev) => (document.getElementById('metricUsageCost')?.textContent || '').trim() !== prev, costBefore, { timeout: 5000 });
    assert.match((await page.textContent('#metricUsageCost')).trim(), /^¥\d/, '补价后总花费仍是金额');
    assert.doesNotMatch(await page.textContent('#usageConversations'), /没有价目/, '补价后不再提示缺价');

    // 恢复申报：删掉本机覆盖，金额与缺价提示一起回到原样。
    await navigate('config');
    await page.locator('[data-config-section="runtime"]').click();
    // 确认框由测试的 init 脚本同步点掉，所以监听必须先于触发器落地。
    const resetPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/pricing' && r.request().method() === 'DELETE');
    await page.click(`${card} #pricingReset`);
    const reset = await resetPromise;
    assert.equal(reset.status(), 200);
    await page.waitForFunction(() => (document.querySelector('#section-pricing [data-pricing-source]')?.textContent || '').includes('平台申报'));
    assert.equal(await page.inputValue(`${gapRow} [data-price-key="output"]`), '', '恢复后这一行又回到没有价目');
    assert.match(await page.textContent(gapRow), /待补价目/);
    await navigate('overview');
    await page.waitForFunction((prev) => (document.getElementById('metricUsageCost')?.textContent || '').trim() === prev, costBefore, { timeout: 5000 });

    // 另一侧：默认模型换成没价目的模型 → 同步那行换成灰色提示，卡片直说没匹配上。
    await fetch(`${fixture.url}/__fixture/pricing`, { method: 'POST', body: JSON.stringify({ defaultModel: 'deepseek-chat-0715' }) });
    try {
      await navigate('overview');
      await page.waitForFunction(() => /价目表/.test(document.getElementById('usageMsg')?.textContent || ''), null, { timeout: 6000 });
      const hint = await page.evaluate(() => ({ text: document.getElementById('usageMsg').textContent, cls: document.getElementById('usageMsg').className }));
      assert.doesNotMatch(hint.text, /每 3 秒自动同步/, '缺价时不再盖着「自动同步」说一切正常');
      assert.match(hint.text, /deepseek-chat-0715/, '提示点名没价的那个模型');
      assert.match(hint.text, /价目表/, '提示引导去配价目表');
      assert.equal(hint.cls, 'meta', '提示是灰色说明（不用成功 / 错误态）');

      await page.click('#usagePricingJump');
      await page.waitForFunction(() => (document.querySelector('#section-pricing [data-pricing-status]')?.textContent || '').includes('价目表里没有'));
      assert.match(await page.textContent(`${card} [data-pricing-status]`), /价目表里没有「deepseek-chat-0715」/, '卡片直说默认模型没匹配上');
      assert.equal(await page.locator(`${card} [data-price-row="deepseek-chat-0715"]`).count(), 1, '没匹配上时默认模型也占一行，就地可补价');
      assert.equal(await page.inputValue(`${gapRow} [data-price-key="output"]`), '', '没价目时单价框是空的，不显示一个假 0');
      assert.equal(await page.inputValue(`${flashRow} [data-price-key="output"]`), '4', '其他模型的价目不受影响');
    } finally {
      await fetch(`${fixture.url}/__fixture/pricing`, { method: 'POST', body: JSON.stringify({ defaultModel: 'deepseek-flash' }) });
    }
    await navigate('overview');
    await page.waitForFunction(() => document.getElementById('usageMsg')?.textContent.includes('每 3 秒自动同步'));
  });

  // 手动加模型与撤覆盖：申报里没有的 id 只能靠本机层报价；整段写入让「移除」不需要额外接口。
  if (!original) await test('Pricing card adds a model by hand and drops a local override', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('config');
    await page.locator('[data-config-section="runtime"]').click();
    const card = '#section-pricing';
    await page.waitForFunction(() => document.querySelectorAll('#section-pricing [data-price-row]').length >= 2);

    // 「添加模型」先给一行空白：id 可编辑，单价等填，保存前不落盘。
    await page.click(`${card} #pricingAdd`);
    const draft = `${card} [data-price-draft]`;
    assert.equal(await page.locator(draft).count(), 1, '点一下多一行草稿');
    await page.fill(`${draft} [data-price-id]`, 'deepseek-pro-legacy');
    await page.fill(`${draft} [data-price-key="cacheMiss"]`, '4.5');
    await page.fill(`${draft} [data-price-key="output"]`, '13.5');
    const [added] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/pricing' && r.request().method() === 'PUT'),
      page.click(`${card} #pricingSave`),
    ]);
    assert.equal(added.status(), 200);
    assert.deepEqual(fixture.requests.at(-1)?.body, { models: { 'deepseek-pro-legacy': { cacheMiss: 4.5, output: 13.5 } } }, '只提交新增那一行的单价');
    const addedRow = `${card} [data-price-row="deepseek-pro-legacy"]`;
    await page.waitForSelector(addedRow);
    assert.match(await page.textContent(addedRow), /本机覆盖/, '新增的模型标本机覆盖');
    assert.equal(await page.locator(draft).count(), 0, '保存后草稿行变成正式行');

    // 高峰口径：弹窗里用项目的时间组件与复选框组改，确定后表格当场显示，保存时随单价一起提交。
    await page.click(`${addedRow} [data-price-peak]`);
    await page.waitForSelector('#pricingPeakOverlay.open');
    assert.equal(await page.locator('#pricingPeakOverlay .time-field-text').count(), 4, '初值回填平台申报的两段（时间组件：开始 + 结束）');
    assert.equal(await page.locator('#pricingPeakOverlay input[name="pricingPeakWeekdays"]').count(), 7, '星期是一组可多选的复选框');
    // 清掉旧的两段，再添一段 10:00–12:00；星期只留周一，倍数 1.8。
    while (await page.locator('#pricingPeakOverlay [data-peak-del]').count()) {
      await page.click('#pricingPeakOverlay [data-peak-del] >> nth=0');
    }
    await page.click('#pricingPeakOverlay [data-peak-add]');
    await page.fill('#pricingPeakOverlay .time-field-text >> nth=0', '10:00');
    await page.fill('#pricingPeakOverlay .time-field-text >> nth=1', '12:00');
    for (const day of ['2', '3', '4', '5']) await page.uncheck(`#pricingPeakOverlay input[name="pricingPeakWeekdays"][value="${day}"]`);
    await page.fill('#pricingPeakOverlay #pricingPeakMultiplier', '1.8');
    await page.click('#pricingPeakOverlay [data-peak-apply]');
    assert.equal(await page.locator('#pricingPeakOverlay.open').count(), 0, '确定后弹窗关闭');
    assert.match(await page.textContent(addedRow), /周一 10:00–12:00 ×1\.8/, '表格当场显示新高口径');
    assert.match(await page.textContent(addedRow), /本机口径/, '本机改过的口径有标记，不与申报混在一起');
    const [withPeak] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/pricing' && r.request().method() === 'PUT'),
      page.click(`${card} #pricingSave`),
    ]);
    assert.equal(withPeak.status(), 200);
    assert.deepEqual(fixture.requests.at(-1)?.body, {
      models: { 'deepseek-pro-legacy': { cacheMiss: 4.5, output: 13.5, policy: { peakWindows: [[10, 12]], peakWeekdays: [1], peakMultiplier: 1.8 } } },
    }, '口径随单价一起提交（policy）');
    await page.waitForFunction(() => document.getElementById('pricingSaveMsg')?.textContent.includes('已保存覆盖'));

    // 行内「移除」：整段写入时这条不在补丁里，就等于撤掉。
    await page.click(`${addedRow} [data-price-drop="deepseek-pro-legacy"]`);
    const [dropped] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/pricing' && r.request().method() === 'PUT'),
      page.click(`${card} #pricingSave`),
    ]);
    assert.equal(dropped.status(), 200);
    assert.deepEqual(fixture.requests.at(-1)?.body, { models: {} }, '撤掉本机覆盖也要提交（否则撤不掉）');
    assert.equal(await page.locator(addedRow).count(), 0, '撤掉后这一行不再出现');
  });

  if (!original) await test('Token usage trend chart renders bars, tiers and range/metric switching', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await navigate('overview');
    try {
      await page.waitForFunction(() => document.querySelectorAll('#usageChart svg rect.usage-bar, #usageChart svg rect.usage-seg').length > 0, null, { timeout: 8000 });
    } catch {
      const dump = await page.evaluate(() => ({
        hours: document.querySelector('#usageChartControls [data-usage-hours].active')?.textContent,
        metric: document.querySelector('#usageChartControls [data-usage-metric].active')?.textContent,
        total: document.getElementById('usageChartTotal')?.textContent,
        hint: document.getElementById('usageChartHint')?.textContent,
        html: (document.getElementById('usageChart')?.innerHTML || '').slice(0, 160),
      }));
      throw new Error(`走势图未渲染：${JSON.stringify(dump)}`);
    }

    // 柱：花费视图默认按平台堆叠，峰谷改用背景带表达
    const bars = await page.evaluate(() => ({
      bars: document.querySelectorAll('#usageChart svg rect.usage-bar').length,
      segs: document.querySelectorAll('#usageChart svg rect.usage-seg').length,
      bands: document.querySelectorAll('#usageChart svg rect.usage-band-top').length,
      grid: document.querySelectorAll('#usageChart svg line.usage-grid').length,
      axis: document.querySelectorAll('#usageChart svg text.usage-axis').length,
      legend: document.getElementById('usageChartLegend')?.textContent || '',
    }));
    assert(bars.bars + bars.segs > 0, `走势图应画出柱子（${JSON.stringify(bars)}）`);
    assert(bars.bands > 0, '细粒度视图应把高峰画成背景带');
    assert.equal(bars.grid, 3, '应只留 3 条横向参考线（0 / ½ / 上限）');
    assert(bars.axis >= 5, '应有纵轴刻度与横轴时间标签');
    assert(/QQ/.test(bars.legend) && /lark/i.test(bars.legend), `图例应按平台分色（${bars.legend}）`);

    // 悬停提示：每个柱都要带 <title>，能读出该格的花费与时段
    const titles = await page.$$eval('#usageChart svg title', (nodes) => nodes.map((n) => n.textContent));
    assert(titles.length > 0, '每个格子都应带悬停提示');
    assert(titles.some((t) => /花费：¥/.test(t)), '提示里应包含该格花费');
    assert(titles.some((t) => /时段：高峰/.test(t)), '提示里应标注高峰时段');

    assert(titles.some((t) => /平台：/.test(t)), '提示里应列出该格的平台构成');

    // 汇总行与"图外还有多少"的说明
    assert.match(await page.textContent('#usageChartTotal'), /^¥\d/, '应显示窗口内合计花费');
    assert.match(await page.textContent('#usageChartHint'), /每格 \d+ 分钟/, '应说明每格代表多长时间');
    assert.match(await page.textContent('#usageChartHint'), /占累计/, '合计应带出「占累计多少」的比例');
    assert.match(await page.textContent('#usageChartNote'), /只有累计值/, '应说明时间轴之外还有多少花费（避免图合计 ≠ 总花费引起误解）');
    assert.match(await page.textContent('#usageChartNote'), /开场基线/, '应把差额拆成开场基线与已淘汰两部分');

    // 切范围：重新请求并按生产同一套桶宽阶梯换粒度
    // （24h→30min / 3d→2h / 7d→6h / 30d→24h，桶数始终 ≤ 48）
    await page.click('#usageChartControls [data-usage-hours="168"]');
    await page.waitForFunction(() => /每格 \d+ 分钟/.test(document.getElementById('usageChartHint')?.textContent || '')
      && document.querySelector('#usageChartControls [data-usage-hours="168"]')?.classList.contains('active'));
    assert.match(await page.textContent('#usageChartHint'), /每格 360 分钟/, '切到 7 天后桶宽变成 6 小时');

    // 粗桶会把高峰窗口整个包在中间 → 必须标『跨时段』（细桶边界对齐则不会，这也是真账本的行为）
    await page.click('#usageChartControls [data-usage-hours="720"]');
    await page.waitForFunction(() => /每格 \d+ 分钟/.test(document.getElementById('usageChartHint')?.textContent || '')
      && document.querySelector('#usageChartControls [data-usage-hours="720"]')?.classList.contains('active'));
    assert.match(await page.textContent('#usageChartHint'), /每格 1440 分钟/, '切到 30 天后桶宽变成 24 小时');
    // 整日桶：峰谷带会变成斑马线，所以不画；跨天分隔与抽稀刻度顶上
    const coarse = await page.evaluate(() => ({
      bars: document.querySelectorAll('#usageChart svg rect.usage-bar').length,
      segs: document.querySelectorAll('#usageChart svg rect.usage-seg').length,
      buckets: document.querySelectorAll('#usageChart svg rect.usage-hit').length,
      bands: document.querySelectorAll('#usageChart svg rect.usage-band-top').length,
      days: document.querySelectorAll('#usageChart svg line.usage-day-sep').length,
      axis: document.querySelectorAll('#usageChart svg text.usage-axis').length,
    }));
    assert.equal(coarse.bands, 0, '整日桶不画峰谷背景带');
    assert(coarse.days > 0, '30 天视图应画跨天分隔线');
    assert(coarse.buckets <= 48, `30 天视图的桶数仍受上限约束（实得 ${coarse.buckets}）`);

    // 切纵轴：不重新请求，直接重画成 token（堆叠成分变成 未命中/命中/输出）
    await page.click('#usageChartControls [data-usage-metric="tokens"]');
    assert.match(await page.textContent('#usageChartTotal'), /token/, '切到 token 后合计显示 token 数');
    assert.equal(await page.getAttribute('#usageChartControls [data-usage-metric="tokens"]', 'class'), 'tag active', 'token 按钮应处于选中态');
    const tokensView = await page.evaluate(() => ({
      legend: document.getElementById('usageChartLegend')?.textContent || '',
      segs: document.querySelectorAll('#usageChart svg rect.usage-seg-hit').length,
    }));
    assert(/未命中输入/.test(tokensView.legend) && tokensView.segs > 0, `token 视图应按 未命中/命中/输出 堆叠（${JSON.stringify(tokensView)}）`);
    await page.click('#usageChartControls [data-usage-metric="cost"]');
    assert.match(await page.textContent('#usageChartTotal'), /^¥\d/, '切回花费');

    // 回到 24 小时，避免影响后续断言
    await page.click('#usageChartControls [data-usage-hours="24"]');
    await page.waitForFunction(() => document.querySelector('#usageChartControls [data-usage-hours="24"]')?.classList.contains('active'));

    // 点柱子钻取：这一格由哪些会话构成
    await page.evaluate(() => {
      const svg = document.querySelector('#usageChart svg');
      const bar = svg.querySelector('rect.usage-bar, rect.usage-seg');
      const bx = Number(bar.getAttribute('x')) + Number(bar.getAttribute('width')) / 2;
      const hit = [...svg.querySelectorAll('rect.usage-hit')].find((h) => {
        const x = Number(h.getAttribute('x'));
        return bx >= x && bx <= x + Number(h.getAttribute('width'));
      });
      hit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await page.waitForFunction(() => {
      const el = document.getElementById('usageDrill');
      return el && !el.hidden;
    });
    const drillText = await page.textContent('#usageDrill');
    assert(/会话/.test(drillText) && /123456789/.test(drillText), `钻取应列出这一格的会话构成（${drillText.slice(0, 120)}）`);
    await page.click('#usageDrill [data-usage-drill-close]');
    await page.waitForFunction(() => document.getElementById('usageDrill')?.hidden === true);

    // 堆叠开关：关掉分平台后图例只剩总花费
    await page.click('#usageChartControls [data-usage-stack="none"]');
    assert.equal(await page.getAttribute('#usageChartControls [data-usage-stack="none"]', 'class'), 'tag active', '「合并」按钮应处于选中态');
    const merged = await page.evaluate(() => document.getElementById('usageChartLegend')?.textContent || '');
    assert(/花费/.test(merged) && !/Lark/.test(merged), `关掉分平台后图例只留总花费（${merged}）`);
    await page.click('#usageChartControls [data-usage-stack="platform"]');
    assert.equal(await page.getAttribute('#usageChartControls [data-usage-stack="platform"]', 'class'), 'tag active', '分平台按钮应恢复选中');
  });

  if (!original) await test('Mobile and tablet layouts have no document-level horizontal overflow', async () => {
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of views) {
        await navigate(view);
        const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
        assert(dimensions.document <= dimensions.viewport + 1, `${width}px / ${view}: ${JSON.stringify(dimensions)}`);
        if (artifacts && width === 390 && ['overview', 'config', 'scheduler'].includes(view)) {
          await mkdir(resolve(artifacts), { recursive: true });
          await page.screenshot({ path: resolve(artifacts, `mobile-${view}.png`), fullPage: true, animations: 'disabled' });
        }
      }
    }
  });

  if (!original) await test('Dark mode toggles, persists across reload and stays overflow-free', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const snapshot = () => page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem('qq-console-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      text: getComputedStyle(document.body).color,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      toggle: document.getElementById('themeToggle').getAttribute('aria-pressed'),
    }));
    const light = await snapshot();
    assert.equal(light.theme, 'light', '测试环境系统偏好为浅色，默认应为浅色');
    await page.locator('#themeToggle').click();
    const dark = await snapshot();
    assert.equal(dark.theme, 'dark');
    assert.equal(dark.stored, 'dark', '主题选择需要写入 localStorage');
    assert.equal(dark.toggle, 'true', 'aria-pressed 需要反映当前主题');
    assert.equal(dark.scheme, 'dark', 'color-scheme 需同步，滚动条与表单控件才会跟随');
    assert.notEqual(dark.bodyBg, light.bodyBg, 'body 背景色必须真的改变');
    assert.notEqual(dark.text, light.text, '正文颜色必须真的改变');
    const ratio = await page.evaluate(() => {
      const parse = value => value.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(Number);
      const luminance = rgb => { const [r, g, b] = rgb.map(v => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const background = luminance(parse(getComputedStyle(document.body).backgroundColor));
      const heading = luminance(parse(getComputedStyle(document.querySelector('h1')).color));
      return (Math.max(background, heading) + 0.05) / (Math.min(background, heading) + 0.05);
    });
    assert(ratio >= 7, `深色下标题与背景对比度不足：${ratio.toFixed(2)}`);
    await page.reload();
    await page.waitForFunction(() => document.getElementById('statusText')?.textContent !== '正在连接…');
    assert.equal((await snapshot()).theme, 'dark', '刷新后应保持深色');
    for (const width of [390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }));
      assert(dimensions.document <= dimensions.viewport + 1, `深色 ${width}px 出现横向溢出：${JSON.stringify(dimensions)}`);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('#themeToggle').click();
    assert.equal((await snapshot()).theme, 'light', '应能切回浅色');
  });

  if (!original) await test('Console follows the system preference when no theme was chosen', async () => {
    const systemDark = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark', serviceWorkers: 'block' });
    await systemDark.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort('blockedbyclient'));
    const systemPage = await systemDark.newPage();
    systemPage.on('pageerror', error => errors.push(error.message));
    await systemPage.goto(fixture.url);
    await systemPage.waitForFunction(() => document.getElementById('statusText')?.textContent !== '正在连接…');
    assert.equal(await systemPage.evaluate(() => document.documentElement.dataset.theme), 'dark', '系统偏好深色时应默认深色');
    await systemDark.close();
  });

  if (!original) await test('Reduced-motion preference disables decorative motion', async () => {
    const calm = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    await calm.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort('blockedbyclient'));
    const calmPage = await calm.newPage();
    calmPage.on('pageerror', error => errors.push(error.message));
    await calmPage.goto(fixture.url);
    await calmPage.waitForFunction(() => document.getElementById('statusText')?.textContent !== '正在连接…');
    const motion = await calmPage.evaluate(() => ({
      decor: getComputedStyle(document.querySelector('.bg-decor'), '::before').animationName,
      page: getComputedStyle(document.querySelector('#mainContent > section[data-page]:not([hidden])')).animationName,
      transition: getComputedStyle(document.querySelector('button')).transitionDuration,
    }));
    assert.equal(motion.decor, 'none', '背景动效应在 reduced-motion 下关闭');
    assert.equal(motion.page, 'none', '页面切入动画应在 reduced-motion 下关闭');
    assert.equal(motion.transition, '0s', '过渡应在 reduced-motion 下关闭');
    await calm.close();
  });



  if (!original) await test('人格管理：新建 → 载入编辑 → 保存修改 → 删除', async () => {
    await navigate('persona');
    const created = '回归人格A';
    const namesInList = () => page.locator('#roleList .tile strong').allTextContents();
    await page.locator('#roleNew').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    await page.locator('#personaName').fill(created);
    await page.locator('#personaEditor .cm-content').first().click();
    await page.keyboard.type('回归人格A 用于回归测试');
    const [createRes] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/create' && r.request().method() === 'POST'),
      page.locator('#personaSave').click(),
    ]);
    assert.equal(createRes.status(), 200);
    await page.waitForFunction((n) => [...document.querySelectorAll('#roleList .tile strong')].some((el) => el.textContent === n), created);
    // 点卡片打开编辑：人格名回填、提示词载入。
    await page.locator('#roleList .tile').filter({ hasText: created }).locator('[data-act="edit"]').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    await page.waitForFunction(() => (document.getElementById('personaText')?.value || '').includes('用于回归测试'));
    assert.equal(await page.locator('#personaName').inputValue(), created);
    await page.locator('#personaEditor .cm-content').first().click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('回归人格A 已修改');
    const [updateRes] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/update' && r.request().method() === 'POST'),
      page.locator('#personaSave').click(),
    ]);
    assert.equal(updateRes.status(), 200);
    // 删除（确认框由全局 dialog handler 接受）。
    await page.waitForFunction((n) => [...document.querySelectorAll('#roleList .tile strong')].some((el) => el.textContent === n), created);
    await page.locator('#roleList .tile').filter({ hasText: created }).locator('[data-act="edit"]').click();
    await page.waitForSelector('#personaEditor.open', { timeout: 5000 });
    const [deleteRes] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/roles/delete' && r.request().method() === 'POST'),
      page.locator('#personaDelete').click(),
    ]);
    assert.equal(deleteRes.status(), 200);
    await page.waitForFunction((n) => ![...document.querySelectorAll('#roleList .tile strong')].some((el) => el.textContent === n), created);
    assert.ok((await namesInList()).length >= 1);
  });


  if (!original) await test('任务配置统一保存，执行记录独立刷新、取消和清除', async () => {
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    try {
      await tab.goto(fixture.url + '/#scheduler');
      await tab.waitForSelector('#schedConfigure');
      assert.ok(await tab.isHidden('#schedEnabled'));
      assert.equal(await tab.locator('#schedList .table-toolbar #schedNew.btn.primary:not(.small)').count(), 1);
      await tab.click('#schedConfigure');
      assert.equal(await tab.locator('#schedSettings .time-field [data-time-native]').count(), 2);
      await tab.fill('#schedLim_maxTasks', '32');
      await tab.keyboard.press('Escape');
      await tab.click('#schedConfigure');
      assert.equal(await tab.inputValue('#schedLim_maxTasks'), '20');
      await tab.fill('#schedLim_maxTasks', '31');
      await tab.click('#schedAllowAiGroup');
      const [save] = await Promise.all([
        tab.waitForRequest(r => r.url().endsWith('/api/scheduler/settings')),
        tab.click('#schedSettingsSave'),
      ]);
      assert.equal(save.postDataJSON().limits.maxTasks, 31);
      assert.equal(save.postDataJSON().allowAiGroup, true);
      await tab.waitForSelector('#schedSettings', { state: 'hidden' });
      await tab.click('#schedConfigure');
      assert.equal(await tab.inputValue('#schedLim_maxTasks'), '31');
      await tab.click('#schedSettings [data-settings-reset]');
      assert.equal(await tab.inputValue('#schedLim_maxTasks'), '20');
      await tab.click('#schedAllowAiGroup');
      await tab.click('#schedSettingsSave');
      await tab.waitForSelector('#schedSettings', { state: 'hidden' });
      const run = await fetch(fixture.url + '/api/scheduler/tasks/1/run', { method: 'POST', body: '{}' });
      assert.equal((await run.json()).ok, true);
      await tab.fill('#schedList [data-table-search]', '早安');
      await tab.click('#schedHistory [data-table-refresh]');
      await tab.waitForSelector('#schedClearHistory:enabled');
      await tab.click('#schedClearHistory');
      await tab.click('[data-box-cancel]');
      await tab.click('#schedClearHistory');
      await tab.click('[data-box-confirm]');
      await tab.waitForSelector('#schedClearHistory:disabled');
      assert.equal(await tab.inputValue('#schedList [data-table-search]'), '早安');
      assert.ok(await tab.isVisible('#schedHistory [data-table-refresh]'));
      const snapshot = await (await fetch(fixture.url + '/api/scheduler')).json();
      assert.equal(snapshot.historyTotal, 0);
      assert.equal(snapshot.tasks.length, 3);
    } finally { await tab.close(); }
  });

  if (!original) await test('黑话工具栏配置可取消、重开和保存', async () => {
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    try {
      for (const file of ['index.html','page.js','page.css','fields.js']) {
        await tab.route('**/slang/' + file, route => route.fulfill({path:join(here,'../builtin-plugins/slang/console',file)}));
      }
      await tab.route('**/plugin-api/slang/state*', route => route.fulfill({json:{
        total:0, entries:[], config:{enabled:true,extractMinMessages:10,maxEntries:1200},
      }}));
      let saved;
      await tab.route('**/api/plugins/slang/config', route => {
        saved = route.request().postDataJSON().config;
        return route.fulfill({json:{ok:true}});
      });
      await tab.goto(fixture.url + '/slang/index.html');
      const config = tab.locator('.table-toolbar [data-slang-config]:visible').first();
      await config.click();
      await tab.fill('#slangExtractMin','20');
      await tab.click('#slangConfigPanel button:has-text("取消")');
      assert.equal(saved, undefined);
      await config.click();
      await tab.waitForSelector('#slangConfigPanel.open');
      assert.equal(await tab.inputValue('#slangExtractMin'), '10');
      await tab.fill('#slangExtractMin','15');
      await tab.click('#slangConfigSave');
      await tab.waitForSelector('#slangConfigPanel',{state:'hidden'});
      assert.equal(saved.extractMinMessages,15);
      assert.equal(saved.maxEntries,1200);
    } finally { await tab.close(); }
  });

  if (!original) await test('Soulkit 密集图谱缩放时标题渐显，四边留白', async () => {
    const tab = await context.newPage();
    try {
      tab.setDefaultTimeout(5000);
      // 先静态排布，再恢复动画。直接记录 Canvas 绘制，避免依赖字体截图或固定帧率。
      await tab.emulateMedia({ reducedMotion: 'reduce' });
      for (const file of ['roles.html', 'graph.js']) {
        await tab.route('**/' + file, route => route.fulfill({path: join(here, '../builtin-plugins/soulkit-memory', file)}));
      }
      const role = 'role01';
      await tab.route('**/plugin-api/soulkit-memory/roles', route => route.fulfill({ json: {
        mappings:[{role, name:'角色', status:'current'}],
      } }));
      const nodes = Array.from({length:218}, (_,i) => ({
        type:'memory', title:i + ' 这是一条比较长的记忆标题', ref:i.toString(16).padStart(64,'0'),
      }));
      const edges = nodes.slice(1).map((_,i) => ({source:i+1, target:Math.floor(i/7)}));
      let release;
      const graphReady = new Promise(resolve=>{release=resolve;});
      await tab.route('**/plugin-api/soulkit-memory/graph', async route => {
        await graphReady;
        return route.fulfill({json:{role,nodes,edges,folder:'vault/role01',counts:{memory:nodes.length}}});
      });
      await tab.goto(fixture.url + '/roles.html');
      await tab.click('[data-tab=graph]');
      await tab.waitForSelector('#owner option',{state:'attached'});
      try { assert.equal(await tab.locator('#refresh').isDisabled(),true); }
      finally { release(); }
      await tab.waitForSelector('#scene canvas');
      assert.equal(await tab.locator('#refresh').isEnabled(),true);
      await tab.evaluate(async () => {
        for (let i=0; i<3; i++) await new Promise(requestAnimationFrame);
      });
      await tab.emulateMedia({ reducedMotion: 'no-preference' });
      const result = await tab.locator('#scene canvas').evaluate(async canvas => {
        const ctx = canvas.getContext('2d');
        const { clearRect, fillText } = ctx;
        let previous = new Map(), current = new Map(), inset = Infinity, jump = 0, drawn = 0;
        ctx.clearRect = function (...args) {
          previous = current; current = new Map();
          clearRect.apply(this,args);
        };
        ctx.fillText = function (title,x,y,...rest) {
          const half = this.measureText(title).width/2;
          const gap = Math.min(x-half,canvas.clientWidth-x-half,y,canvas.clientHeight-y-parseFloat(this.font));
          inset = Math.min(inset,gap);
          if (gap > 50) jump = Math.max(jump, this.globalAlpha - (previous.get(title) || 0));
          current.set(title,this.globalAlpha);
          drawn++;
          fillText.call(this,title,x,y,...rest);
        };
        for (const action of ['in','out']) {
          for (let i=0; i<6; i++) document.querySelector('[data-'+action+']').click();
          for (let i=0; i<35; i++) await new Promise(requestAnimationFrame);
        }
        return { drawn, inset, jump };
      });
      assert.ok(result.drawn > 10, '放大后实际绘制标题');
      assert.ok(result.inset >= 10, '标题四边最小间距 ' + result.inset);
      assert.ok(result.jump < .4, '标题不应在一帧内突然亮起 ' + result.jump);
    } finally { await tab.close(); }
  });

  if (!original) await test('Soulkit 记忆库、角色管理及图谱共用 Markdown，删改前确认范围', async () => {
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    let syncs = 0;
    try {
      const { consoleCsp, PLUGIN_PAGE_CSP } = await import('../src/http/security.mjs');
      const body = await readFile(join(here, '../builtin-plugins/soulkit-memory/roles.html'), 'utf8');
      await tab.route('**/roles.html', route => route.fulfill({ body, contentType: 'text/html; charset=utf-8', headers:{'content-security-policy':PLUGIN_PAGE_CSP} }));
      await tab.route('**/plugin-api/soulkit-memory/roles', route => route.fulfill({ json: {
        canCreate:true, cards: [{ name: '<本地>', ref: 'test-ref' }],
        mappings: [{ name: '角色', role: 'role01', sync: true, status: syncs ? 'current' : 'changed' }],
      } }));
      const graph = await readFile(join(here, '../builtin-plugins/soulkit-memory/graph.js'), 'utf8');
      await tab.route('**/graph.js', route => route.fulfill({ body: graph, contentType: 'text/javascript' }));
      let reads = 0, content = '原话 **周四**';
      const ops = [];
      await tab.route('**/plugin-api/soulkit-memory/library', route => {
        const body = route.request().postDataJSON();
        ops.push(body);
        if (body.action === 'edit') content = body.content;
        return route.fulfill({json:{role:body.role, editable:true, persona_revision:'r1', content:'## 测试人设',
          display_name:'角色', confirmation:'check', cards:2, sources:3, removed:1, affected:2}});
      });
      await tab.route('**/plugin-api/soulkit-memory/graph', route => {
        const { role, node } = route.request().postDataJSON();
        if (node) {
          reads++;
          return route.fulfill({ json: { role, ref:node, card:{ body:node === 'a'.repeat(64) ? content : '## 小舟的画像' } } });
        }
        return route.fulfill({ json: { role, folder: 'data/vault/' + role,
          nodes: [{ type: 'event', title: '周四一起读书', ref:'a'.repeat(64) },
            { type: 'person', title: '<小舟>', ref:'b'.repeat(64) }],
          edges: [{ source: 0, target: 1, rel: 'about' }], counts: { event: 1, person: 1 } } });
      });
      await tab.route('**/plugin-api/soulkit-memory/sync', route => {
        syncs++;
        return route.fulfill({ json: { results: [] } });
      });
      await tab.goto(fixture.url + '/roles.html');
      await tab.waitForSelector('#folder:has-text("role01")');
      assert.equal(reads, 0);
      assert.equal(await tab.locator('[data-tab=connection]').count(), 0);
      await tab.selectOption('#overview select[data-filter=kind]', 'event');
      assert.equal(await tab.locator('#overview [data-card]:visible').count(), 1);
      await tab.click('#overview [data-card="0"]');
      await tab.waitForSelector('#memoryDialog .markdown-body strong:has-text("周四")');
      assert.equal(await tab.locator('#overview .table-toolbar-main #owner').count(), 1);
      assert.equal(await tab.locator('#overview #folder').count(), 0);
      await tab.click('#memoryDialog [data-card="1"]');
      await tab.waitForSelector('#memoryDialog .markdown-body h2:has-text("小舟的画像")');
      await tab.click('#locate');
      await tab.waitForSelector('#scene #reader .markdown-body h2:has-text("小舟的画像")');
      assert.equal(reads, 3);
      await tab.click('#reader [data-close]');
      await tab.click('[data-tab=roles]');
      await tab.waitForSelector('.card .data-table .tag:has-text("本地已编辑")');
      let created;
      await tab.route('**/plugin-api/soulkit-memory/create', route => {
        created = route.request().postDataJSON();
        return route.fulfill({json:{role:'role01',syncStatus:'created'}});
      });
      await tab.click('#newRole');
      await tab.fill('#memoryDialog [data-title]', '新角色');
      await tab.click('#memoryDialog .cm-content');
      await tab.keyboard.insertText('一起读书');
      await tab.click('#memoryDialog [data-save]');
      await tab.waitForSelector('#memoryDialog',{state:'hidden'});
      assert.deepEqual(created,{name:'新角色',content:'一起读书'});
      await tab.click('[data-tab=graph]');
      await tab.waitForSelector('#graph canvas');
      await tab.click('[data-options]');
      await tab.waitForSelector('#appearance');
      await tab.click('#appearance summary:has-text("力度")');
      await tab.fill('#appearance [data-repulsion]', '15');
      await tab.click('#appearance [data-defaults]');
      assert.equal(await tab.inputValue('#appearance [data-repulsion]'), '10');
      await tab.click('[data-options]');
      assert.ok(await tab.locator('#graph canvas').evaluate(el => el.clientHeight === el.closest('#scene').clientHeight));
      await tab.waitForSelector('[data-count]:has-text("2 个节点 · 1 条连线")');
      await tab.fill('#graph input[type=search]', '小舟');
      await tab.press('#graph input[type=search]', 'Enter');
      await tab.waitForSelector('[data-detail]:has-text("<小舟>")');
      await tab.waitForSelector('#scene #reader .body:has-text("小舟的画像")');
      await tab.click('[data-fit]');

      assert.equal(await tab.locator('#graph button:has-text("删除")').count(), 0);
      await tab.click('#refresh');
      await tab.click('[data-tab=roles]');
      await tab.waitForSelector('#sync:enabled');
      assert.equal(syncs, 0);
      await tab.click('#sync');
      await tab.waitForSelector('.card .tag:has-text("与上次同步一致")');
      assert.equal(syncs, 1);
      assert.equal(await tab.locator('#refs').count(), 0);
      assert.deepEqual(await tab.locator('#library [data-tab]').allTextContents(), ['记忆库','角色管理','记忆图谱']);
      await tab.click('[data-persona="0"]');
      await tab.click('#memoryDialog [data-toggle]');
      await tab.waitForSelector('#memoryDialog .markdown-body h2:has-text("测试人设")');
      await tab.fill('#memoryDialog [data-title]', '新的名字');
      await tab.click('#memoryDialog [data-save]');
      await tab.waitForSelector('#memoryDialog.open', {state:'hidden'});
      assert.equal(ops.at(-1).name, '新的名字');
      await tab.click('[data-drop="0"]');
      await tab.waitForSelector('.message-box-text:has-text("Nexus 人格卡")');
      await tab.click('[data-box-cancel]');
      assert.equal(ops.at(-1).action, 'preview_library');
      await tab.click('[data-open="0"]');
      await tab.click('[data-edit="0"]');
      await tab.fill('#memoryDialog [data-title]', '编辑后');
      await tab.click('#memoryDialog [data-save]');
      await tab.waitForSelector('#memoryDialog.open', {state:'hidden'});
      assert.equal(ops.at(-1).title, '编辑后');
      await tab.click('[data-delete="0"]');
      await tab.click('[data-box-confirm]');
      await tab.waitForSelector('#folder:has-text("role01")');
      assert.equal(ops.at(-1).confirmation, 'check');
      await tab.click('[data-tab=roles]');
      assert.ok(await tab.locator('#roleCards .table-wrap').evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth)));
      await tab.setViewportSize({ width: 370, height: 720 });
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await tab.click('[data-tab=graph]');
      await tab.waitForSelector('#scene canvas');
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      // 嵌入时编辑器位于主文档。按宿主实际策略加载，以免行号和正文退化成两个上下堆叠的块。
      content = Array.from({length:140}, (_, i) => `第 ${i + 1} 行，一起读书。`).join('\n');
      await tab.route(fixture.url + '/', async route => {
        const response = await route.fetch();
        const nonce = 'editor-test-page';
        const html = (await response.text()).replace(/name="csp-nonce" content="[^"]*"/, `name="csp-nonce" content="${nonce}"`);
        await route.fulfill({response, body:html, headers:{...response.headers(), 'content-security-policy':consoleCsp(nonce)}});
      });
      await tab.goto(fixture.url + '/#plugins');
      await tab.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.src = '/roles.html';
        document.body.prepend(frame);
      });
      const child = tab.frameLocator('iframe[src="/roles.html"]');
      await child.locator('[data-edit="0"]').evaluate(button => button.click());
      await tab.click('#memoryDialog.open .modal-foot [data-modal-close]');
      await tab.waitForSelector('#memoryDialog.open', {state:'detached'});
      assert.equal(ops.at(-1).action, 'delete');
      await child.locator('[data-edit="0"]').evaluate(button => button.click());
      const dialog = tab.locator('#memoryDialog.open');
      const lines = dialog.locator('.cm-content .cm-line');
      await lines.first().waitFor();
      assert.ok(await dialog.locator('.cm-scroller').evaluate(scroller => {
        const top = selector => scroller.querySelector(selector).getBoundingClientRect().top;
        return Math.abs(top('.cm-content') - top('.cm-gutters')) < 2 && scroller.scrollHeight > scroller.clientHeight;
      }), '正文与行号并排，长文可在编辑区内滚动');
      await lines.first().click();
      await tab.keyboard.press('Control+Home');
      await tab.keyboard.insertText('**开头**');
      await tab.keyboard.press('Control+End');
      await tab.keyboard.insertText('编辑末行');
      await dialog.locator('[data-toggle]').click();
      await dialog.locator('.markdown-body strong:has-text("开头")').waitFor();
      await dialog.locator('[data-toggle]').click();
      const expected = '**开头**' + content + '编辑末行';
      await dialog.locator('[data-save]').click();
      await dialog.waitFor({state:'detached'});
      assert.equal(ops.at(-1).content, expected);
      await child.locator('[data-card="0"]').evaluate(button => button.click());
      await dialog.locator('.markdown-body:has-text("编辑末行")').waitFor();
      await dialog.locator('[data-start]').click();
      await lines.first().waitFor();
      assert.ok((await lines.first().textContent()).startsWith('**开头**'));
      await dialog.locator('[data-modal-close]').first().click();
    } finally { await tab.close(); }
  });

  if (!original) await test('标签切换覆盖共用面板，尊重减少动态效果设置', async () => {
    const tab = await context.newPage();
    try {
      await tab.goto(fixture.url + '/#sessions');
      for (const reducedMotion of ['no-preference', 'reduce']) {
        await tab.emulateMedia({ reducedMotion });
        const result = await tab.evaluate(async () => {
          const { tabsHtml, initTabs } = await import('/console/components/tabs/tabs.js');
          const host = document.createElement('div');
          document.body.append(host);
          host.innerHTML = tabsHtml({ items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], active: 'a' })
            + '<div data-slot="same">content</div>';
          const panel = host.querySelector('[data-slot]');
          const tabs = initTabs(host, { panels: host, panelAttr: 'data-slot', panelOf: () => 'same' });
          tabs.select('b');
          tabs.select('b');
          const animations = panel.getAnimations().length;
          host.remove();
          return animations;
        });
        assert.equal(result, reducedMotion === 'reduce' ? 0 : 1);
      }
    } finally { await tab.close(); }
  });

  if (!original) await test('两个更新入口只预览，确认后只提交一次所见目标', async () => {
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    const writes = [];
    let allowed = false;
    try {
      await tab.route('**/api/system/update', async route => {
        if (route.request().method() === 'POST') {
          writes.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, updated: true, to: '0.0.2',
            restartScheduled: writes.at(-1).restart === true, bridgePid: 12 } });
        }
        return route.fulfill({ json: { current: '0.0.1', latest: '0.0.2', canUpdate: allowed, canRestart: true,
          target: 'a'.repeat(40), ref: 'origin/dev', notes: 'abcdef 修订', reasonText: allowed ? null : '本地有改动' } });
      });
      await tab.goto(fixture.url + '/#config');
      await tab.click('[data-config-section="runtime"]');
      await tab.click('#sidebarUpdate');
      await tab.waitForSelector('#releaseTarget:has-text("本地有改动")');
      assert.ok(await tab.isDisabled('#releaseApply'));
      await tab.click('#releaseClose');
      allowed = true;
      await tab.click('#systemUpdateApply');
      await tab.waitForSelector('#releaseOverlay.open #releaseApply:enabled');
      assert.match(await tab.innerText('#releaseNotes'), /abcdef/);
      await tab.click('#releaseClose');
      await tab.click('#sidebarUpdate');
      await tab.waitForSelector('#releaseOverlay.open #releaseApply:enabled');
      assert.equal(writes.length, 0);
      await tab.click('#releaseApply');
      await tab.waitForSelector('#releaseTarget:has-text("重启桥接后生效")');
      assert.deepEqual(writes, [{ target: 'a'.repeat(40) }]);
      assert.equal(await tab.locator('#sidebarUpdate').count(), 0);
      await tab.click('#releaseClose');
      await tab.click('#systemUpdateCheck');
      await tab.click('#systemUpdateApply');
      await tab.waitForSelector('#releaseRestart:visible');
      assert.equal(await tab.getAttribute('#releaseRestart', 'aria-checked'), 'false');
      await tab.click('#releaseRestart');
      await tab.route('**/api/status', route => route.fulfill({ json: { bridgePid: 13 } }));
      await tab.click('#releaseApply');
      await tab.waitForSelector('#releaseTarget:has-text("桥接已重启")');
      assert.deepEqual(writes[1], { target: 'a'.repeat(40), restart: true });
    } finally { await tab.close(); }
  });

  if (!original) await test('提示词结构：树形表、开关与全局字段', async () => {
    await navigate('prompt-blocks');
    await page.waitForFunction(() => !!document.querySelector('[data-node-enabled="mechanics"]'), null, { timeout: 8000 });
    assert.ok(await page.locator('#pbTable tbody tr').count() >= 4, '树表应至少铺出顶层与子节点');
    const headers = (await page.locator('#pbTable thead th').allInnerTexts()).map((text) => text.trim());
    assert.deepEqual(headers, ['节点', '启用', '来源', '类型', '回合', '投递', '近 24 小时 · 最近状态'], '列顺序：来源在类型之前');
    const spacing = await page.locator('#pbTable .pb-profiles:has(.tag + .tag)').first().evaluate(el => {
      const css = getComputedStyle(el);
      return [css.flexWrap, parseFloat(css.columnGap), parseFloat(css.rowGap)];
    });
    assert.deepEqual(spacing, ['wrap', 6, 4]);
    const nodeWidth = () => page.locator('#pbTable thead th').first().evaluate((node) => node.getBoundingClientRect().width);
    const collapsedWidth = await nodeWidth();
    assert.ok(Math.abs(collapsedWidth - 240) <= 6, `节点列取页面声明的默认宽度 240px，实际 ${collapsedWidth}px`);
    await page.locator('#pbTable tr[data-tree-row] [data-tree-toggle]').first().click();
    await page.waitForTimeout(150);
    const expandedWidth = await nodeWidth();
    assert.ok(Math.abs(expandedWidth - collapsedWidth) <= 6, `子树没超过默认宽度时不加宽：${collapsedWidth} → ${expandedWidth}`);
    await page.locator('#pbTable tr[data-tree-row] [data-tree-toggle]').first().click();
    assert.equal(await page.locator('#pbSummaryRow').count(), 0, '概览卡已移除，页面不再有统计条');
    assert.equal(await page.locator('#pbPersonaInjectChars').count(), 1, '人格上限是全局字段');
    // 开关保存：用顶层 mechanics，避免依赖树展开；保存一次 PATCH，载荷只带变化项。
    const before = await page.locator('[data-node-enabled="mechanics"]').getAttribute('aria-checked');
    await page.locator('[data-node-enabled="mechanics"]').click();
    assert.notEqual(await page.locator('[data-node-enabled="mechanics"]').getAttribute('aria-checked'), before, '开关要切换');
    assert.ok(await page.isHidden('#pbPersonaInjectChars'));
    await page.click('#pbConfigure');
    await page.fill('#pbPersonaInjectChars', '9200');
    await page.click('#pbAutoFold');
    const [globals] = await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/prompt/config') && r.method() === 'PATCH'),
      page.click('#pbSettingsSave'),
    ]);
    await page.waitForSelector('#pbSettings', { state: 'hidden' });
    assert.deepEqual(globals.postDataJSON(), { totalWarn: 20000, refreshWakes: 30, personaInjectChars: 9200, autoFold: false });
    assert.notEqual(await page.locator('[data-node-enabled="mechanics"]').getAttribute('aria-checked'), before);
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.url().endsWith('/api/prompt/config') && r.method() === 'PATCH'),
      page.evaluate(() => document.getElementById('pbSave').click()),
    ]);
    const body = req.postDataJSON();
    assert.ok(body.changes.some((c) => c.id === 'mechanics' && c.enabled === (before !== 'true')), '保存要带节点开关');
    assert.deepEqual(Object.keys(body), ['changes']);
    await page.waitForTimeout(300);
    // 组闸门：关掉 notice 后展开，子项控件禁用，但自身值保留。
    // 初始收起：子行不可见、箭头朝右；展开后箭头转下，这是 setExpanded 与筛选共用的状态。
    assert.equal(await page.locator('tr[data-id="notice"] .tree-toggle').getAttribute('aria-expanded'), 'false', '初始应收起');
    assert.equal(await page.locator('tr[data-id="notice.backfill"]').isVisible(), false, '初始子行应隐藏');
    const caret = page.locator('tr[data-id="notice"] .tree-caret');
    assert.equal(await caret.evaluate((el) => el.getBoundingClientRect().width), 16, '箭头尺寸应与折叠组一致');
    const collapsedInitial = /matrix\(([^)]+)\)/.exec(await caret.evaluate((el) => getComputedStyle(el).transform))?.[1].split(',').map(Number) ?? [];
    assert.ok(Math.abs(collapsedInitial[0] ?? 0) < 0.05 && Math.abs((collapsedInitial[1] ?? 0) + 1) < 0.05, '收起时箭头朝右');
    await page.locator('[data-node-enabled="notice"]').click();
    await page.locator('tr[data-id="notice"] .tree-toggle').click();
    await page.waitForSelector('[data-node-enabled="notice.backfill"]', { state: 'visible' });
    assert.equal(await page.locator('[data-node-enabled="notice.backfill"]').isDisabled(), true, '上级关闭后子项禁用');
    assert.equal(await page.locator('[data-node-enabled="notice.backfill"]').getAttribute('aria-checked'), 'true', '子项保留自身值');
    // 展开后箭头必须同步朝下，且叶子图标没有按钮底色/边框。
    await page.waitForTimeout(180);
    const transform = await caret.evaluate((el) => getComputedStyle(el).transform);
    const matrix = /matrix\(([^)]+)\)/.exec(transform)?.[1].split(',').map(Number) ?? [];
    assert.ok(Math.abs((matrix[0] ?? 0) - 1) < 0.05 && Math.abs(matrix[1] ?? 0) < 0.05, `展开后箭头应朝下，实际 ${transform}`);
    const toggleBg = await page.locator('tr[data-id="notice"] .tree-toggle').evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(toggleBg, 'rgba(0, 0, 0, 0)', '箭头不应画出按钮底色');
    // 再点一次：子行收起，箭头转回朝右。
    await page.click('tr[data-id="notice"] .tree-toggle');
    await page.waitForTimeout(180);
    assert.equal(await page.locator('tr[data-id="notice.backfill"]').isVisible(), false, '收起后子行隐藏');
    const collapsed = /matrix\(([^)]+)\)/.exec(await caret.evaluate((el) => getComputedStyle(el).transform))?.[1].split(',').map(Number) ?? [];
    assert.ok(Math.abs(collapsed[0] ?? 0) < 0.05 && Math.abs((collapsed[1] ?? 0) + 1) < 0.05, '收起后箭头应朝右');
    // 回合筛选：一个节点可属于多个回合，选中任一回合都应留下它。
    await page.selectOption('#pbProfileFilter', 'context');
    await page.waitForTimeout(150);
    const memory = page.locator('tr[data-id="soulkit-memory"]');
    assert.equal(await memory.isVisible(), false);
    for (const profile of ['wake', 'continuity', 'midturn']) {
      await page.selectOption('#pbProfileFilter', profile);
      await memory.waitFor({ state: 'visible', timeout: 2000 });
    }
    assert.match(await memory.innerText(), /回合内追加 1\/2 · 未匹配/);
    assert.equal(await page.locator('tr[data-id="persona"]').isVisible(), false);
    await page.click('#pbPreviewGo');
    await page.locator('#pbPreviewBody').getByText('未执行动态取数').waitFor({ timeout: 3000 });
    assert.match(await page.locator('#pbPreviewBody').innerText(), /预计系统提示词[\s\S]*测试角色[\s\S]*本轮消息/);
    assert.equal(await page.locator('#pbPreviewReason option[value="proactive"]').count(), 1);
    assert.equal(await page.locator('tr[data-id="notice.backfill"]').isVisible(), false, '不匹配的节点应隐藏');
    await page.selectOption('#pbProfileFilter', '');
    const toggle = id => page.locator(`[data-node-enabled="${id}"]`);
    const expandActions = async () => {
      const expander = page.locator('tr[data-id="actions"] .tree-toggle');
      if (await expander.getAttribute('aria-expanded') === 'false') await expander.click();
      await toggle('actions.list').waitFor({ state: 'visible' });
    };
    for (const id of ['safety', 'actions']) {
      assert.equal(await toggle(id).isEnabled(), true);
      assert.equal(await toggle(id).getAttribute('aria-checked'), 'true');
      assert.doesNotMatch(await page.locator(`tr[data-id="${id}"]`).innerText(), /必填/);
    }
    await expandActions();
    await toggle('actions.list').click();
    await toggle('actions').click();
    await toggle('safety').click();
    assert.equal(await toggle('actions.turn').isDisabled(), true);
    assert.equal(await toggle('actions.turn').getAttribute('aria-checked'), 'true');
    const [patch] = await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/prompt/config') && r.method() === 'PATCH'),
      page.click('#pbSave'),
    ]);
    assert.deepEqual(patch.postDataJSON().changes.filter(c => c.id === 'safety' || c.id.startsWith('actions'))
      .map(c => [c.id, c.enabled]), [['safety', false], ['actions', false], ['actions.list', false]]);
    await page.locator('#pbPreviewBody:empty').waitFor({ state: 'attached' });
    await expandActions();
    await toggle('actions').click();
    await page.waitForFunction(() => !document.querySelector('[data-node-enabled="actions.list"]').disabled);
    assert.equal(await toggle('actions.list').getAttribute('aria-checked'), 'false');
    assert.equal(await toggle('actions.turn').getAttribute('aria-checked'), 'true');
  });


  if (!original) await test('平台模型卡：提供方 / 模型 / 思考强度取自平台目录，第三方先确认再写', async () => {
    await openPlatform('agent:dsh');
    await page.click('[data-platform-tab="config"]');
    await page.waitForSelector('#platformModelMount #platformModelProvider', { timeout: 5000 });
    await page.waitForFunction(() => document.getElementById('platformModelProvider')?.options.length > 1);
    // 已配置的提供方 / 模型原样回填；档位中文名来自声明面，选项来自实时目录。
    assert.equal(await page.locator('#platformModelProvider').inputValue(), 'deepseek-official');
    assert.equal(await page.locator('#platformModel').inputValue(), 'deepseek-flash');
    const efforts = async () => page.locator('#platformModelEffort option').evaluateAll((nodes) => nodes.map((n) => n.value));
    assert.deepEqual(await efforts(), ['off', 'low', 'high', 'max'], `档位应来自平台目录，实际 ${(await efforts()).join(',')}`);
    assert.equal(await page.locator('#platformModelEffort').inputValue(), 'max', '已配置的档位应回填');
    assert.match(await page.locator('#platformModelEffort option:checked').textContent(), /最高/, '档位名用声明里的中文');
    // 换成第三方提供方：模型联动、无档位模型置灰、提示第三方（会话内容会发给它）。
    await page.locator('#platformModelProvider').selectOption('example-cloud');
    assert.equal(await page.locator('#platformModel').inputValue(), 'example-chat');
    assert.equal(await page.locator('#platformModelEffort').isDisabled(), true, '无档位模型的强度下拉置灰');
    assert.match(await page.locator('#platformModelNotices').textContent(), /第三方提供方/);
    await page.locator('#platformModel').selectOption('example-reasoner');
    assert.deepEqual(await efforts(), ['minimal', 'medium', 'xhigh'], '档位跟着模型变');
    // 切到第三方提供方要再确认一次；写口与「配置」同一个（PATCH …/config）。
    // 确认框由测试的 init 脚本自动点掉，这里挂观察器记下弹过什么，再等同一个写请求。
    await page.evaluate(() => {
      window.__boxTexts = [];
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof Element && node.querySelector('[data-box-confirm]')) window.__boxTexts.push(node.textContent);
          }
        }
      }).observe(document.body, { childList: true });
    });
    const savedPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/platforms/registry/agent/dsh/config' && r.request().method() === 'PATCH');
    await page.click('#platformModelSave');
    const saved = await savedPromise;
    assert.equal(saved.status(), 200);
    assert.deepEqual(saved.request().postDataJSON(), { provider: 'example-cloud', model: 'example-reasoner', reasoningEffort: 'medium' });
    const boxes = await page.evaluate(() => window.__boxTexts);
    assert.ok(boxes.some((text) => text.includes('切换第三方提供方')), `切第三方应先弹确认，实际 ${JSON.stringify(boxes)}`);
    // 写成功后重拉注册表：卡片重画成刚写进去的那一份配置。
    await page.waitForFunction(() => document.getElementById('platformModelProvider')?.value === 'example-cloud' && document.getElementById('platformModel')?.value === 'example-reasoner');
    // 改回第一方：切回来不需要确认。
    await page.locator('#platformModelProvider').selectOption('deepseek-official');
    await page.locator('#platformModel').selectOption('deepseek-flash');
    await page.locator('#platformModelEffort').selectOption('max');
    const restoredPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/platforms/registry/agent/dsh/config' && r.request().method() === 'PATCH');
    await page.click('#platformModelSave');
    const restored = await restoredPromise;
    assert.equal(restored.status(), 200);
    const boxesAfter = await page.evaluate(() => window.__boxTexts.length);
    assert.equal(boxesAfter, boxes.length, '切回第一方不再弹确认');
    await page.waitForFunction(() => document.getElementById('platformModelProvider')?.value === 'deepseek-official' && document.getElementById('platformModel')?.value === 'deepseek-flash');
  });

  if (!original) await test('平台模型卡：实时目录不可用时按声明清单铺选项，保存成功并回 warning', async () => {
    const control = await fetch(`${fixture.url}/__fixture/model-catalog`, { method: 'POST', body: JSON.stringify({ down: true }) });
    assert.equal((await control.json()).down, true);
    try {
      await openPlatform('agent:dsh');
      await page.click('[data-platform-tab="config"]');
      await page.waitForSelector('#platformModelMount #platformModelProvider', { timeout: 5000 });
      // 目录有 30 秒缓存（上一条用例刚读过）：必须先点「刷新」拿到这一次的结论。
      await page.click('#platformModelRefresh');
      await page.waitForFunction(() => /声明清单/.test(document.getElementById('platformModelNotices')?.textContent || ''), null, { timeout: 5000 });
      // 提供方是实时目录的概念（声明面没有这一维）：保持原值并置灰；模型与档位按声明清单铺。
      assert.equal(await page.locator('#platformModelProvider').isDisabled(), true, '没有实时目录时提供方不可改');
      assert.equal(await page.locator('#platformModelProvider').inputValue(), 'deepseek-official', '提供方保持原值');
      assert.equal(await page.locator('#platformModel').isDisabled(), false, '模型按声明清单可选');
      assert.deepEqual(await page.locator('#platformModel option').evaluateAll((nodes) => nodes.map((node) => node.value)),
        ['deepseek-flash', 'deepseek-v4-pro'], '模型选项来自 platform 声明的 modelCatalog');
      assert.deepEqual(await page.locator('#platformModelEffort option').evaluateAll((nodes) => nodes.map((node) => node.value)),
        ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], '档位按声明清单的全集铺，不再只给 3 个内置档');
      assert.match(await page.textContent('#platformModelNotices'), /声明清单[\s\S]*保存时不校验/);
      // 保存成功后状态位要带上服务端的 warning（否则界面分不清「校验过了」与「根本没校」）。
      await page.evaluate(() => {
        window.__modelMsg = [];
        const target = document.getElementById('platformModelMsg');
        new MutationObserver(() => window.__modelMsg.push(target.textContent)).observe(target, { childList: true, characterData: true, subtree: true });
      });
      await page.locator('#platformModel').selectOption('deepseek-v4-pro');
      await page.locator('#platformModelEffort').selectOption('high');
      const savedPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/platforms/registry/agent/dsh/config' && r.request().method() === 'PATCH');
      await page.click('#platformModelSave');
      const saved = await savedPromise;
      assert.equal(saved.status(), 200, '目录不可用不阻塞保存');
      assert.deepEqual(saved.request().postDataJSON(), { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' });
      assert.deepEqual((await saved.json()).warnings, ['模型未校验：目录不可用']);
      await page.waitForFunction(() => (window.__modelMsg || []).some((text) => /模型未校验/.test(text)), null, { timeout: 5000 });
      // 改回原值，别把演示目录的状态留给后面的用例。
      await page.waitForFunction(() => document.getElementById('platformModel')?.value === 'deepseek-v4-pro');
      await page.locator('#platformModel').selectOption('deepseek-flash');
      await page.locator('#platformModelEffort').selectOption('max');
      const backPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/platforms/registry/agent/dsh/config' && r.request().method() === 'PATCH');
      await page.click('#platformModelSave');
      assert.equal((await backPromise).status(), 200);
    } finally {
      await fetch(`${fixture.url}/__fixture/model-catalog`, { method: 'POST', body: JSON.stringify({ down: false }) });
    }
  });

  await test('Form component: typed values, depends, cross-field validation, switch and reset', async () => {
    await page.goto(`${fixture.url}/console/components/form/demo.html`);
    await page.waitForFunction(() => Boolean(window.__demoForm));
    const result = await page.evaluate(() => {
      const form = window.__demoForm;
      const presetWrap = document.querySelector('[data-field-wrap="demoPreset"]');
      const out = {};
      out.fieldCount = document.querySelectorAll('[data-field-wrap]').length;
      out.values = form.getValues();
      out.initialMode = form.getValue('demoMode');
      out.presetVisibleOnReserved2 = !presetWrap.hidden;
      form.setValues({ demoMode: 'chat' });
      out.presetVisibleOnChat = !presetWrap.hidden;
      document.querySelector('input[name="demoMode"][value="reserved2"]').click();
      out.presetVisibleAfterClick = !presetWrap.hidden;
      out.modeAfterClick = form.getValue('demoMode');
      form.setValues({ demoText: '' });
      out.requiredError = form.validate().errors.demoText ?? null;
      form.setValues({ demoText: '星苒', demoNumber: 999 });
      out.rangeError = form.validate().errors.demoNumber ?? null;
      form.setValues({ demoNumber: 20, demoQuiet: { from: '08:00', to: '08:00' } });
      out.equalRangeError = form.validate().errors.demoQuiet ?? null;
      form.setValues({ demoQuiet: { from: '23:00', to: '07:00' } });
      out.overnightOk = form.validate().ok;
      out.switchBefore = form.getValue('demoSwitch');
      document.querySelector('[role="switch"][data-field="demoSwitch"]').click();
      out.switchAfter = form.getValue('demoSwitch');
      out.dirtyBeforeReset = form.dirty();
      form.reset();
      out.dirtyAfterReset = form.dirty();
      out.textareaMono = document.getElementById('demoTextarea').className;
      return out;
    });
    assert.equal(result.fieldCount, 17, '演示页应渲染 17 个字段');
    assert.equal(typeof result.values.demoNumber, 'number');
    assert.deepEqual(result.values.demoKinds, ['text', 'image']);
    assert.deepEqual(result.values.demoQuiet, { from: '23:00', to: '07:00' });
    assert.equal(result.values.demoSwitch, true);
    assert.equal(result.initialMode, 'reserved2');
    assert.equal(result.presetVisibleOnReserved2, false, 'reserved2 下预设字段应隐藏');
    assert.equal(result.presetVisibleOnChat, true, 'chat 下预设字段应显示');
    assert.equal(result.presetVisibleAfterClick, false, '点回 reserved2 应立即隐藏');
    assert.equal(result.modeAfterClick, 'reserved2');
    assert.equal(result.requiredError, '不能为空');
    assert.equal(result.rangeError, '不能大于 200');
    assert.equal(result.equalRangeError, '开始与结束不能相同');
    assert.equal(result.overnightOk, true, '跨零点的时间段应通过校验');
    assert.equal(result.switchBefore, true);
    assert.equal(result.switchAfter, false);
    assert.equal(result.dirtyBeforeReset, true);
    assert.equal(result.dirtyAfterReset, false);
    assert.equal(result.textareaMono, 'field-textarea-mono');
    await page.goto(`${fixture.url}#overview`);
    await page.waitForSelector('#metricSessions');
  });

  // P5：能力位只在「平台 › 该 Agent 平台 › 能力」读；
  // 会话详情只保留「换过平台才给重开」这一条依赖 /agent 的行为。
  if (!original) await test('会话详情不再复述执行体与能力位', async () => {
    await navigate('sessions');
    await page.waitForSelector('#sessionList [data-manage-key="qq:private:100001"]');
    await page.click('#sessionList [data-manage-key="qq:private:100001"]');
    await page.waitForSelector('#detailAgentPreset');
    assert.equal(await page.locator('#sessionDetailBody [data-detail-form="agent"]').count(), 0, '详情不再挂执行体只读卡');
    // 会话只摆自己的三项：预设轴是开关，不铺执行体与对端权限的正文。
    assert.equal(await page.locator('#sessionDetailBody [data-detail-form="capability"], #sessionDetailBody .capability-panel').count(), 0,
      '会话详情不再有对端权限/注入通道的正文');
    assert.equal(await page.locator('.detail-danger [data-detail-agent-reopen][disabled]').count(), 1, '重开按钮常驻，但没有可切换目标时禁用');
    await page.locator('#sessionDetailOverlay [data-modal-close]').first().click();

    // 逐条能力位在平台的「能力 › 原始声明」里，且只剩能力位。
    await openPlatform('agent:dsh');
    await page.click('[data-platform-tab="capabilities"]');
    const raw = page.locator('[data-platform-panel-body] details[data-collapse-id="platform-raw-agent-dsh"]');
    await raw.waitFor({ state: 'attached', timeout: 5000 });
    assert.equal(await raw.getAttribute('open'), null, '原始声明默认折叠');
    await raw.locator(':scope > summary').click();
    const matrix = await raw.textContent();
    assert.match(matrix, /能力位/, '能力位在平台的「能力」里读');
    assert.doesNotMatch(matrix, /提示注入通道|对端权限档/, '注入通道与对端权限档已随能力档层删除');
  });

  if (!original) await test('全局配置：Agent 平台一张卡管默认平台与模型，动作是刷新 / 探活 / 保存', async () => {
    await navigate('config');
    await page.waitForFunction(() => document.getElementById('agentDefaultSelect')?.options.length >= 2);
    // 前面的用例可能已经把默认平台改成 acp：这里跟着当前值走，结束时换回原来那个。
    const initial = await page.locator('#agentDefaultSelect').inputValue();
    assert.ok(['dsh', 'acp'].includes(initial), `默认 Agent 平台应来自注册表，实际 ${initial}`);
    // 运行期事实不再单占一行只读：换默认的后果写在选择框提示里，当下连通结论交给「探活」。
    assert.equal(await page.locator('#agentRunningReadout').count(), 0, '卡片里没有「当前运行」只读行');
    // 一张卡：平台选择与模型控件同属 #section-agent，不再拆出第二张「模型与思考强度」。
    assert.equal(await page.locator('#section-agent-model').count(), 0, '不再拆出单独的模型卡');
    assert.equal(await page.locator('#section-agent #agentModelMount').count(), 1, '模型控件住在同一张卡里');
    // 动作条三个按钮，探活排在刷新后面且同一档样式。
    const cardButtons = await page.locator('#section-agent .form-actions button')
      .evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    assert.deepEqual(cardButtons, ['刷新', '探活', '保存'], '一处动作条：刷新 / 探活 / 保存');
    assert.equal(await page.locator('#agentProbe').getAttribute('class'),
      await page.locator('#agentRefresh').getAttribute('class'), '探活与刷新同一档样式');
    assert.equal(await page.locator('#platformModelMount, #dshProviderSelect, #section-dsh').count(), 0, '全局配置页没有平台详情那份模型卡');
    await page.selectOption('#agentDefaultSelect', 'dsh');
    await page.waitForSelector('#agentModelMount #agentModelProvider', { timeout: 5000 });
    await page.waitForFunction(() => document.getElementById('agentModelProvider')?.options.length > 1);
    assert.equal(await page.locator('#agentModelProvider').inputValue(), 'deepseek-official', '回填该平台自己的配置');
    assert.equal(await page.locator('#agentModel').inputValue(), 'deepseek-flash');

    // 探活：问一次选中的平台，只把结论写进状态位（与平台详情页同一个写口）。
    const [probed] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/platforms/registry/agent/dsh/probe'),
      page.click('#agentProbe'),
    ]);
    assert.equal(probed.request().method(), 'POST', '探活走 POST .../probe');
    assert.equal(probed.status(), 200);
    await page.waitForFunction(() => (document.getElementById('agentMsg')?.textContent || '').includes('探活通过'));
    assert.equal(await page.locator('#agentProbe').isEnabled(), true, '探活完按钮恢复可用');
    assert.equal(await page.locator('#agentSave').isEnabled(), true, '探活不会把保存留在禁用态');

    // 没声明 models 能力位的平台：只少模型控件，卡片与三个按钮都还在。
    await page.selectOption('#agentDefaultSelect', 'acp');
    await page.waitForFunction(() => !document.getElementById('agentModelProvider'));
    assert.equal(await page.locator('#section-agent').isVisible(), true, '没有模型能力时卡片本身不消失');
    assert.equal(await page.locator('#agentProbe').isVisible(), true, '没有模型可配时探活仍然可用');
    await page.selectOption('#agentDefaultSelect', initial);

    // 保存只改一半也能收场：先切到另一个平台写盘，再换回来。
    const other = initial === 'dsh' ? 'acp' : 'dsh';
    const saveAgentCard = async (agentId) => {
      await page.selectOption('#agentDefaultSelect', agentId);
      const written = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/config/runtime' && r.method() === 'POST');
      await page.click('#agentSave');
      assert.deepEqual((await written).postDataJSON(), { defaultAgent: agentId }, '保存把配置面的默认平台写盘');
    };

    await saveAgentCard(other);
    await page.waitForFunction((value) => (document.getElementById('agentMsg')?.textContent || '')
      .includes('已把默认 Agent 平台改为') && document.getElementById('agentDefaultSelect')?.value === value, other);
    assert.match(await page.locator('#agentMsg').textContent(), /重启桥接后生效/, '换默认只落盘，提示里写明要重启');

    // 收拾现场：恢复进入本用例前的配置面，别把「待重启」状态改了。
    await saveAgentCard(initial);
    await page.waitForFunction((value) => {
      const text = document.getElementById('agentMsg')?.textContent || '';
      return document.getElementById('agentDefaultSelect')?.value === value && /^已/.test(text);
    }, initial);
  });

  if (artifacts) {
    await mkdir(resolve(artifacts), { recursive: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const view of original ? ['overview'] : ['overview', 'config', 'persona', 'scheduler', 'operations']) {
      await navigate(view);
      await page.screenshot({ path: resolve(artifacts, `${original ? 'original' : 'desktop'}-${view}.png`), fullPage: true, animations: 'disabled' });
    }
    if (!original) {
      await page.locator('#themeToggle').click();
      for (const view of ['overview', 'config']) {
        await navigate(view);
        await page.screenshot({ path: resolve(artifacts, `dark-${view}.png`), fullPage: true, animations: 'disabled' });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await navigate('overview');
      await page.screenshot({ path: resolve(artifacts, 'dark-mobile-overview.png'), fullPage: true, animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.locator('#themeToggle').click();
    }
  }
  await test('Overview metric band fills the card and survives a cross-page visit', async () => {
    // 页面样式是按需注入的：先访问「全局配置」（它的 page.css 曾经整段复制过总览的指标带领格），
    // 再回总览，列的归属必须仍然由 layout.css 决定 —— 四格均分铺满、右侧不留空列。
    await page.goto(`${fixture.url}#config`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#section-config', { timeout: 5000 });
    await page.goto(`${fixture.url}#overview`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#metricUpstream', { timeout: 5000 });
    const band = await page.evaluate(() => {
      const el = document.querySelector('.overview-summary');
      const style = getComputedStyle(el);
      const content = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const cells = [...el.querySelectorAll('.metric')].map((node) => Math.round(node.getBoundingClientRect().width));
      return { content: Math.round(content), cells, sum: cells.reduce((a, b) => a + b, 0) };
    });
    assert.equal(band.cells.length, 4, '指标带是四格');
    // 均分铺满：四格宽度之和等于卡片内容宽度。旧 bug（五列布局落在四格上）会只剩约 80%。
    assert.ok(Math.abs(band.sum - band.content) <= 2, `四格铺满卡片内容宽：${JSON.stringify(band)}`);
    assert.equal(new Set(band.cells).size, 1, `四格等宽：${JSON.stringify(band.cells)}`);
  });

  await test('No JavaScript errors, unknown API routes or external requests', async () => {
    assert.deepEqual(errors, []);
    assert.deepEqual(fixture.unknownRequests, []);
    assert.deepEqual(blockedRequests, []);
  });
} finally {
  if (browser) await browser.close();
  await fixture.close();
  if (artifacts) {
    await mkdir(resolve(artifacts), { recursive: true });
    await writeFile(resolve(artifacts, 'test-results.json'), JSON.stringify({ original, results, requests: fixture.requests, errors, blockedRequests }, null, 2) + '\n');
  }
}
const failed = results.filter(x => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed; ${fixture.requests.length} isolated mock writes.`);
if (failed.length) process.exitCode = 1;
