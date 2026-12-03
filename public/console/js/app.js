// 页面入口：装配各个模块，再启动首屏。所有「能力」都在 ./api.js、./ui.js、./router.js 里，
// 这个文件只负责把数据、页面、事件接起来。
import { api, bootstrapConsoleToken } from './api.js';
import { showConsoleToast, applyPageA11y, fmtAgoMs, esc } from './ui.js';
import { consolePages, getCurrentPage, initRouter, refreshConsolePageGroups, refreshCurrentPage, registerConsolePage, setConsolePage, setSearchCloser, unregisterConsolePage } from './router.js';
import { mountPluginFrame } from './plugin-frame.js';
import { observeIcons } from './icons.js';
import { setMsg } from '../components/message/message.js';
import { loadPlatforms, listPlatforms, platformsLoaded } from './registry.js';

bootstrapConsoleToken();
// 插件图标：把 [data-icon-src] 占位内联成 svg，让 currentColor 生效（暗色主题可见）。
observeIcons();
// 平台注册表（B7 / C7）预热：页面渲染不等网络，先把两侧平台的平台名、会话类型与上限拉回本地。
// 失败时静默（后半启动阶段端点可能还不在），页面本身有「只显示会话里出现过的平台」的降级。
void loadPlatforms().then(() => renderUserPlatformMetric());

// 上游静默时长的人话渲染走 ui.js 的 fmtAgoMs（与平台详情「最近活动」同一份）。
// 上游健康：控制台是唯一的可视化出口（桥接侧只有日志）。
// 指标卡里它只占「用户平台」格的副行：格子标题不依赖具体平台，
// 换成没有上游健康的用户平台时这一行自然变成「未上报」。
function renderUpstreamHealth(sl) {
  // 这两个节点分属不同的页面片段：#snowlumaWarn 在 access，指标卡副行在 overview。
  // 谁在就更新谁，不能因为另一个页面没打开就整体早退。
  const el = document.getElementById('snowlumaWarn');
  const note = document.getElementById('metricUpstream');
  if (!note && !el) return;
  let noteText;
  let tone = '';
  if (!sl || typeof sl !== 'object') {
    noteText = '上游健康未上报';
  } else {
    const degraded = sl.degraded === true;
    const connected = sl.connected === true;
    const ago = sl.lastPacketAgoMs;
    const receiving = Number.isFinite(ago);
    if (degraded) {
      noteText = '上游连着但收不到数据';
      tone = 'err';
    } else if (!connected) {
      noteText = '连不上 QQ 网关，请先启动 SnowLuma';
      tone = 'err';
    } else {
      noteText = '上游正常 · ' + (receiving ? fmtAgoMs(ago) + '前' : '未收到包')
        + ' · ' + (sl.good === false ? 'good=false' : sl.good === true ? 'good=true' : 'good 未上报');
      tone = 'ok';
    }
  }
  // 正常态不上色：这一行与旁边两格的次要文字同一层，出问题（err）才用颜色引起注意。
  if (note) { note.textContent = noteText; note.className = tone === 'ok' ? '' : tone; }
  if (!el) return;
  if (!sl || typeof sl !== 'object' || sl.degraded !== true) { el.hidden = true; return; }
  el.hidden = false;
  const warnHint = document.getElementById('snowlumaWarnHint');
  if (warnHint) warnHint.textContent = sl.hint || '桥接与 QQ 网关的 WebSocket 连着，但一直收不到 QQ 侧的数据。';
  const warnPkt = document.getElementById('snowlumaWarnPkt');
  if (warnPkt) {
    const ago = sl.lastPacketAgoMs;
    warnPkt.textContent = (Number.isFinite(ago) ? fmtAgoMs(ago) + '前' : '从未收到') + (sl.lastPacketKind ? '（' + sl.lastPacketKind + '）' : '');
  }
  const warnGood = document.getElementById('snowlumaWarnGood');
  if (warnGood) warnGood.textContent = sl.good === true ? 'good=true' : sl.good === false ? 'good=false' : 'good 未知';
}

/** 连接方式的人话：适配器声明的 mode，控制台不猜。 */
function connectModeText(agent) {
  if (agent.mode === 'http') return 'HTTP';
  if (agent.mode === 'stdio') return '子进程（stdio）';
  return '连接方式未知';
}

async function refresh() {
  try {
    const s = await api('/api/status');
    updateOverview(s);
    const activityEl = document.getElementById('activity');
    if (activityEl) activityEl.textContent = s.activity || '（空）';
    renderSendLimitHits(s.sendLimit);
  } catch (e) {
    const status = document.getElementById('statusText');
    if (status) status.textContent = '连接中断 · 请检查桥接服务';
    setConnectionError(e);
  }
}


// 会话映射与挂起审批的详情已搬进 pages/sessions/。这里只保留概览指标与导航角标的全局轮询：
// 会话页可见时由页面模块刷新（避免重复请求）；其它页面由这里补上，且元素不存在时安全跳过。
async function refreshSessionMetrics() {
  if (getCurrentPage() === 'sessions') return;
  try {
    const [s, p] = await Promise.all([api('/api/sessions'), api('/api/pending')]);
    const sessionsEl = document.getElementById('metricSessions');
    if (sessionsEl) sessionsEl.textContent = s.sessions.length;
    const pendingEl = document.getElementById('metricPending');
    if (pendingEl) pendingEl.textContent = p.pending.length;
    const countEl = document.getElementById('pendingCount');
    // 侧栏角标只表示「有待处理」：为 0 时整个藏起来，不显示 0 也不显示占位符。
    if (countEl) {
      countEl.textContent = p.pending.length ? String(p.pending.length) : '';
      countEl.hidden = !p.pending.length;
    }
  } catch {}
}

/**
 * 「用户平台」格：已连接的用户侧平台条数。
 *
 * 判据是注册表里每条实例的入站结论（`inboundState.state === 'open'`，即这条实例真的在收），
 * 不是「默认出站实例是哪个」：多装一条实例时这一格跟着变，也不认识任何具体平台名。
 * 悬停落出明细：哪几条在收、总共有几条。
 */
function renderUserPlatformMetric() {
  const el = document.getElementById('metricPlatform');
  if (!el) return;
  if (!platformsLoaded()) {
    el.textContent = '—';
    el.title = '平台注册表读取中';
    return;
  }
  const platforms = listPlatforms('user');
  const connected = platforms.filter((item) => String(item.inboundState?.state ?? '').trim().toLowerCase() === 'open');
  el.textContent = String(connected.length);
  el.title = platforms.length
    ? `${connected.length} / ${platforms.length} 条用户实例已接管`
      + (connected.length ? `：${connected.map((item) => item.label || item.id).join('、')}` : '')
    : '注册表里没有用户平台';
}

function updateOverview(status) {
  // 这里写的节点有的常驻 index.html，有的只在 overview 片段里；逐个判空。
  // Agent 平台读状态投影的身份；用户平台读注册表里各条实例的入站结论（见 renderUserPlatformMetric）。
  const agent = status.agent ?? {};
  const agentLabel = agent.label || 'Agent 平台';
  const connection = document.getElementById('statusText');
  if (connection) {
    connection.textContent = `${agentLabel} ${agent.ready ? '已连接' : '未连接'}`;
    connection.className = 'status-badge ' + (agent.ready ? 'online' : 'offline');
  }
  const agentEl = document.getElementById('metricAgent');
  if (agentEl) {
    agentEl.textContent = agentLabel;
    agentEl.classList.toggle('err', !agent.ready);
  }
  const agentHint = document.getElementById('metricAgentHint');
  if (agentHint) agentHint.textContent = connectModeText(agent) + ' · ' + (agent.ready ? '已连接' : '未连接');
  renderUserPlatformMetric();
  renderUpstreamHealth(status.snowluma);
  const access = document.getElementById('accessSummary');
  if (access) access.textContent = '所有者 ' + (status.owner?.id ?? '未设置') + ' · ' + (status.allowGroups || []).length + ' 个白名单群 · ' + (status.allowPrivate || []).length + ' 位白名单好友';
  const updated = document.getElementById('lastUpdated');
  if (updated) updated.textContent = '状态同步于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const alert = document.getElementById('connectionAlert');
  if (alert) alert.hidden = true;
  const silent = status.roleMode === 'silent';
  const silentToggle = document.getElementById('silentToggle');
  if (silentToggle) {
    silentToggle.classList.toggle('active', silent);
    silentToggle.setAttribute('aria-pressed', String(silent));
  }
}
function setConnectionError(error) {
  const status = document.getElementById('statusText');
  if (status) status.className = 'status-badge offline';
  const agent = document.getElementById('metricAgent');
  if (agent) { agent.textContent = '连接中断'; agent.classList.add('err'); }
  const agentHint = document.getElementById('metricAgentHint');
  if (agentHint) agentHint.textContent = '当前状态可能已过期';
  // 上游健康也一起过期：桥接都联系不上时，别让上一次的结论继续挂着。
  const upstream = document.getElementById('metricUpstream');
  if (upstream) { upstream.textContent = '当前状态可能已过期'; upstream.className = ''; }
  const warn = document.getElementById('snowlumaWarn');
  if (warn) warn.hidden = true;
  const alert = document.getElementById('connectionAlert');
  if (alert) {
    alert.textContent = error.message === '未授权' ? '访问令牌无效或已取消输入。请使用启动日志中的控制台链接重新打开。' : '无法连接桥接服务，当前显示的是上次同步结果。请检查桥接是否运行，再点击右上角刷新。';
    alert.hidden = false;
  }
}
// 概览页模块在首次进入 / 写操作成功后请求补一次状态：页面管交互，状态刷新仍归这里。
document.addEventListener('console:refresh-status', () => { refresh(); refreshSessionMetrics(); });
document.getElementById('refreshConsole').addEventListener('click', async function () {
  this.disabled = true;
  await Promise.allSettled([refresh(), refreshSessionMetrics(), Promise.resolve(refreshCurrentPage())]);
  this.disabled = false;
  if (document.getElementById('connectionAlert').hidden) showConsoleToast('运行状态已刷新');
});

applyPageA11y();

const searchInput = document.getElementById('consoleSearch');
const searchResults = document.getElementById('searchResults');
// 候选框挂到 body：`.page-heading` 带 transform，会把候选框锁在它的层叠上下文里（B3）。
if (searchResults && searchResults.parentElement !== document.body) document.body.appendChild(searchResults);
function positionConsoleSearch() {
  if (!searchResults || searchResults.hidden) return;
  const rect = searchInput.getBoundingClientRect();
  const width = Math.min(360, window.innerWidth - 24);
  searchResults.style.width = `${width}px`;
  searchResults.style.left = `${Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))}px`;
  searchResults.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - 80)}px`;
}
window.addEventListener('resize', positionConsoleSearch);
document.addEventListener('scroll', positionConsoleSearch, true);
// 搜索索引按需重建：片段页（pages/<id>/page.html）在首次进入时才注入 DOM，
// 启动时扫一次会漏掉它们，也会在空 section 上踩到「没有 h2」。
function buildFeatureIndex() {
  const index = [];
  const seen = new Set();
  document.querySelectorAll('section[data-page]').forEach(section => {
    const heading = section.querySelector('h2');
    if (!heading) return;
    const page = section.dataset.page;
    seen.add(page);
    index.push({ page, label: heading.textContent, target: section });
    section.querySelectorAll('details.settings-group>summary,input,textarea,select').forEach(el => {
      let label = el.tagName === 'SUMMARY' ? el.textContent : (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder);
      if (label) index.push({ page, label: label.trim(), target: el });
    });
  });
  // 未注入的片段页也要能搜到（否则「没打开过就搜不到」）：用页面表里的大标题与说明兜底，
  // 只是没有字段级条目——点进去后页面加载完，再搜就有细项了。
  for (const [page, meta] of Object.entries(consolePages)) {
    if (seen.has(page)) continue;
    index.push({ page, label: `${meta[1]} ${meta[2]}`, target: document.getElementById(`section-${page}`) });
  }
  return index;
}
function closeConsoleSearch() { searchResults.hidden = true; searchInput.setAttribute('aria-expanded','false'); }
setSearchCloser(closeConsoleSearch);
searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  searchResults.replaceChildren();
  if (!query) return closeConsoleSearch();
  const matches = buildFeatureIndex().filter(entry => (consolePages[entry.page][0] + entry.label + entry.target.id).toLowerCase().includes(query)).slice(0,12);
  if (!matches.length) { const empty = document.createElement('p'); empty.textContent = '未找到匹配功能，试试「唤醒」「白名单」或「表情」。'; searchResults.append(empty); }
  matches.forEach(entry => {
    const button = document.createElement('button');
    const title = document.createElement('span'); title.textContent = entry.label;
    const caption = document.createElement('small'); caption.textContent = consolePages[entry.page][0];
    button.append(title,caption);
    button.addEventListener('click', () => {
      setConsolePage(entry.page);
      let ancestor = entry.target.closest('details');
      while (ancestor) { ancestor.open = true; ancestor = ancestor.parentElement.closest('details'); }
      entry.target.scrollIntoView({ block:'center', behavior:'instant' });
      if (!entry.target.hasAttribute('tabindex') && !entry.target.matches('input,textarea,select,button,summary')) entry.target.tabIndex = -1;
      entry.target.focus({ preventScroll:true });
      entry.target.classList.add('search-highlight');
      setTimeout(() => entry.target.classList.remove('search-highlight'), 2000);
    });
    searchResults.append(button);
  });
  searchResults.hidden = false;
  searchInput.setAttribute('aria-expanded','true');
  positionConsoleSearch();
});
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeConsoleSearch();
  if ((event.key === 'ArrowDown' || event.key === 'Enter') && !searchResults.hidden) { event.preventDefault(); searchResults.querySelector('button')?.focus(); }
});
document.addEventListener('click', event => { if (!event.target.closest('.search-wrap') && !searchResults.contains(event.target)) closeConsoleSearch(); });
searchResults.addEventListener('keydown', event => { if (event.key === 'Escape') { closeConsoleSearch(); searchInput.focus(); } });

// 「显示令牌」按钮随访问与安全页一起搬到 pages/access/page.js（它挂在 #consoleTokenInput 后面，
// 而那个输入框现在由页面片段注入——留在这里会在启动时对 null 调 .after()）。
// 首屏恢复在 router.js 的 initRouter() 里（文件末尾统一调用）。


function renderSendLimitHits(x) {
  const el = document.getElementById('sendLimitHits');
  if (!el) return;
  if (!x) { el.textContent = '最近 24 小时没有被拦过'; el.className = 'meta'; return; }
  setMsg(el, `⚠️ 最近 24 小时被拦了 ${x.count} 次（${x.keys} 个会话；最近一次 ${new Date(x.lastAt).toLocaleTimeString()}，${x.lastKey}）。AI 经常一次发好几条的话，可以把上限调高一点`, 'err');
}

// 全局：状态轮询 + 概览指标。各页自己的首次加载由 pages/<id>/page.js 的 init 负责。
refresh(); refreshSessionMetrics();
setInterval(() => { refresh(); refreshSessionMetrics(); }, 3000);
// 主题切换（纯前端，不发任何请求；选择写入 localStorage，未选择时跟随系统）
(function () {
  var root = document.documentElement;
  var button = document.getElementById('themeToggle');
  var media = window.matchMedia('(prefers-color-scheme: dark)');
  function stored() {
    try { return localStorage.getItem('qq-console-theme'); } catch (error) { return null; }
  }
  function apply(theme, persist) {
    root.dataset.theme = theme;
    // 插件页面是同源 iframe，自己只在加载时读一次主题；切换主题时由这里把新值写进去。
    for (var frame of document.querySelectorAll('iframe.ext-frame')) {
      try { frame.contentDocument.documentElement.dataset.theme = theme; } catch (error) {}
    }
    if (persist) { try { localStorage.setItem('qq-console-theme', theme); } catch (error) {} }
    var dark = theme === 'dark';
    button.textContent = dark ? '☀' : '☾';
    button.setAttribute('aria-pressed', String(dark));
    button.setAttribute('aria-label', dark ? '切换浅色模式' : '切换深色模式');
    button.title = dark ? '切换到浅色主题' : '切换到深色主题';
  }
  apply(root.dataset.theme === 'dark' ? 'dark' : 'light', false);
  button.addEventListener('click', function () {
    apply(root.dataset.theme === 'dark' ? 'light' : 'dark', true);
  });
  media.addEventListener('change', function (event) {
    if (!stored()) apply(event.matches ? 'dark' : 'light', false);
  });
})();

// 插件页：插件在清单里声明 ui.menus 与 files.console 之后，这里把它注册成**一个独立页面**——
// 有自己的 hash（#<插件 id>）、自己的 section、自己的标题与说明，侧栏入口按 order 插进对应分组。
// 页面内容整块归插件：宿主只提供 iframe 容器，不往里加卡片、说明或按钮。
// 只在「菜单集合变了」时重建导航；插件被禁用/卸载后，下一次同步会摘掉入口并注销页面。
const PLUGIN_NAV_GROUPS = { admin: '管理', chat: '聊天行为', ext: '扩展' };
const pluginPageIds = new Set();
let pluginNavKey = '';

function navItemsOf(nav, labelEl) {
  const items = [];
  for (let el = labelEl.nextElementSibling; el; el = el.nextElementSibling) {
    if (el.classList.contains('nav-label')) break;
    items.push(el);
  }
  return items;
}

/** 插件的页面地址：/console-ext/<id>/<files.console>，逐段编码，允许放在子目录。 */
function pluginPageSrc(plugin) {
  const rel = String(plugin.console || '').replace(/^\/+/, '');
  const path = rel.split('/').filter(Boolean).map((part) => encodeURIComponent(part)).join('/');
  return `/console-ext/${encodeURIComponent(plugin.id)}/${path}`;
}

function registerPluginPage(plugin) {
  registerConsolePage(plugin.id, [plugin.name, plugin.name, plugin.description ?? ''], (host) => {
    host.innerHTML = `<iframe class="ext-frame" title="${esc(plugin.name)}" src="${esc(pluginPageSrc(plugin))}"></iframe>`;
    const frame = host.querySelector('iframe');
    if (frame) mountPluginFrame(frame);
  });
}

function renderPluginNav(entries) {
  const nav = document.getElementById('mainNav');
  if (!nav) return;
  // 插件页的导航项标了 data-plugin-nav：清掉它们，避免把系统页按钮一起删掉。
  nav.querySelectorAll('[data-plugin-nav]').forEach((el) => el.remove());
  for (const entry of entries) {
    const labelEl = [...nav.querySelectorAll('.nav-label')]
      .find((el) => el.textContent.trim() === (PLUGIN_NAV_GROUPS[entry.group] ?? '扩展'));
    if (!labelEl) continue;
    const button = document.createElement('button');
    button.className = 'nav-item';
    button.dataset.view = String(entry.pluginId);
    button.dataset.pluginNav = String(entry.pluginId);
    button.dataset.order = String(entry.order ?? 9999);
    const icon = String(entry.icon || '◈');
    // 字形直接写进 span；包内 svg（以 .svg 结尾）留 [data-icon-src] 占位，
    // 由 js/icons.js 内联成 svg——图标用 currentColor 画，内联后才跟主题。
    const iconHtml = icon.toLowerCase().endsWith('.svg')
      ? `<span class="nav-icon nav-icon-img" data-icon-src="${esc(`/console-ext/${encodeURIComponent(entry.pluginId)}/${icon.replace(/^\/+/, '')}`)}" aria-hidden="true"></span>`
      : `<span class="nav-icon" aria-hidden="true">${esc(icon)}</span>`;
    button.innerHTML = `${iconHtml}${esc(entry.label)}`;
    const next = navItemsOf(nav, labelEl)
      .find((el) => Number(el.dataset.order ?? 9999) > Number(button.dataset.order));
    if (next) nav.insertBefore(button, next);
    else {
      // 组里没有更大的 order：插到这一组最后一项之后（没有项时直接放在组标题后面）。
      const items = navItemsOf(nav, labelEl);
      const last = items[items.length - 1];
      nav.insertBefore(button, last ? last.nextElementSibling : labelEl.nextElementSibling);
    }
  }
  refreshConsolePageGroups();
}

async function syncPlugins() {
  let plugins = [];
  try {
    const result = await api('/api/plugins');
    plugins = Array.isArray(result.plugins) ? result.plugins : [];
  } catch {
    return; // 插件接口不可用时保留上一次的入口，不打扰用户
  }
  const active = plugins.filter((plugin) => String(plugin.status) === 'active');
  const pageful = active.filter((plugin) => typeof plugin.console === 'string' && plugin.console);
  const nextIds = new Set(pageful.map((plugin) => plugin.id));
  for (const id of [...pluginPageIds]) {
    if (nextIds.has(id)) continue;
    pluginPageIds.delete(id);
    unregisterConsolePage(id);
    if (getCurrentPage() === id) setConsolePage('plugins');
  }
  for (const plugin of pageful) {
    registerPluginPage(plugin);
    pluginPageIds.add(plugin.id);
  }
  const entries = [];
  for (const plugin of active) {
    if (!Array.isArray(plugin.menus)) continue;
    for (const menu of plugin.menus) entries.push({ ...menu, pluginId: plugin.id });
  }
  const key = JSON.stringify(entries);
  if (key !== pluginNavKey) {
    pluginNavKey = key;
    renderPluginNav(entries);
  }
}

// 插件页要先注册、路由才能认它的 hash（深链与首屏恢复都依赖页面表）。
// 所以首屏顺序是「先同步插件、再接管路由」；之后靠页面切换即时同步，30 秒兜底。
await syncPlugins();
initRouter();
document.addEventListener('console:page-change', () => { void syncPlugins(); });
setInterval(() => { void syncPlugins(); }, 30000);
