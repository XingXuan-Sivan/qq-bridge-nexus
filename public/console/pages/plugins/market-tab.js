// 插件页的「市场」面板：源清单 → 当前源的索引 → 本地筛选 / 排序 / 分页 → 卡片墙。
//
// 索引一次整份取回（服务端上限 2000 条），搜索、分类与排序都在本地做：换关键词不该再打一次网络，
// 而源不可达时服务端会把上一次的缓存发回来（`stale`），这里只负责把这件事讲清楚。
// 卡片、工具栏、分页、提示条、弹窗全部走既有组件；本文件不拼样式，也不定义新的类名。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { alertHtml } from '../../components/alert/alert.js';
import { cardHtml } from '../../components/card/card.js';
import { modalHtml, openModal, wireModal } from '../../components/modal/modal.js';
import { pagerHtml, tableToolbarHtml } from '../../components/table/table.js';
import { tag, tagRow } from '../../components/tag/tag.js';
import { tileHtml } from '../../components/tile/tile.js';
import { renderFields } from '../../components/form/form.js';

const PAGE_SIZE = 12;
const SOURCES_MODAL = 'pluginMarketSources';
const SOURCES_FIELDS = 'pluginMarketSourceFields';
const LINK_MODAL = 'pluginMarketLink';
const LINK_FIELDS = 'pluginMarketLinkFields';

let host = null;
let loaded = false;
let sources = []; // 配置里的源：[{ url, title }]
let source = ''; // 正在浏览的源 url
let activeSource = ''; // 配置里生效的源 url（弹窗里点选的也是它）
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
  loaded = false;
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

/** 标签切到市场时调：第一次进来才拉数据，之后保留用户的筛选状态。 */
export function activate() {
  if (!loaded) void reload();
}

function slot(name) {
  return host?.querySelector(`[data-market-fields="${name}"]`) ?? null;
}

function notice({ type = 'info', title = '', description = '' } = {}) {
  const body = slot('body');
  if (!body) return;
  body.innerHTML = alertHtml({ id: 'pluginMarketNotice', type, title, description, boxed: true });
}

async function reload({ refresh = false } = {}) {
  const toolbar = slot('toolbar');
  if (toolbar && !toolbar.childElementCount) toolbar.innerHTML = `<div class="table-toolbar"><div class="table-toolbar-main"><span class="table-toolbar-meta">读取索引…</span></div></div>`;
  try {
    const listing = await api('/api/plugins');
    sources = Array.isArray(listing?.market?.indexes) ? listing.market.indexes : [];
    activeSource = String(listing?.market?.active ?? '');
    if (!sources.length) {
      loaded = true;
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
    if (!source || !sources.some((item) => item.url === source)) source = sources[0].url;
    const query = new URLSearchParams({ source });
    if (refresh) query.set('refresh', '1');
    const data = await api(`/api/plugins/market?${query.toString()}`);
    loaded = true;
    info = data;
    entries = Array.isArray(data?.entries) ? data.entries : [];
    categories = distinctCategories(entries);
    renderToolbar();
    renderList();
  } catch (error) {
    loaded = true;
    notice({
      type: 'danger',
      title: '源不可达',
      description: `拉不到 ${source || '这个源'} 的索引：${error?.message || '未知错误'}`,
    });
  }
}

/** 分类由索引自己决定：出现过才算，次数多的排前面；没有任何分类就不渲染这一格。 */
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
  toolbar.innerHTML = tableToolbarHtml({
    refresh: { label: '刷新索引' },
    filters,
    search: entries.length ? { id: 'marketSearch', placeholder: '搜索名称、作者或标签…', value: view.query } : undefined,
    meta: '共 0 个插件',
    metaId: 'marketMeta',
    actions: '<button class="btn" type="button" data-market-sources>索引源</button><button class="btn" type="button" data-market-link>通过链接安装</button>',
  });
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

function downloadText(count) {
  if (!Number.isFinite(count)) return '';
  return count >= 10000 ? `${(count / 10000).toFixed(1)} 万次下载` : `${count} 次下载`;
}

/** 一张市场卡片：图标、名称、版本与安装状态、作者与下载量、说明、分类与标签、动作。 */
function entryCardHtml(entry) {
  const installed = entry.installed ?? null;
  const actions = [];
  if (!installed) {
    actions.push(`<button class="btn small primary" type="button" data-market-install="${esc(entry.name)}">安装</button>`);
  } else {
    if (entry.updateAvailable) actions.push(`<button class="btn small" type="button" data-market-update="${esc(entry.name)}">更新</button>`);
    actions.push(`<button class="btn small" type="button" data-market-open="${esc(entry.name)}">打开</button>`);
  }
  const badges = [tag(`v${entry.version}`, { type: 'primary' })];
  if (installed) badges.push(tag('已安装', { type: 'ok' }));
  if (entry.updateAvailable) badges.push(tag('有更新', { type: 'warn' }));
  return tileHtml({
    id: entry.name,
    title: entry.title || entry.name,
    icon: entry.icon ? { src: entry.icon } : null,
    badges,
    meta: [entry.author, downloadText(entry.downloads)].filter(Boolean).join(' · '),
    description: entry.description || '',
    tagRows: [
      tagRow(entry.category ? [entry.category] : [], { type: 'primary' }),
      tagRow(entry.tags || []),
    ],
    actions: actions.join(''),
    interactive: true,
  });
}

function renderList() {
  const body = slot('body');
  const meta = document.getElementById('marketMeta');
  if (!body) return;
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
  const stale = info?.stale
    ? alertHtml({ id: 'pluginMarketStale', type: 'warn', boxed: true, title: '源暂时不可达', description: '下面显示的是上一次缓存的索引。' })
    : '';
  const listHtml = pageItems.length
    ? `<div class="tile-list">${pageItems.map(entryCardHtml).join('')}</div>`
    : `<div class="meta">${entries.length ? '这个源里没有匹配的插件。' : '这个源里还没有插件。'}</div>`;
  const pagerHtmlBlock = pages > 1
    ? `<div class="table-footer"><nav class="pager" role="navigation" aria-label="市场分页">${pagerHtml(view.page, pages)}</nav></div>`
    : '';
  body.innerHTML = stale + listHtml + pagerHtmlBlock;
}

// ── 动作 ────────────────────────────────────────────────────────────────────

async function installEntry(name, button) {
  if (button) button.disabled = true;
  try {
    const data = await api('/api/plugins/market/install', 'POST', { source, name });
    showConsoleToast(`已安装 ${data?.plugin?.id || name}`, 'success');
    handlers.onChanged?.();
  } catch (error) {
    showConsoleToast(`安装 ${name} 失败：${error?.message || '未知错误'}`, 'danger');
  } finally {
    if (button) button.disabled = false;
  }
  await reload();
}

async function updateEntry(name, button) {
  if (button) button.disabled = true;
  try {
    const data = await api(`/api/plugins/${encodeURIComponent(name)}/update`, 'POST');
    showConsoleToast(`已更新 ${name} 到 ${data?.version || '最新版本'}`, 'success');
    handlers.onChanged?.();
  } catch (error) {
    showConsoleToast(`更新 ${name} 失败：${error?.message || '未知错误'}`, 'danger');
  } finally {
    if (button) button.disabled = false;
  }
  await reload();
}

/** 通过链接安装：一个地址输入 + 确定，地址归一成 zip 直链由服务端做。 */
function openLinkInstall() {
  const existing = document.getElementById(LINK_MODAL);
  const overlay = existing || (() => {
    const shell = document.createElement('div');
    shell.innerHTML = modalHtml({
      id: LINK_MODAL,
      title: '通过链接安装',
      body: `<div class="meta">支持 zip 直链、<code>owner/repo</code>，以及 GitHub 的 <code>tree/&lt;分支&gt;/&lt;子目录&gt;</code> 地址。</div>
        <div id="${LINK_FIELDS}"></div>`,
      footer: '<span class="modal-status" id="marketLinkMsg"></span>'
        + '<button class="btn" type="button" data-modal-close>取消</button>'
        + '<button class="btn primary" type="button" data-market-link-submit>安装</button>',
    });
    const node = shell.firstElementChild;
    document.body.appendChild(node);
    wireModal(node);
    renderFields(node.querySelector(`#${LINK_FIELDS}`), [
      { type: 'text', name: 'marketLinkInput', label: '插件地址', placeholder: 'https://example.com/plugin.zip 或 owner/repo' },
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
    if (msg) msg.textContent = `已安装 ${data?.plugin?.id || ''}@${data?.plugin?.version || '?'}`;
    showConsoleToast(`已安装 ${data?.plugin?.id || url}`, 'success');
    handlers.onChanged?.();
    document.getElementById(LINK_MODAL)?.classList.remove('is-open');
    closeLink();
  } catch (error) {
    if (msg) msg.textContent = `安装失败：${error?.message || '未知错误'}`;
  } finally {
    if (button) button.disabled = false;
  }
  await reload();
}

function closeLink() {
  const overlay = document.getElementById(LINK_MODAL);
  // 关掉遮罩由 modal 组件负责；这里只把内容清回去，下次打开是干净的。
  if (overlay && typeof overlay.dispatchEvent === 'function') {
    overlay.querySelector('[data-modal-close]')?.click();
  }
}

function onClick(event) {
  if (!(event.target instanceof Element)) return;
  const install = event.target.closest('[data-market-install]');
  if (install) { void installEntry(install.dataset.marketInstall, install); return; }
  const update = event.target.closest('[data-market-update]');
  if (update) { void updateEntry(update.dataset.marketUpdate, update); return; }
  const open = event.target.closest('[data-market-open]');
  if (open) { handlers.onOpen?.(open.dataset.marketOpen); return; }
  if (event.target.closest('[data-market-link-submit]')) { void submitLink(event.target.closest('[data-market-link-submit]')); return; }
  if (event.target.closest('[data-market-link]')) { openLinkInstall(); return; }
  if (event.target.closest('[data-market-sources]')) { openSources(); return; }
  if (event.target.closest('[data-table-refresh]')) { void reload({ refresh: true }); return; }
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

let draftSources = [];
let draftActive = '';

function sourceRowsHtml() {
  if (!draftSources.length) return '<p class="meta">还没有索引源，先加一个。</p>';
  return draftSources.map((item, index) => {
    const active = item.url === draftActive;
    return '<div class="market-source' + (active ? ' is-active' : '') + '" data-market-source="' + index + '" role="button" tabindex="0" title="点一下设为当前生效">'
      + '<div class="market-source-main">'
      + '<strong>' + esc(item.title || item.url) + '</strong>'
      + '<span class="meta">' + esc(item.url) + '</span>'
      + '</div>'
      + (active ? '<span class="meta">当前生效</span>' : '')
      + '<button class="btn small" type="button" data-market-source-remove="' + index + '">删除</button>'
      + '</div>';
  }).join('');
}

function paintSources(node) {
  const body = node.querySelector('[data-market-sources-body]');
  if (!body) return;
  body.innerHTML = sourceRowsHtml();
}

/** 把草稿写回去：服务端补标题、定生效源，然后按新源立刻重读一次。 */
async function commitSources(node, indexes, active, note) {
  const msg = node.querySelector('#marketSourcesMsg');
  if (msg) msg.textContent = note;
  try {
    const data = await api('/api/plugins/market/indexes', 'POST', { indexes, active });
    draftSources = Array.isArray(data?.indexes) ? data.indexes : [];
    draftActive = String(data?.active ?? '');
    activeSource = draftActive;
    sources = draftSources;
    source = draftActive;
    view.page = 1;
    paintSources(node);
    if (msg) msg.textContent = '已保存，正在按新源重读…';
    await reload({ refresh: true });
  } catch (error) {
    if (msg) msg.textContent = '保存失败：' + (error?.message || '未知错误');
  }
}

function openSources() {
  draftSources = sources.map((item) => ({ url: item.url, title: item.title || '' }));
  draftActive = activeSource || draftSources[0]?.url || '';
  const shell = document.createElement('div');
  shell.innerHTML = modalHtml({
    id: SOURCES_MODAL,
    title: '索引源',
    body: '<div class="market-source-list" data-market-sources-body></div>'
      + '<div class="row market-source-add u-mt-12">'
      + '<input class="search-box u-flex-1-minw-220" type="url" id="marketSourceInput" placeholder="https://example.com/index.json" autocomplete="off">'
      + '<button class="btn" type="button" data-market-source-add>添加</button>'
      + '</div>'
      + alertHtml({
        type: 'warning',
        boxed: true,
        className: 'u-mt-12',
        title: '索引由第三方提供',
        description: '只添加你信任的来源：其中的插件安装后以你的权限运行。',
      }),
    footer: '<span class="modal-status" id="marketSourcesMsg"></span>'
      + '<button class="btn" type="button" data-modal-close>关闭</button>',
  });
  const node = shell.firstElementChild;
  document.body.appendChild(node);
  wireModal(node);
  paintSources(node);
  node.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const msg = node.querySelector('#marketSourcesMsg');
    const remove = target.closest('[data-market-source-remove]');
    if (remove) {
      const index = Number(remove.dataset.marketSourceRemove);
      commitSources(node, draftSources.filter((_, at) => at !== index), draftActive, '正在删除…').catch(() => {});
      return;
    }
    if (target.closest('[data-market-source-add]')) {
      const input = node.querySelector('#marketSourceInput');
      const url = String(input?.value || '').trim();
      if (!url) { if (msg) msg.textContent = '先填一个索引地址'; return; }
      if (draftSources.some((item) => item.url === url)) { if (msg) msg.textContent = '这个源已经在列表里了'; return; }
      if (input) input.value = '';
      commitSources(node, [...draftSources, { url, title: '' }], draftActive, '正在读取标题…').catch(() => {});
      return;
    }
    const row = target.closest('[data-market-source]');
    if (row) {
      const picked = draftSources[Number(row.dataset.marketSource)];
      if (!picked || picked.url === draftActive) return;
      commitSources(node, draftSources, picked.url, '正在切换…').catch(() => {});
    }
  });
  openModal(node);
}
