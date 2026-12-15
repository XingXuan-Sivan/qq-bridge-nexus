// 插件页：清单（一张卡）+ 插件设置弹窗 + 二级详情页（#plugins/<id>）。
//
// 清单只放摘要与插件动作（配置 / 启停 / 重载 / 卸载）：点「配置」直接落详情页的配置标签，
// 点卡片进概览。路由：#plugins 是清单，#plugins/<id>[/<tab>] 是某个插件的详情。两个视图都常驻本页 DOM，
// 切子段只切显隐 —— 来回切不会丢掉清单的滚动位置。设置与安装都在别处：设置进弹窗，安装走市场。
import { invalidatePlugins, marketIndex, pluginListing } from '../../js/plugin-data.js';
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { getCurrentPage, onPageRefresh, onPageRoute, setConsolePage } from '../../js/router.js';
import { cardHtml } from '../../components/card/card.js';
import { tag } from '../../components/tag/tag.js';
import { fitTiles, tileHtml } from '../../components/tile/tile.js';
import { bindSwitches, renderFields } from '../../components/form/form.js';
import { confirmBox } from '../../components/message-box/message-box.js';
import { PLUGINS_FIELDS, pluginStatusTag } from './fields.js';
import { mountPluginDetail, unmountPluginDetail } from './plugin-detail.js';
import { openPluginSettings } from './settings.js';
import { bindSearchBox } from '../../components/search-box/search-box.js';
import { initTabs, tabsHtml } from '../../components/tabs/tabs.js';
import { activate as activateMarket, mount as mountMarket } from './market-tab.js';

const ACTION_LABELS = { enable: '启用', disable: '停用', uninstall: '卸载' };

// 当前画出来的子路由；空表示在清单页。详情只在换插件时重挂：重画会丢掉表单草稿与状态位。
let routeSub = '';
let routeTab = '';

// 最近一次 /api/plugins 的结果与搜索词：筛选只在本地做，不额外打请求。
let loadedPlugins = [];
let searchQuery = '';
// 状态筛选：空 = 全部；active / disabled 看插件状态，updated 看市场里有没有新版本。
let statusFilter = '';
const FILTER_LABELS = { active: '启用', disabled: '停用', updated: '有更新' };

// 市场条目的详情不是路由的一部分：从市场点进来时记下来源，深链刷新按已装插件处理。
let marketEntry = null;
// 插件 id → 市场里的新版本号：只有从市场装过、且源里有更新时才有条目。
let pluginUpdates = new Map();
let updateSource = '';
let listMarkup = null;
let pluginsTabs = null;

// 卡片外壳统一由 card 组件生成（page.html 只留 #pluginsHost 宿主）。
function listCardsHtml() {
  return cardHtml({
    title: '桥接插件',
    description: '可以启用 / 停用 / 重载单个插件，启用状态会写回 config.json 的 <code>plugins</code> 段、重启后保持；改配置进卡片上的「配置」。插件装在 <code>plugins/&lt;id&gt;/</code>；清单格式与权限见 <code>docs/spec/PLUGIN_KERNEL.md</code>。',
    body: `<div data-plugins-fields="toolbar"></div>
      <div data-plugins-fields="list"></div>`,
  });
}

// 渲染工具行与设置块的控件；开关由 bindSwitches 统一接管（值在 aria-checked 上）。
// 必须在 init() 最前面跑：下面的 getElementById 依赖这些节点。
function renderPluginsFields() {
  document.querySelectorAll('[data-plugins-fields]').forEach((host) => {
    const spec = PLUGINS_FIELDS[host.dataset.pluginsFields];
    if (!spec) return;
    if (spec.html) host.innerHTML = spec.html;
    if (!spec.fields) return;
    const mount = spec.mount ? document.getElementById(spec.mount) : host;
    if (!mount) return;
    renderFields(mount, spec.fields, { columns: spec.columns || 2 });
    bindSwitches(mount);
  });
}

// ── 清单 ────────────────────────────────────────────────────────────────────
// 只读视图：加载/校验/失败都在桥接启动时决定，这里不做「伪热重载」。
async function runPluginAction(id, action, button) {
  const label = ACTION_LABELS[action] || action;
  if (action === 'uninstall' && !(await confirmBox({ message: `卸载 ${id}？目录会移到 state/_trash，不会硬删。`, danger: true, confirmText: '卸载' }))) return;
  if (button) button.disabled = true;
  try {
    const data = action === 'uninstall'
      ? await api(`/api/plugins/${encodeURIComponent(id)}`, 'DELETE')
      : await api(`/api/plugins/${encodeURIComponent(id)}/${action}`, 'POST');
    if (!data?.ok) throw new Error(data?.error || '未知错误');
    showConsoleToast(`${id} 已${label}`);
  } catch (error) {
    showConsoleToast(`${id} ${label}失败：${error?.message || '未知错误'}`, 'danger');
  } finally {
    if (button) button.disabled = false;
  }
  notifyPluginsChanged();
}

function setView(name) {
  const host = document.getElementById('pluginsHost');
  if (!host) return;
  for (const view of host.querySelectorAll('[data-plugins-view]')) {
    view.hidden = view.dataset.pluginsView !== name;
  }
}

function detailView() {
  return document.querySelector('#pluginsHost [data-plugins-view="detail"]');
}

/**
 * 按路由画页面：清单常驻，详情按需挂载。
 * 深链（刷新后直接落 #plugins/<id>）不等清单接口——详情自己会拉 /api/plugins/<id>。
 */
function paint({ sub = '', tab = '' } = {}) {
  const next = String(sub ?? '');
  if (!next) {
    unmountPluginDetail();
    routeSub = '';
    routeTab = '';
    setView('list');
    return;
  }
  setView('detail');
  const nextTab = String(tab ?? '');
  if (routeSub === next && routeTab === nextTab) return;
  routeSub = next;
  routeTab = nextTab;
  mountPluginDetail(detailView(), next, {
    tab: nextTab,
    market: marketEntry?.name === next ? marketEntry.source : '',
    onTab: (id) => { setConsolePage('plugins', { sub: next, tab: id }); },
    onBack: () => {
      const fromMarket = marketEntry?.name === next;
      marketEntry = null;
      setConsolePage('plugins', { sub: '' });
      // 从市场进来的，返回时回市场面板，而不是把人丢到「已安装」。
      if (fromMarket) pluginsTabs?.select('market');
    },
    // 写成功只刷新清单：详情保持原样，状态位文案与用户刚敲的值都还在。
    onChanged: () => { notifyPluginsChanged(); },
  });
}

/** 版本标签：有更新时变金并带上箭头，升级在详情页操作。 */
function versionBadge(plugin) {
  const latest = pluginUpdates.get(plugin.id);
  const attrs = { 'data-version-of': plugin.id };
  if (!latest) return tag(`v${plugin.version || '—'}`, { type: 'primary', attrs });
  return tag(`↑ v${latest}`, {
    type: 'warning', attrs,
    title: `有新版本：v${plugin.version || '—'} → v${latest}`,
  });
}

/** 平台与桥接版本：权限、命令、提示词节点都在详情页看，卡片上只留这两句。 */
function factsOf(plugin) {
  const platforms = plugin.platforms || [];
  // all 与「没写」一样表示全平台：这两种情况都说「所有平台」，别写成「支持 1 个平台」。
  const anywhere = !platforms.length || platforms.includes('all');
  const platform = anywhere
    ? { text: '所有平台', title: '清单没有限制平台' }
    : {
      text: platforms.length === 1 ? platforms[0] : `支持 ${platforms.length} 个平台`,
      title: platforms.length === 1 ? '只在这个平台上生效' : platforms.join('、'),
    };
  const core = plugin.coreVersion
    ? { text: `桥接 ${plugin.coreVersion}`, title: '要求这个区间的桥接版本' }
    : { text: '所有桥接版本', title: '清单没有限制桥接版本' };
  return [platform, core];
}

/** 声明了界面 = 清单里有 files.console；停用后入口仍显示，但按钮置灰不可点。 */
function hasConsole(plugin) {
  return typeof plugin?.console === 'string' && plugin.console !== '';
}

/** 一张卡片：图标、名称、版本、状态、介绍、一行标签、平台与桥接版本、动作。 */
function pluginCardHtml(plugin) {
  const toggle = plugin.status === 'active'
    ? `<button class="btn small disable" data-plugin-action="disable" data-plugin-id="${esc(plugin.id)}">停用</button>`
    : `<button class="btn small enable" data-plugin-action="enable" data-plugin-id="${esc(plugin.id)}">启用</button>`;
  const actions = [
    hasConsole(plugin)
      ? plugin.status === 'active'
        ? `<button class="btn small" data-plugin-console="${esc(plugin.id)}" title="打开这个插件的界面">界面</button>`
        : `<button class="btn small" type="button" data-plugin-console="${esc(plugin.id)}" disabled title="插件已停用，启用后才能打开界面">界面</button>`
      : '',
    `<button class="btn small" data-plugin-config="${esc(plugin.id)}" title="打开这个插件的配置标签页">配置</button>`,
    toggle,
    // 内置插件只读：不给卸载按钮，避免点出一个必然失败的请求。
    plugin.builtin ? '' : `<button class="btn small danger" data-plugin-action="uninstall" data-plugin-id="${esc(plugin.id)}">卸载</button>`,
  ].join('');
  return tileHtml({
    id: plugin.id,
    title: plugin.name || plugin.id,
    icon: plugin.icon ? { src: plugin.icon } : null,
    badges: [pluginStatusTag(plugin.status), versionBadge(plugin)],
    description: plugin.description || '这个插件没有写说明。',
    tags: plugin.tags || [],
    facts: factsOf(plugin),
    error: plugin.error || '',
    actions,
    interactive: true,
  });
}

function applyUpdates(snapshot) {
  if (snapshot.source !== updateSource) return;
  const next = new Map();
  for (const item of snapshot.entries) {
    if (item.updateAvailable && item.version) next.set(item.name, item.version);
  }
  if (next.size === pluginUpdates.size && [...next].every(([id, version]) => pluginUpdates.get(id) === version)) return;
  const previous = pluginUpdates;
  pluginUpdates = next;
  if (statusFilter === 'updated') return renderList();
  // 版本变化只替换徽标，保留卡片焦点、已测量的文案和正在操作的按钮。
  const list = document.getElementById('pluginsList');
  if (!list || !listMarkup) return;
  for (const plugin of loadedPlugins) {
    if (previous.get(plugin.id) === next.get(plugin.id)) continue;
    const badge = list.querySelector(`[data-version-of="${CSS.escape(plugin.id)}"]`);
    if (badge) badge.outerHTML = versionBadge(plugin);
  }
  listMarkup = loadedPlugins.filter(matchesView).map(pluginCardHtml).join('');
}

/** 一条插件是否过当前筛选：状态筛选与搜索词是「与」的关系。 */
function matchesView(plugin) {
  if (statusFilter === 'updated' && !pluginUpdates.has(plugin.id)) return false;
  if (statusFilter && statusFilter !== 'updated' && plugin.status !== statusFilter) return false;
  if (!searchQuery) return true;
  return [plugin.id, plugin.name, ...(plugin.tags || [])].join(' ').toLowerCase().includes(searchQuery);
}

/** 按搜索词与状态筛选重画清单（卡片每次都重建，事件靠宿主的委托）。 */
function renderList() {
  const list = document.getElementById('pluginsList');
  if (!list) return;
  if (!loadedPlugins.length) {
    listMarkup = null;
    list.innerHTML = '<div class="meta">没有发现插件。把插件目录放进 <code>plugins/&lt;id&gt;/</code> 后重启桥接，或在下面安装。</div>';
    return;
  }
  const matched = loadedPlugins.filter(matchesView);
  if (!matched.length) {
    listMarkup = null;
    const reason = searchQuery
      ? `没有匹配「${esc(searchQuery)}」的插件`
      : `没有${FILTER_LABELS[statusFilter] ?? ''}的插件`;
    list.innerHTML = `<div class="meta">${reason}。</div>`;
    return;
  }
  const markup = matched.map(pluginCardHtml).join('');
  if (markup === listMarkup) return;
  listMarkup = markup;
  list.innerHTML = markup;
  // 描述两行、标签一行都靠实测宽度收：渲染完再量一次。
  fitTiles(list);
}

async function refreshPlugins({ force = false } = {}) {
  const meta = document.getElementById('pluginsMeta');
  const list = document.getElementById('pluginsList');
  if (!meta || !list) return;
  try {
    const data = await pluginListing({ force });
    const active = data.market?.active || data.market?.indexes?.[0]?.url || '';
    if (updateSource !== active) pluginUpdates.clear();
    updateSource = active;
    loadedPlugins = data.plugins;
    meta.textContent = `共 ${loadedPlugins.length} 个插件`;
    renderList();
    if (force) showConsoleToast('插件状态已刷新');
    if (loadedPlugins.length) void marketIndex(active, applyUpdates).catch(() => {});
    if (pluginsTabs?.current() === 'market') activateMarket();
  } catch (error) {
    const message = `读取失败：${error?.message || '未知错误'}`;
    if (force) showConsoleToast(message, 'danger');
    if (!loadedPlugins.length) list.innerHTML = `<div class="meta err">${esc(message)}</div>`;
  }
}

function notifyPluginsChanged() {
  invalidatePlugins();
  void refreshPlugins();
  document.dispatchEvent(new CustomEvent('console:plugins-changed'));
}

// ── 事件与入口 ──────────────────────────────────────────────────────────────

function openPlugin(id, tab = '') {
  if (!id) return;
  marketEntry = null;
  setConsolePage('plugins', { sub: id, tab });
}

/** 市场里的条目：装过的走同一个详情页，没装过的把来源带过去，详情页据此拉市场接口。 */
function openMarketEntry(name, source) {
  if (!name) return;
  marketEntry = { name, source };
  setConsolePage('plugins', { sub: name });
}

function onClick(event) {
  if (!(event.target instanceof Element)) return;
  const action = event.target.closest('[data-plugin-action]');
  if (action) {
    runPluginAction(action.dataset.pluginId, action.dataset.pluginAction, action);
    return;
  }
  // 卡片上的「配置」直接落到详情页的配置标签：换子路由后由 onPageRoute 挂详情。
  const configButton = event.target.closest('[data-plugin-config]');
  if (configButton) { openPlugin(configButton.dataset.pluginConfig, 'config'); return; }
  const consoleButton = event.target.closest('[data-plugin-console]');
  if (consoleButton) { openPlugin(consoleButton.dataset.pluginConsole, 'console'); return; }
  // 版本标签只是提示，没有点击行为：升级在详情页（页头「更新」按钮）。
  const tile = event.target.closest('[data-tile-id]');
  // 卡片里的按钮自己处理点击，不把整卡当跳转。
  if (tile?.dataset.tileId && !event.target.closest('button, a')) openPlugin(tile.dataset.tileId);
}

/** 卡片是 role="button"：回车/空格与点击等价（与平台清单一致）。 */
function onKey(event) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (!(event.target instanceof Element) || event.target.dataset.tileId === undefined) return;
  event.preventDefault();
  openPlugin(event.target.dataset.tileId);
}

/** 绑定事件、注册刷新回调，并做首次加载。入口脚本启动时调一次。 */
export function init() {
  const host = document.getElementById('pluginsHost');
  if (!host) return;
  host.innerHTML = `
    <div class="stack-page" data-plugins-view="list">
      ${tabsHtml({
    id: 'pluginsTabs',
    attr: 'data-plugins-tab',
    label: '插件分区',
    active: 'installed',
    items: [{ id: 'installed', label: '已安装' }, { id: 'market', label: '市场' }],
  })}
      <div data-plugins-panel="installed">${listCardsHtml()}</div>
      <div data-plugins-panel="market" hidden></div>
    </div>
    <div class="stack-page" data-plugins-view="detail" hidden></div>`;
  // 先拼卡片外壳：下面 renderPluginsFields 与各处 getElementById 都依赖这些节点。
  renderPluginsFields();
  // 已安装 / 市场是两个面板：切面板只切显隐，市场的筛选与滚动位置都留着。
  const listView = host.querySelector('[data-plugins-view="list"]');
  mountMarket(listView.querySelector('[data-plugins-panel="market"]'), {
    onIndex: applyUpdates,
    onOpen: (id) => { openPlugin(id); },
    onOpenEntry: (name, source) => { openMarketEntry(name, source); },
    onChanged: () => { notifyPluginsChanged(); },
  });
  pluginsTabs = initTabs(document.getElementById('pluginsTabs'), {
    attr: 'data-plugins-tab',
    panelAttr: 'data-plugins-panel',
    panels: listView,
    persist: 'plugins-tab',
    onChange: (id) => { if (id === 'market') activateMarket(); },
  });
  pluginsTabs.restore();
  bindSearchBox(document.getElementById('pluginSearch'), (value) => {
    searchQuery = String(value || '').trim().toLowerCase();
    renderList();
  });
  // 状态筛选是本地筛选：切换只重画清单，不重新请求。
  const filter = document.getElementById('pluginsFilter');
  if (filter) {
    filter.addEventListener('change', () => {
      statusFilter = filter.value;
      renderList();
    });
  }
  // 事件委托挂在宿主上：清单每次刷新都重建，监听只绑一次。
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', onKey);
  document.getElementById('pluginsRefresh').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await refreshPlugins({ force: true }); } finally { button.disabled = false; }
  });
  document.getElementById('pluginsReloadAll').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const data = await api('/api/plugins/reload', 'POST');
      if (!Array.isArray(data?.results)) throw new Error(data?.error || '重载失败');
      const failed = (data?.results || []).filter((item) => !item.ok);
      showConsoleToast(failed.length ? `重载完成，${failed.length} 个失败` : '全部插件已重载', failed.length ? 'warning' : 'success');
    } catch (error) {
      showConsoleToast(`全部重载失败：${error?.message || '未知错误'}`, 'danger');
    } finally {
      button.disabled = false;
    }
    notifyPluginsChanged();
  });
  document.getElementById('pluginsSettings').addEventListener('click', () => { openPluginSettings(); });
  function refreshVisible() {
    if (getCurrentPage() === 'plugins' && !routeSub && !document.hidden) void refreshPlugins();
  }
  onPageRefresh('plugins', refreshVisible);
  onPageRoute('plugins', ({ sub, tab }) => paint({ sub, tab }));
  setInterval(refreshVisible, 30_000);
  document.addEventListener('visibilitychange', refreshVisible);
  refreshVisible();
}
