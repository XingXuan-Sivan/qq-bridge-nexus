// 控制台侧栏导航：只有这一份数据 + 这一个渲染函数，系统页与插件页共用同一套结构。
//
// 为什么不再把 <button> 写进 index.html：插件页的入口是运行时才知道的，以前是「系统项写死 +
// 插件项 append」，两套元素结构稍有出入（图标字号、选中态颜色、aria 属性）就会露馅。
// 现在 index.html 里只剩一个空的 nav#mainNav，首屏由 syncPlugins() 拉完插件列表后
// 连同系统项一起渲染；插件增删或启停之后整块重绘（几十个节点，代价可以忽略）。

import { iconHtml } from '../components/icon/icon.js';

/** 分组顺序与标题。插件只能往这三个分组里挂（见 docs/spec/PLUGIN_KERNEL.md 的 ui.menus）。 */
export const NAV_GROUPS = [
  { key: 'admin', label: '管理' },
  { key: 'chat', label: '聊天行为' },
  { key: 'ext', label: '扩展' },
];

/**
 * 系统页的导航项。`order` 只用于和插件项一起排序（同组内从小到大），
 * 相邻两项间隔 10，插件声明的 0–9999 直接落在这条轴上。
 */
export const BUILTIN_NAV = [
  { view: 'overview', group: 'admin', label: '运行总览', icon: '◫', order: 10 },
  { view: 'sessions', group: 'admin', label: '会话与审批', icon: '☷', order: 20, countId: 'pendingCount' },
  { view: 'config', group: 'admin', label: '全局配置', icon: '⚙', order: 30 },
  { view: 'platforms', group: 'admin', label: '平台配置', icon: '▣', order: 40 },
  { view: 'operations', group: 'admin', label: '调试与运维', icon: '⌘', order: 50 },
  { view: 'prompt-blocks', group: 'chat', label: '提示词结构', icon: '❖', order: 10 },
  { view: 'persona', group: 'chat', label: '人格与角色', icon: '♥', order: 20, iconClass: 'nav-icon-persona' },
  { view: 'scheduler', group: 'chat', label: '定时任务', icon: '◷', order: 30 },
  { view: 'plugins', group: 'ext', label: '插件', icon: '⧉', order: 10 },
  { view: 'skills', group: 'ext', label: '技能', icon: '✦', order: 20 },
  { view: 'mcp', group: 'ext', label: 'MCP', icon: '⇄', order: 30 },
  { view: 'commands', group: 'ext', label: '命令', icon: '⌥', order: 40 },
];

/** 一个导航项：结构对系统项与插件项完全一致，图标位走 icon 组件。
 *  文字单独包一层 .nav-text：侧栏折叠成迷你态时只收起文字、图标仍在（见 sidebar.css）。
 *  title / aria-label 给折叠后只剩图标的那一项留一个可读的提示。 */
function navItemHtml(item) {
  const iconSource = item.svg ? { svg: item.svg } : { glyph: item.icon || '◈' };
  const iconClass = ['nav-icon', item.iconClass].filter(Boolean).join(' ');
  const attrs = [
    item.view ? `data-view="${esc(item.view)}"` : '',
    `data-order="${Number(item.order) || 0}"`,
    item.pluginId ? `data-plugin-nav="${esc(item.pluginId)}"` : '',
  ].filter(Boolean).join(' ');
  const count = item.countId ? `<span class="nav-count" id="${esc(item.countId)}" hidden></span>` : '';
  return `<button type="button" class="nav-item" ${attrs} title="${esc(item.label)}" aria-label="${esc(item.label)}">${iconHtml({ icon: iconSource, size: 'xs', className: iconClass })}<span class="nav-text">${esc(item.label)}</span>${count}</button>`;
}

/**
 * 渲染整个 #mainNav。
 * @param {{ nav: HTMLElement, plugins?: Array<{ pluginId, label, group, order, svg?, icon? }>, active?: string }} spec
 */
export function renderNav({ nav, plugins = [], active = '' }) {
  if (!nav) return;
  const items = [
    ...BUILTIN_NAV.map((item) => ({ ...item })),
    ...plugins.map((p) => ({
      view: p.pluginId,
      group: p.group || 'ext',
      label: p.label,
      svg: p.svg,
      icon: p.icon,
      order: Number.isFinite(Number(p.order)) ? Number(p.order) : 9000,
      pluginId: p.pluginId,
    })),
  ];

  let html = '';
  for (const group of NAV_GROUPS) {
    const groupItems = items
      .filter((item) => item.group === group.key)
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    if (!groupItems.length) continue;
    html += `<div class="nav-label">${esc(group.label)}</div>`;
    html += groupItems.map(navItemHtml).join('');
  }
  nav.innerHTML = html;
  if (active) setNavActive(nav, active);
}

/** 选中态：与 router 写页面同一套属性（class / aria-current），不另造标记。 */
export function setNavActive(nav, page) {
  for (const button of nav.querySelectorAll('[data-view]')) {
    const on = button.dataset.view === page;
    button.classList.toggle('active', on);
    if (on) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
