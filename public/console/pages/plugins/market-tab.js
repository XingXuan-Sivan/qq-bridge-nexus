// 插件页的「市场」面板：源清单 → 当前源的索引 → 本地筛选 / 排序 / 分页 → 卡片墙。
//
// 索引一次整份取回（服务端上限 2000 条），搜索、分类与排序都在本地做：换关键词不该再打一次网络，
// 而源不可达时服务端会把上一次的缓存发回来（`stale`），刷新完成后就地替换。
// 卡片、工具栏、分页、提示条、弹窗全部走既有组件；本文件不拼样式，也不定义新的类名。
import { marketIndex, pluginListing } from '../../js/plugin-data.js';
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { alertHtml } from '../../components/alert/alert.js';
import { cardHtml } from '../../components/card/card.js';
import { closeModal, modalHtml, openModal, wireModal } from '../../components/modal/modal.js';
import { pagerHtml, tableToolbarHtml } from '../../components/table/table.js';
import { tag } from '../../components/tag/tag.js';
import { builtinIconHtml } from '../../components/icon/icon.js';
import { fitTiles, tileHtml } from '../../components/tile/tile.js';
import { listPlatforms, loadPlatforms } from '../../js/registry.js';
import { renderFields } from '../../components/form/form.js';

const PAGE_SIZE = 12;
const SOURCES_MODAL = 'pluginMarketSources';
const SOURCES_FIELDS = 'pluginMarketSourceFields';
const LINK_MODAL = 'pluginMarketLink';
const LINK_FIELDS = 'pluginMarketLinkFields';

let host = null;
let generation = 0;
let toolbarKey = '';
let bodyMarkup = '';
let sources = []; // 配置里的源：[{ url, title }]
let source = ''; // 正在浏览的源 url
let activeSource = ''; // 配置里生效的源 url（弹窗里点选的也是它）
// 本机已注册的用户平台 id：市场卡片据此判断「声明的平台本机认不认识」。
let knownPlatforms = new Set();
let entries = []; // 当前源的整份索引
let info = null; // 最近一次 list 的元信息：title / updatedAt / stale
let categories = []; // 本次索引里出现过的分类，按出现次数排
const view = { query: '', category: '', sort: 'name', page: 1 };
let handlers = { onOpen: null, onOpenEntry: null, onChanged: null };
let searchTimer = 0;

/** 挂载面板：宿主里只留三个空槽，内容全部由 reload 画。 */
export function mount(target, options = {}) {
  if (!target) return;
  host = target;
  handlers = {
    onOpen: options.onOpen ?? null,
    onOpenEntry: options.onOpenEntry ?? null,
    onChanged: options.onChanged ?? null,
    onIndex: options.onIndex ?? null,
  };
  if (!host.dataset.marketMounted) {
    host.dataset.marketMounted = '1';
    host.innerHTML = cardHtml({
      title: '插件市场',
      description: '条目来自配置里的索引源：安装只在本机进行，来源与版本会记进插件目录；索引里没有的分类与排序不会凭空出现。',
      body: '<div data-market-fields="toolbar"></div><div data-market-fields="body"></div>',
    });
    host.addEventListener('click', onClick);
    host.addEventListener('input', onInput);
    host.addEventListener('change', onChange);
  }
}

/** 卸载：清掉在途状态，下次进市场重新拉一遍源清单。 */
export function unmount() {
  if (!host) return;
  host.removeEventListener('click', onClick);
  host.removeEventListener('input', onInput);
  host.removeEventListener('change', onChange);
  host.innerHTML = '';
  delete host.dataset.marketMounted;
  host = null;
  generation++;
  toolbarKey = bodyMarkup = '';
  clearTimeout(searchTimer);
  sources = [];
  source = '';
  entries = [];
  info = null;
  categories = [];
  view.query = '';
  view.category = '';
  view.sort = 'name';
  view.page = 1;
}

/** 标签切到市场时调：先复用已有快照，保留用户的筛选状态。 */
export function activate() {
  void reload();
}

function slot(name) {
  return host?.querySelector(`[data-market-fields="${name}"]`) ?? null;
}

function notice({ type = 'info', title = '', description = '' } = {}) {
  const body = slot('body');
  if (!body) return;
  bodyMarkup = '';
  body.innerHTML = alertHtml({ id: 'pluginMarketNotice', type, title, description, boxed: true });
}

async function reload({ refresh = false } = {}) {
  const mine = ++generation;
  void loadPlatforms().then(() => {
    if (!host || mine !== generation) return;
    const ids = listPlatforms('user').map(item => item.id);
    if (knownPlatforms.size === ids.length && ids.every(id => knownPlatforms.has(id))) return;
    knownPlatforms = new Set(ids);
    if (info?.source === source) renderList();
  });
  const toolbar = slot('toolbar');
  if (toolbar && !toolbar.childElementCount) toolbar.innerHTML = tableToolbarHtml({ refresh: { label: '刷新索引' }, meta: '读取索引…' });
  try {
    const listing = await pluginListing();
    if (!host || mine !== generation) return;
    sources = Array.isArray(listing?.market?.indexes) ? listing.market.indexes : [];
    activeSource = String(listing?.market?.active ?? '');
    if (!sources.length) {
      source = '';
      entries = [];
      info = null;
      categories = [];
      renderToolbar();
      notice({
        type: 'info',
        title: '没有配置索引源',
        description: '点工具栏上的「索引源」填一个索引地址，保存后立即生效。',
      });
      return;
    }
    // 生效源由配置决定：没选过就跟着 active 走，active 失效才退回第一条。
    if (!sources.some(item => item.url === activeSource)) activeSource = '';
    if (!source || !sources.some((item) => item.url === source)) source = activeSource || sources[0].url;
    if (info?.source !== source) {
      info = null;
      entries = [];
      categories = [];
      bodyMarkup = '';
      slot('body').replaceChildren();
      renderToolbar();
      document.getElementById('marketMeta').textContent = '读取索引…';
    }
    const result = await marketIndex(source, data => {
      if (!host || mine !== generation || data.source !== source) return;
      handlers.onIndex?.(data);
      if (info === data) return;
      info = data;
      entries = data.entries;
      categories = distinctCategories(entries);
      if (!categories.includes(view.category)) view.category = '';
      if (!sortOptions(entries).some(option => option.value === view.sort)) view.sort = 'name';
      renderToolbar();
      renderList();
    }, { refresh });
    if (!refresh || mine !== generation || !result) return;
    if (result.stale) showConsoleToast('刷新失败，已保留上次索引', 'warning');
    else showConsoleToast('索引已刷新');
  } catch (error) {
    if (!host || mine !== generation) return;
    const message = `索引读取失败：${error?.message || '未知错误'}`;
    if (info) {
      if (refresh) showConsoleToast(message, 'danger');
      return;
    }
    renderToolbar();
    document.getElementById('marketMeta').textContent = '';
    notice({ type: 'danger', title: '源不可达', description: message });
  }
}

function distinctCategories(list) {
  const counts = new Map();
  for (const entry of list) {
    const name = String(entry.category ?? '').trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([name]) => name);
}

/** 排序项只在真有数据时出现：没人填下载量时不摆一个永远空着的选项。 */
function sortOptions(list) {
  const options = [{ value: 'name', label: '按名称' }];
  if (list.some((entry) => Number.isFinite(entry.downloads))) options.push({ value: 'downloads', label: '按下载量' });
  if (list.some((entry) => entry.publishedAt)) options.push({ value: 'published', label: '按发布时间' });
  return options;
}

function renderToolbar() {
  const toolbar = slot('toolbar');
  if (!toolbar) return;
  const filters = [];
  if (sources.length > 1) {
    filters.push({
      id: 'marketSource',
      label: '索引源',
      domId: 'marketSourceFilter',
      value: source,
      options: sources.map((item) => ({ value: item.url, label: item.title || item.url })),
    });
  }
  if (categories.length) {
    filters.push({
      id: 'marketCategory',
      label: '分类',
      domId: 'marketCategoryFilter',
      value: view.category,
      options: [{ value: '', label: '全部类别' }, ...categories.map((name) => ({ value: name, label: name }))],
    });
  }
  if (entries.length) filters.push({
    id: 'marketSort',
    label: '排序',
    domId: 'marketSortFilter',
    value: view.sort,
    options: sortOptions(entries),
  });
  const key = JSON.stringify([source, filters.map(f => f.options), Boolean(entries.length)]);
  if (key === toolbarKey) return;
  toolbarKey = key;
  const search = toolbar.querySelector('#marketSearch');
  const focused = search && search === document.activeElement;
  toolbar.innerHTML = tableToolbarHtml({
    refresh: { label: '刷新索引' },
    filters,
    search: entries.length ? { id: 'marketSearch', placeholder: '搜索名称、作者或标签…', value: search?.value ?? view.query } : undefined,
    meta: '共 0 个插件',
    metaId: 'marketMeta',
    actions: '<button class="btn" type="button" data-market-sources>索引源</button><button class="btn primary" type="button" data-market-link>通过链接安装</button>',
  });
  if (focused && entries.length) {
    const input = toolbar.querySelector('#marketSearch');
    input.focus({ preventScroll: true });
    input.setSelectionRange(search.selectionStart, search.selectionEnd);
  }
}

function matches(entry) {
  if (view.category && String(entry.category ?? '') !== view.category) return false;
  if (!view.query) return true;
  const haystack = [entry.name, entry.title, entry.author, entry.description, ...(entry.tags || [])]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(view.query);
}

function sorted(list) {
  const out = [...list];
  const byName = (left, right) => String(left.title || left.name).localeCompare(String(right.title || right.name), 'zh-Hans-CN');
  if (view.sort === 'downloads') out.sort((left, right) => (Number(right.downloads) || 0) - (Number(left.downloads) || 0) || byName(left, right));
  else if (view.sort === 'published') out.sort((left, right) => String(right.publishedAt ?? '').localeCompare(String(left.publishedAt ?? '')) || byName(left, right));
  else out.sort(byName);
  return out;
}

/** 收集数：跟下载量一样，没有就整段不写。 */
function starsText(count) {
  if (!Number.isFinite(count)) return '';
  return `★${count}`;
}

/** 下载数：过万折成「1.2 万」。 */
function downloadsText(count) {
  if (!Number.isFinite(count)) return '';
  return count >= 10000 ? `⤓${(count / 10000).toFixed(1)}万` : `⤓${count}`;
}

/** 平台与桥接版本：与插件卡同一套说法，两页的卡片才对得上。 */
function factsOf(entry) {
  const platforms = entry.platforms || [];
  // all 与「没写」一样表示全平台：这两种情况都说「所有平台」，别写成「支持 1 个平台」。
  const anywhere = !platforms.length || platforms.includes('all');
  // 声明的平台本机一个都没有时只提示、不禁装：能不能用由装的人判断；提示挂在适用范围那一格。
  const missing = !anywhere && knownPlatforms.size > 0 && !platforms.some((id) => knownPlatforms.has(id));
  const platform = anywhere
    ? { text: '所有平台', title: '清单没有限制平台' }
    : {
      text: platforms.length === 1 ? platforms[0] : `支持 ${platforms.length} 个平台`,
      title: missing ? `${platforms.join('、')}：本机没有这个通道` : (platforms.length === 1 ? '只在这个平台上生效' : platforms.join('、')),
      type: missing ? 'warning' : 'default',
    };
  const core = entry.coreVersion
    ? { text: `桥接 ${entry.coreVersion}`, title: '要求这个区间的桥接版本' }
    : { text: '所有桥接版本', title: '清单没有限制桥接版本' };
  return [platform, core];
}

/** 一张市场卡片：与插件卡同构，多一行作者与收藏/下载。 */
function entryCardHtml(entry) {
  const installed = entry.installed ?? null;
  const actions = [];
  // 详情对两种状态都给：没装看介绍与平台支持，装了看运行情况。
  if (!installed) {
    actions.push(`<button class="btn small primary" type="button" data-market-install="${esc(entry.name)}">安装</button>`);
  } else if (entry.updateAvailable) {
    actions.push(`<button class="btn small primary" type="button" data-market-update="${esc(entry.name)}">更新</button>`);
  }
  actions.push(`<button class="btn small" type="button" ${installed ? 'data-market-open' : 'data-market-open-entry'}="${esc(entry.name)}">详情</button>`);
  // 版本徽标就是更新提示：有更新时整枚变金并戴上箭头，不再另挂「有更新」。
  // 它只是提示，没有点击行为（升级在详情页）；悬停文案与已安装页的徽标保持一致。
  const badges = [
    tag(entry.updateAvailable ? `↑ v${entry.version}` : `v${entry.version}`, {
      type: entry.updateAvailable ? 'warning' : 'primary',
      title: entry.updateAvailable ? `有新版本：v${installed?.version || '—'} → v${entry.version}` : '',
    }),
  ];
  if (installed) badges.push(tag('已安装', { type: 'success' }));
  const facts = [starsText(entry.stars), downloadsText(entry.downloads)].filter(Boolean).join(' · ');
  return tileHtml({
    id: entry.name,
    title: entry.title || entry.name,
    icon: entry.icon ? { src: entry.icon } : null,
    badges,
    meta: [entry.author, facts].filter(Boolean).join(' · '),
    description: entry.description || '',
    tags: [...(entry.category ? [entry.category] : []), ...(entry.tags || [])],
    facts: factsOf(entry),
    actions: actions.join(''),
    interactive: true,
  });
}

function renderList() {
  const body = slot('body');
  const meta = document.getElementById('marketMeta');
  if (!body || !info || info.source !== source) return;
  const list = sorted(entries.filter(matches));
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  view.page = Math.min(Math.max(1, view.page), pages);
  const start = (view.page - 1) * PAGE_SIZE;
  const pageItems = list.slice(start, start + PAGE_SIZE);
  if (meta) {
    meta.textContent = list.length === entries.length
      ? `共 ${entries.length} 个插件`
      : `匹配 ${list.length} / ${entries.length} 个插件`;
  }
  const listHtml = pageItems.length
    ? `<div class="tile-list">${pageItems.map(entryCardHtml).join('')}</div>`
    : `<div class="meta">${entries.length ? '这个源里没有匹配的插件。' : '这个源里还没有插件。'}</div>`;
  const pagerHtmlBlock = pages > 1
    ? `<div class="table-footer"><nav class="pager" role="navigation" aria-label="市场分页">${pagerHtml(view.page, pages)}</nav></div>`
    : '';
  const markup = listHtml + pagerHtmlBlock;
  if (markup === bodyMarkup) return;
  bodyMarkup = markup;
  body.innerHTML = markup;
  // 介绍两行、标签一行都靠实测宽度收：渲染完再量一次。
  fitTiles(body);
}

// ── 动作 ────────────────────────────────────────────────────────────────────

async function installEntry(name, button) {
  if (button) button.disabled = true;
  try {
    const data = await api('/api/plugins/market/install', 'POST', { source, name });
    if (!data?.ok) throw new Error(data?.error || '安装失败');
    showConsoleToast(`已安装 ${data?.plugin?.id || name}`, 'success');
    handlers.onChanged?.();
  } catch (error) {
    showConsoleToast(`安装 ${name} 失败：${error?.message || '未知错误'}`, 'danger');
  } finally {
    if (button) button.disabled = false;
  }
}

async function updateEntry(name, button) {
  if (button) button.disabled = true;
  try {
    const data = await api(`/api/plugins/${encodeURIComponent(name)}/update`, 'POST');
    if (!data?.ok) throw new Error(data?.error || '更新失败');
    showConsoleToast(`已更新 ${name} 到 ${data?.version || '最新版本'}`, 'success');
    handlers.onChanged?.();
  } catch (error) {
    showConsoleToast(`更新 ${name} 失败：${error?.message || '未知错误'}`, 'danger');
  } finally {
    if (button) button.disabled = false;
  }
}

/** 通过链接安装：一个地址输入 + 确定，地址归一成 zip 直链由服务端做。 */
function openLinkInstall() {
  const existing = document.getElementById(LINK_MODAL);
  const overlay = existing || (() => {
    const shell = document.createElement('div');
    shell.innerHTML = modalHtml({
      id: LINK_MODAL,
      title: '通过链接安装',
      body: `<div class="meta">插件地址：支持 zip 直链、<code>owner/repo</code>，以及 GitHub 的 <code>tree/&lt;分支&gt;/&lt;子目录&gt;</code> 地址。</div>
        <div id="${LINK_FIELDS}" class="u-mt-12"></div>`,
      footer: '<span class="modal-status" id="marketLinkMsg"></span>'
        + '<button class="btn" type="button" data-modal-close>取消</button>'
        + '<button class="btn primary" type="button" data-market-link-submit>安装</button>',
    });
    const node = shell.firstElementChild;
    document.body.appendChild(node);
    wireModal(node);
    renderFields(node.querySelector(`#${LINK_FIELDS}`), [
      { type: 'text', name: 'marketLinkInput', placeholder: 'https://example.com/plugin.zip 或 owner/repo' },
    ], { columns: 1 });
    return node;
  })();
  openModal(overlay);
  const input = overlay.querySelector('#marketLinkInput');
  if (input) {
    input.value = '';
    input.focus();
  }
  const msg = overlay.querySelector('#marketLinkMsg');
  if (msg) msg.textContent = '';
}

async function submitLink(button) {
  const input = document.getElementById('marketLinkInput');
  const msg = document.getElementById('marketLinkMsg');
  const url = String(input?.value ?? '').trim();
  if (!url) { if (msg) msg.textContent = '先填一个地址'; return; }
  if (button) button.disabled = true;
  if (msg) msg.textContent = '安装中…';
  try {
    const data = await api('/api/plugins/market/install', 'POST', { url });
    if (!data?.ok) throw new Error(data?.error || '安装失败');
    if (msg) msg.textContent = `已安装 ${data?.plugin?.id || ''}@${data?.plugin?.version || '?'}`;
    showConsoleToast(`已安装 ${data?.plugin?.id || url}`, 'success');
    handlers.onChanged?.();
    closeLink();
  } catch (error) {
    if (msg) msg.textContent = `安装失败：${error?.message || '未知错误'}`;
  } finally {
    if (button) button.disabled = false;
  }
}

function closeLink() {
  closeModal(document.getElementById(LINK_MODAL));
}

function onClick(event) {
  if (!(event.target instanceof Element)) return;
  const install = event.target.closest('[data-market-install]');
  if (install) { void installEntry(install.dataset.marketInstall, install); return; }
  const update = event.target.closest('[data-market-update]');
  if (update) { void updateEntry(update.dataset.marketUpdate, update); return; }
  const openEntry = event.target.closest('[data-market-open-entry]');
  if (openEntry) { handlers.onOpenEntry?.(openEntry.dataset.marketOpenEntry, source); return; }
  const open = event.target.closest('[data-market-open]');
  if (open) { handlers.onOpen?.(open.dataset.marketOpen); return; }
  if (open) { handlers.onOpen?.(open.dataset.marketOpen); return; }
  if (event.target.closest('[data-market-link-submit]')) { void submitLink(event.target.closest('[data-market-link-submit]')); return; }
  if (event.target.closest('[data-market-link]')) { openLinkInstall(); return; }
  if (event.target.closest('[data-market-sources]')) { openSources(); return; }
  const refresh = event.target.closest('[data-table-refresh]');
  if (refresh) {
    refresh.disabled = true;
    void reload({ refresh: true }).finally(() => { refresh.disabled = false; });
    return;
  }
  const pagerButton = event.target.closest('[data-pager-page]');
  if (pagerButton && !pagerButton.disabled) {
    view.page = Number(pagerButton.dataset.pagerPage) || 1;
    renderList();
    return;
  }
  const tile = event.target.closest('[data-tile-id]');
  // 已安装的卡片进本地面板，没装的进市场详情：按钮自己处理点击，不把整卡当跳转。
  if (tile?.dataset.tileId && !event.target.closest('button, a')) {
    const entry = entries.find((item) => item.name === tile.dataset.tileId);
    if (entry?.installed) handlers.onOpen?.(entry.name);
    else handlers.onOpenEntry?.(tile.dataset.tileId, source);
  }
}

function onInput(event) {
  if (!(event.target instanceof Element)) return;
  if (!event.target.matches('#marketSearch')) return;
  const value = String(event.target.value ?? '').trim().toLowerCase();
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    view.query = value;
    view.page = 1;
    renderList();
  }, 180);
}

function onChange(event) {
  if (!(event.target instanceof Element)) return;
  if (event.target.matches('#marketSourceFilter')) {
    source = event.target.value;
    // 切源期间不能拿上一份卡片向新源发安装请求。
    slot('body').replaceChildren();
    bodyMarkup = '';
    info = null;
    view.page = 1;
    void reload();
    return;
  }
  if (event.target.matches('#marketCategoryFilter')) {
    view.category = event.target.value;
    view.page = 1;
    renderList();
    return;
  }
  if (event.target.matches('#marketSortFilter')) {
    view.sort = event.target.value;
    view.page = 1;
    renderList();
  }
}



// ── 索引源 ──────────────────────────────────────────────────────────────────
// 源存在 config.json 的 plugins.market.indexes 里，标题由索引自己给出——这里不让人手填标题。
// 同一时刻只有一个源生效（plugins.market.active）；增删与换源都当场写回，关掉弹窗就能看到新结果。

/** 索引源弹窗：增删和切换生效源都只动草稿，点「保存」才写回配置。 */
let draftSources = [];
let draftActive = '';

/** 索引必须是一个能取到的 http(s) 地址：手填的错地址当场拦下，不要带去保存。 */
function sourceUrlError(raw) {
  const text = String(raw || '').trim();
  if (!text) return '先填一个索引地址';
  let parsed = null;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (!parsed) return '这不是一个完整地址：要 http:// 或 https:// 开头的索引文件地址';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '只支持 http:// 与 https:// 两种地址';
  return '';
}

/** 一行一个源：左边名称与地址，右边垃圾桶；生效的那行整行高亮。 */
function sourceRowsHtml() {
  if (!draftSources.length) return '<p class="meta">还没有索引源，先加一个。</p>';
  return '<div class="market-source-list">'
    + draftSources.map((item, index) => {
      const active = item.url === draftActive;
      const titled = Boolean(item.title) && item.title !== item.url;
      return '<div class="market-source' + (active ? ' is-active' : '') + '" data-market-source="' + index
        + '" role="button" tabindex="0" aria-pressed="' + (active ? 'true' : 'false') + '" title="点一下设为当前生效">'
        + '<div class="market-source-main">'
        + '<div class="market-source-head"><strong>' + esc(titled ? item.title : item.url) + '</strong></div>'
        + '<span class="meta">' + esc(item.url) + '</span>'
        + '</div>'
        + '<button class="btn-icon" type="button" data-market-source-remove="' + index
        + '" aria-label="删掉这个索引源" title="删掉这个索引源">' + builtinIconHtml('trash') + '</button>'
        + '</div>';
    })
    .join('')
    + '</div>';
}

function paintSources(node) {
  const body = node.querySelector('[data-market-sources-body]');
  if (!body) return;
  body.innerHTML = sourceRowsHtml();
}

/** 只有点「保存」才写盘：地址全部合法才提交，服务端补标题并按生效源重读一次。 */
async function saveSources(node) {
  const msg = node.querySelector('#marketSourcesMsg');
  const setMsg = (text) => {
    if (msg) msg.textContent = text;
  };
  const bad = draftSources.map((item) => sourceUrlError(item.url)).find(Boolean);
  if (bad) {
    setMsg(bad);
    return;
  }
  setMsg('正在保存…');
  try {
    const data = await api('/api/plugins/market/indexes', 'POST', { indexes: draftSources, active: draftActive });
    if (!data?.ok) throw new Error(data?.error || '保存失败');
    sources = Array.isArray(data?.indexes) ? data.indexes : [];
    activeSource = String(data?.active ?? '');
    if (source !== activeSource) {
      generation++;
      source = activeSource;
      info = null;
      bodyMarkup = '';
      slot('body').replaceChildren();
      view.page = 1;
    }
    handlers.onChanged?.();
    const unreadable = Array.isArray(data?.unreadable) ? data.unreadable : [];
    if (unreadable.length) {
      setMsg('已保存；这几条索引读不出来：' + unreadable.join('、'));
      return;
    }
    closeModal(node);
  } catch (error) {
    setMsg('保存失败：' + (error?.message || '未知错误'));
  }
}

function openSources() {
  draftSources = sources.map((item) => ({ url: item.url, title: item.title || '' }));
  draftActive = activeSource || draftSources[0]?.url || '';
  const shell = document.createElement('div');
  shell.innerHTML = modalHtml({
    id: SOURCES_MODAL,
    title: '索引源',
    body: '<div class="market-sources">'
      + '<div data-market-sources-body></div>'
      + '<div class="market-source-add">'
      + '<input class="search-box u-flex-1-minw-220" type="url" id="marketSourceInput" placeholder="https://example.com/index.json" autocomplete="off">'
      + '<button class="btn primary" type="button" data-market-source-add>添加</button>'
      + '</div>'
      + alertHtml({
        type: 'warning',
        boxed: true,
        title: '索引由第三方提供',
        description: '只添加你信任的来源：其中的插件安装后以你的权限运行。',
      })
      + '</div>',
    footer: '<span class="modal-status" id="marketSourcesMsg"></span>'
      + '<button class="btn" type="button" data-modal-close>关闭</button>'
      + '<button class="btn primary" type="button" data-market-sources-save>保存</button>',
  });
  const node = shell.firstElementChild;
  document.body.appendChild(node);
  wireModal(node);
  paintSources(node);
  node.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const msg = node.querySelector('#marketSourcesMsg');
    const setMsg = (text) => {
      if (msg) msg.textContent = text;
    };
    const remove = target.closest('[data-market-source-remove]');
    if (remove) {
      const at = Number(remove.dataset.marketSourceRemove);
      const dropped = draftSources[at];
      draftSources = draftSources.filter((_, index) => index !== at);
      if (dropped && dropped.url === draftActive) draftActive = String(draftSources[0]?.url ?? '');
      paintSources(node);
      setMsg('改动还没保存');
      return;
    }
    if (target.closest('[data-market-source-add]')) {
      const input = node.querySelector('#marketSourceInput');
      const url = String(input?.value || '').trim();
      const error = sourceUrlError(url);
      if (error) {
        setMsg(error);
        return;
      }
      if (draftSources.some((item) => item.url === url)) {
        setMsg('这个源已经在列表里了');
        return;
      }
      input.value = '';
      draftSources = [...draftSources, { url, title: '' }];
      if (!draftActive) {
        draftActive = url;
      }
      paintSources(node);
      setMsg('改动还没保存');
      return;
    }
    if (target.closest('[data-market-sources-save]')) {
      void saveSources(node);
      return;
    }
    const row = target.closest('[data-market-source]');
    if (row) {
      const at = Number(row.dataset.marketSource);
      const picked = draftSources[at];
      if (!picked || picked.url === draftActive) return;
      draftActive = picked.url;
      paintSources(node);
      setMsg('改动还没保存');
    }
  });
  openModal(node);
}
