// 控制台路由：页面表、URL（hash）与首屏恢复、面包屑、导航点击。
//
// 设计：这里只管「切哪一页」，不碰任何页面的数据加载；页面自己用 onPageRefresh() 注册
// 「被切进来时要做什么」，避免路由器反过来 import 十几个页面模块。

import { showConsoleToast, applyPageA11y } from './ui.js';
import { initGroups } from '../components/groups/groups.js';
import { hydrateAlerts } from '../components/alert/alert.js';
import { decorateSelects, initSelects } from '../components/select/select.js';
import { initDateFields } from '../components/date/date.js';
import { initTimeFields } from '../components/time/time.js';

// 下拉框统一外观：启动时装一次，之后动态插入的 select 由 MutationObserver 补。
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSelects, { once: true });
else initSelects();
// 日期字段（文本框 + 日历按钮）同理：静态部分启动时装，页面片段在 hydratePage 里补。
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { initDateFields(); initTimeFields(); }, { once: true });
else { initDateFields(); initTimeFields(); }

/** 页面元数据：[标题, 大标题, 说明]。新增页面必须同时加进 #mainNav 的 data-view。 */
export const consolePages = {
  overview: ['运行总览', '让每一次连接，都自然发生。', '掌握桥接状态，轻松管理你的 QQ 智能伙伴。'],
  config: ['全局配置', '把工具与能力，装进一套配置。', '安全与静默、准入、平台行为与系统能力收在一页；预设页只保留预设本体。'],
  sessions: ['会话与审批', '让每一段对话，都有迹可循。', '查看 QQ 与 DSH 的会话映射，以及等待你回复的审批和提问。'],
  platforms: ['平台配置', '接进来的每一侧，都能看清、能改。', '用户平台与 Agent 平台分成两组卡片：来源、能力、配置、调度机制、行为表现、工具与诊断。'],
  persona: ['人格与角色', '给你的伙伴，一点独特个性。', '选择已有角色，或用自己的语言写下新的性格与表达方式。'],
  plugins: ['插件', '把能力，做成可插拔的一块。', '查看插件加载状态、钩子与最近错误；可启停、重载、安装与卸载。启用状态自动写回配置，启停后重启仍保持。'],
  skills: ['技能', '让 AI 知道，自己会什么。', '查看技能库里的技能：可新增、从仓库安装、启停、查看正文与删除。'],
  'prompt-blocks': ['提示词结构', '提示词由哪些节点拼成，一处看清。', '按节点查看提示词拼装顺序，改开关与全局设置；可按会话预览真实提示词。'],
  mcp: ['MCP 与工具', '把外部能力，接成标准接口。', '查看桥接内置 MCP 的真实工具清单，并在本页管理外部 MCP；工具参考已并入本页。'],
  commands: ['命令', '桥接命令，一处看清也管得住。', '按注册表查看桥接命令，并逐条调整权限与启用状态；DSH 与 Agent 平台工具由能力预设负责。'],
  scheduler: ['定时任务', '到点的事，交给桥接记着。', '按时区和规则定时发消息，或叫 AI 到点来说；可以发给管理员私聊、白名单好友和群。'],
  operations: ['日志与运维', '查看运行记录，跟进服务恢复。', '检索日志和终端输出，管理保留策略，查看模型服务状态或维护桥接。'],
};

const PAGE_STORAGE_KEY = 'qqb-console-page';
let currentConsolePage = 'overview';
// 页面子段：sub 选二级条目（如 `agent:dsh`），tab 选页内分段。对路由器是不透明字符串。
let currentSub = '';
let currentTab = '';

/** hash 形状：#<page>[/<sub>[/<tab>]]；没有 sub 时不写尾斜杠。 */
function hashOf(page, sub = '', tab = '') {
  if (!sub) return '#' + page;
  return '#' + [page, sub, tab].filter(Boolean).join('/');
}

/** 页面片段：每页的 DOM 都在 public/console/pages/<id>/page.html，由路由器按需注入。
 *  C7 起 index.html 里只剩空 section —— 不再有「静态页 / 片段页」两种渲染方式。
 *  插件页例外：它由宿主注册（registerConsolePage 的 hydrate），内容整块属于插件自己。
 *  每页只取一次：并发切页复用同一个 Promise，避免重复注入与重复绑定事件。 */
const fragmentLoads = new Map();

// 插件页的宿主：不是「片段 + 模块」，而是调用注册时给的回调，把整页内容交给插件。
const pageHydrators = new Map();

/**
 * 注册一个由插件（或别的运行时来源）带来的页面。
 * 侧栏入口、面包屑、标题、URL 都走与内置页完全相同的机制——插件页不是「插件页面」里的一段。
 * @param {string} id 页面 id，同时是 hash 与 section id
 * @param {[string, string, string]} meta [栏目名, 大标题, 说明]
 * @param {(host: HTMLElement) => void | Promise<void>} hydrate 往 section 里挂页面的函数
 * @returns {boolean} 是否注册成功（id 非法或找不到 main 时返回 false）
 */
export function registerConsolePage(id, meta, hydrate) {
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(String(id))) return false;
  // 页面片段挂在 main 里、页脚之前；宿主 section 只负责显隐，不参与布局。
  const main = document.getElementById('mainContent');
  if (!main) return false;
  let host = document.getElementById(`section-${id}`);
  if (!host) {
    host = document.createElement('section');
    host.id = `section-${id}`;
    host.dataset.page = id;
    host.hidden = true;
    main.insertBefore(host, main.querySelector(':scope > .page-footer'));
  }
  consolePages[id] = meta;
  if (typeof hydrate === 'function') pageHydrators.set(id, hydrate);
  return true;
}

/** 注销一个运行时注册的页面（插件被禁用、卸载或改了清单）。 */
export function unregisterConsolePage(id) {
  delete consolePages[id];
  pageHydrators.delete(id);
  fragmentLoads.delete(id);
  pageRoutes.delete(id);
  pageRefreshers.delete(id);
  document.getElementById(`section-${id}`)?.remove();
  document.querySelector(`link[data-page-css="${id}"]`)?.remove();
}

// 页面进来时要跑的回调：由页面模块注册，路由器只负责触发。
const pageRefreshers = new Map();
// 搜索框的关闭动作由搜索模块注入：路由器不该知道搜索框长在哪。
let searchCloser = () => {};

export function getCurrentPage() { return currentConsolePage; }
export function onPageRefresh(page, fn, { onSamePage = true } = {}) {
  pageRefreshers.set(page, { fn, onSamePage });
}

// 「切页前」拦截：页面有未保存修改时自己弹确认，返回 false 取消本次切页。
// 只做同步判断——异步确认（如「保存并离开」）由页面在弹窗回调里再调一次 setConsolePage。
// 同页换子段也算一次离开，第三参数 `{ fromSub, toSub }` 给二级页判断要不要拦。
let pageLeaveGuard = null;
export function setPageLeaveGuard(fn) { pageLeaveGuard = typeof fn === 'function' ? fn : null; }

// 全局刷新按钮只知道自己被点了，不知道当前页该怎么刷：让页面注册的 refresher 去刷。
export function refreshCurrentPage() {
  const fn = pageRefreshers.get(getCurrentPage())?.fn;
  return typeof fn === 'function' ? fn() : undefined;
}
export function setSearchCloser(fn) { searchCloser = typeof fn === 'function' ? fn : () => {}; }

// 导航分组从 DOM 推导，避免「页面表加了一页、面包屑忘了改」这种漂移。
// 分组标题既可以是直接子元素，也可以在折叠容器（<details>）里：折叠起来不影响归属，
// 里面的页面照样属于那一组（面包屑与搜索都要认得它们）。
// 插件侧栏项是运行时插进 #mainNav 的，插入后调 refreshConsolePageGroups 重算这份表。
export const consolePageGroups = { groups: [], byPage: {}, firstPageOf: () => 'overview' };

function rebuildConsolePageGroups() {
  const groups = [];
  const byPage = {};
  let current = null;
  document.querySelectorAll('#mainNav .nav-label, #mainNav [data-view]').forEach((el) => {
    if (el.classList.contains('nav-label')) {
      current = { label: el.textContent.trim(), pages: [] };
      groups.push(current);
    } else if (current && el.dataset && el.dataset.view) {
      current.pages.push(el.dataset.view);
      byPage[el.dataset.view] = current.label;
    }
  });
  consolePageGroups.groups = groups;
  consolePageGroups.byPage = byPage;
  consolePageGroups.firstPageOf = (label) => groups.find((group) => group.label === label)?.pages[0] ?? 'overview';
}

export function refreshConsolePageGroups() { rebuildConsolePageGroups(); }

rebuildConsolePageGroups();

export function readStoredPage() {
  try { return sessionStorage.getItem(PAGE_STORAGE_KEY); } catch { return null; }
}

export function rememberPage(page) {
  try { sessionStorage.setItem(PAGE_STORAGE_KEY, page); } catch { /* 隐私模式下写不进去，刷新回首页可接受 */ }
}

export function renderBreadcrumb(page) {
  const breadcrumb = document.querySelector('.breadcrumb');
  if (!breadcrumb) return;
  const group = consolePageGroups.byPage[page] ?? '工作空间';
  const link = document.createElement('a');
  link.className = 'crumb-link';
  link.href = '#' + consolePageGroups.firstPageOf(group);
  link.textContent = group;
  const separator = document.createElement('span');
  separator.className = 'crumb-sep';
  separator.setAttribute('aria-hidden', 'true');
  separator.textContent = '/';
  const current = document.createElement('span');
  current.className = 'crumb-current';
  current.setAttribute('aria-current', 'page');
  current.textContent = consolePages[page][0];
  breadcrumb.replaceChildren(link, separator, current);
}

/** 片段页的 DOM 在 pages/<id>/page.html：取一次、注入空 section、再动态 import 页面模块。
 *  失败时只在该 section 里显示占位文案，不影响其它页面（页面之间互不牵连）。 */
function hydratePage(page) {
  if (fragmentLoads.has(page)) return fragmentLoads.get(page);
  const host = document.getElementById(`section-${page}`);
  if (!host) return Promise.resolve();
  const custom = pageHydrators.get(page);
  const load = (custom
    ? Promise.resolve().then(() => custom(host))
    : (async () => {
      const response = await fetch(`/console/pages/${page}/page.html`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      host.innerHTML = await response.text();
      if (!document.querySelector(`link[data-page-css="${page}"]`)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.dataset.pageCss = page;
        link.href = `/console/pages/${page}/page.css`;
        document.head.appendChild(link);
      }
      const module = await import(`/console/pages/${page}/page.js`);
      module.init?.();
    })())
    .then(() => {
      // 折叠分组：默认展开第一组，之后按页面记忆用户展开过哪些（跨页一致的体验）。
      // 必须放在 init() 之后——有些页面的分组是 init() 里渲染出来的。
      initGroups(host, { pageId: page });
      hydrateAlerts(host);
      decorateSelects(host);
      initDateFields(host);
      initTimeFields(host);
      applyPageA11y(host);
      // 就绪标记：字段由 fields.js 的规格在 init() 里渲染，片段 HTML 到位 ≠ 页面可用。
      // 浏览器回归（test-console-ui）与深链定位都等这个标记，避免量到「还没渲染」的空壳。
      host.dataset.pageReady = '1';
    })
    .catch((error) => {
      host.innerHTML = `<div class="meta">页面加载失败：${error?.message || '未知错误'}（刷新重试）</div>`;
      console.error(`[console] 页面片段加载失败：${page}`, error);
    });
  fragmentLoads.set(page, load);
  return load;
}

/** 页面子段回调：页面注册「子段变了要做什么」，路由器在片段就绪后触发。 */
const pageRoutes = new Map();
export function onPageRoute(page, fn) {
  if (typeof fn === 'function') pageRoutes.set(page, fn);
}

/** 把当前子段交给页面：页面模块是在 hydrate 里才注册回调的，所以必须等片段就绪后再查一次。 */
function applyRoute(page, sub, tab) {
  void hydratePage(page).then(() => {
    const fn = pageRoutes.get(page);
    if (typeof fn === 'function') fn({ page, sub, tab });
  });
}

/** 切页（含子段）：只做展示层与 URL，数据加载交给各页面注册的回调。 */
export function setConsolePage(page, { updateHash = true, focus = false, target = '', persist = true, skipGuard = false, sub = '', tab = '' } = {}) {
  if (!Object.hasOwn(consolePages, page)) page = 'overview';
  const nextSub = String(sub ?? '');
  // tab 不必依附 sub：页内分段只靠 tab 表达（如总览跳到「全局配置 › 行为与模型」的价目卡）。
  const nextTab = String(tab ?? '');
  // 离开当前页（或同页换子段）前让页面自己确认（未保存修改）；返回 false 表示用户取消了这次切页。
  const routeChanged = page !== currentConsolePage || nextSub !== currentSub;
  if (!skipGuard && routeChanged && pageLeaveGuard
    && pageLeaveGuard(currentConsolePage, page, { fromSub: currentSub, toSub: nextSub }) === false) return false;
  const previousPage = currentConsolePage;
  const previousSub = currentSub;
  currentConsolePage = page;
  currentSub = nextSub;
  currentTab = nextTab;
  if (persist) rememberPage(page);
  // 只切「页面宿主」（main 里的 section）的显隐：分页器按钮也带 data-page 的数字属性，
  // 不能用全局 [data-page] 选择器，否则点过一次分页后按钮会被当成页面宿主隐藏。
  document.querySelectorAll('main section[data-page]').forEach((el) => {
    el.hidden = el.dataset.page !== page;
  });
  void hydratePage(page);
  // 切入动画只在「换页面」时重放：同一页内的分段 / 标签切换（sub、tab 变化）不重播，
  // 否则整页会跟着闪一下。动画规则在 css/layout.css 的 #mainContent.is-entering，
  // 页面自己不需要（也不允许）写入场动画。移除 → 回流 → 再加回，动画才会重播。
  if (page !== previousPage) {
    const surface = document.getElementById('mainContent');
    if (surface) {
      surface.classList.remove('is-entering');
      void surface.offsetWidth;
      surface.classList.add('is-entering');
    }
  }
  applyRoute(page, currentSub, currentTab);
  // 导航按钮走的是 pushState，不会触发 hashchange/popstate；挂在 body 上的浮动组件
  // （如右下角操作组）只能靠这个事件知道自己该不该显示，否则会跨页残留。
  document.dispatchEvent(new CustomEvent('console:page-change', { detail: { page, sub: currentSub, tab: currentTab, from: previousPage, fromSub: previousSub } }));
  // 导航高亮按 data-view 对齐当前页；data-sub 只用于「一页多入口」的内置页（如平台详情按 agent 分），
  // 插件页是各自独立的页面 id，不靠 sub 区分。
  document.querySelectorAll('#mainNav [data-view]').forEach((button) => {
    const sameSub = !button.dataset.sub || button.dataset.sub === currentSub;
    const selected = button.dataset.view === page && sameSub;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  renderBreadcrumb(page);
  document.getElementById('pageTitle').textContent = consolePages[page][1];
  document.getElementById('pageDescription').textContent = consolePages[page][2];
  document.title = consolePages[page][0] + ' · QQ 桥接控制台';
  if (updateHash && location.hash !== hashOf(page, currentSub, currentTab)) history.pushState({}, '', hashOf(page, currentSub, currentTab));
  searchCloser();
  // 页面自己的刷新节奏（语音库按需探测、人格页重读、插件/技能/MCP 重新拉取等）都由页面注册。
  const refresher = pageRefreshers.get(page);
  if (refresher && (page !== previousPage || refresher.onSamePage)) {
    setTimeout(() => { try { refresher.fn(); } catch { /* 页面自己的错误自己记 */ } }, 0);
  }
  if (focus) {
    document.getElementById('mainContent').focus({ preventScroll: true });
    const targetId = target || 'mainContent';
    // 目标可能在尚未注入的页面片段里，也可能落在还没被页面切出来的页内分段里：
    // 等片段就绪（此时 applyRoute 注册的回调已先执行，标签已切好）再滚，
    // 否则量到的是一个 hidden 容器，scrollIntoView 什么也不会做。
    void hydratePage(page).then(() => {
      // 入场动画与分段里的异步挂载都会在之后改变高度：滚一次就停会落在错误的位置，
      // 所以滚完再看一次，偏了就重滚，最多四次（约 0.5 秒）。
      const settle = (attempt = 0) => {
        const el = document.getElementById(targetId);
        if (!el) return;
        const surface = document.getElementById('mainContent');
        const offset = el.getBoundingClientRect().top - (surface?.getBoundingClientRect().top ?? 0);
        if (Math.abs(offset) >= 4 && attempt < 4) {
          el.scrollIntoView({ block: 'start', behavior: 'instant' });
          requestAnimationFrame(() => setTimeout(() => settle(attempt + 1), 120));
        }
      };
      requestAnimationFrame(() => settle());
    });
  }
  return true;
}

/** 旧页面 id 的重定向表：只允许「删页时的一次性兼容」，不新增别名。 */
const PAGE_ALIASES = Object.freeze({
  reference: 'mcp', // 工具参考并入 MCP 页
  plans: 'platforms', // 运行方案退役：档位改在平台详情与会话里选
});

/** 把旧链接/旧 hash 归一成现行页面 id。 */
function normalizePageHash(page) {
  return PAGE_ALIASES[page] ?? page;
}

/** 解析 `#<page>[/<sub>[/<tab>]]`；页面不认识时返回空 page，由调用方决定回落。 */
export function parsePageHash(hash) {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw) return { page: '', sub: '', tab: '' };
  const [rawPage, ...rest] = raw.split('/');
  const page = normalizePageHash(rawPage);
  if (!Object.hasOwn(consolePages, page)) return { page: '', sub: '', tab: '' };
  return { page, sub: rest[0] ?? '', tab: rest[1] ?? '' };
}

/** 首屏恢复：hash（深链）→ sessionStorage（同标签页刷新）→ overview。 */
function restoreInitialPage() {
  // 旧书签（#reference、#behavior）先归一，再按现行页面表判定，不当成无效页面。
  const route = parsePageHash(location.hash);
  // 下面 replaceState 会把 hash 改写成合法值，所以「进来时带没带 hash」要先记下来，
  // 否则冷启动（无 hash）也会误报「没有这个页面」。
  const hadHash = location.hash.length > 1;
  const storedPage = readStoredPage();
  const initialPage = route.page || (Object.hasOwn(consolePages, storedPage ?? '') ? storedPage : 'overview');
  const initialHash = hashOf(initialPage, route.sub, route.tab);
  setConsolePage(initialPage, { updateHash: false, sub: route.sub, tab: route.tab });
  if (location.hash !== initialHash) history.replaceState({}, '', initialHash);
  if (hadHash && !route.page) showConsoleToast('没有这个页面，已回到上次停留的位置');
}

/** 绑定导航、hash、popstate 与首屏恢复；入口脚本在所有页面模块加载后调一次。 */
export function initRouter() {
  // 事件委托：片段页里的 [data-view]（例如概览页的「已建立会话 / 待处理请求」指标卡）
  // 是在 initRouter 之后才注入的，启动时直接 querySelectorAll 绑定会漏掉它们。
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-view]');
    if (!button) return;
    setConsolePage(button.dataset.view, {
      focus: true,
      target: button.dataset.target,
      sub: button.dataset.sub || '',
      tab: button.dataset.pageTab || '',
    });
  });
  window.addEventListener('hashchange', () => {
    const route = parsePageHash(location.hash);
    if (route.page) {
      // 页面拦下了这次切页（未保存修改）：地址栏已经变了，得改回当前页，否则刷新会跳到没去的页。
      if (setConsolePage(route.page, { updateHash: false, sub: route.sub, tab: route.tab }) === false) {
        history.replaceState({}, '', hashOf(currentConsolePage, currentSub, currentTab));
      } else if (location.hash !== hashOf(route.page, route.sub, route.tab)) {
        history.replaceState({}, '', hashOf(route.page, route.sub, route.tab));
      }
      return;
    }
    // 空 hash 或未知页面：回落到上次停留页/首页，并把地址栏改回来，避免 URL 与页面长期不一致。
    setConsolePage(readStoredPage() ?? 'overview', { updateHash: false });
    history.replaceState({}, '', hashOf(currentConsolePage, currentSub, currentTab));
  });
  // 前进/后退时 hash 也会变，hashchange 已覆盖；这里兜住「只改了 history.state」的情况。
  window.addEventListener('popstate', () => {
    const route = parsePageHash(location.hash);
    if (!route.page) return;
    if (setConsolePage(route.page, { updateHash: false, sub: route.sub, tab: route.tab }) === false) {
      history.replaceState({}, '', hashOf(currentConsolePage, currentSub, currentTab));
    }
  });
  document.querySelector('.skip-link')?.addEventListener('click', (event) => {
    event.preventDefault();
    document.getElementById('mainContent').focus();
    document.getElementById('mainContent').scrollIntoView({ block: 'start', behavior: 'instant' });
  });
  restoreInitialPage();
}
