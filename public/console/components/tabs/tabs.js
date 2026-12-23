// 页内分段标签：一条横向标签条 + 面板显隐 + 可选的「记住上次停留的分段」。
// 页面不再各写一套 .page-tabs 标记与切换逻辑：标记用 tabsHtml()，行为用 initTabs()。
//
// 用法：
//   host.innerHTML = tabsHtml({ items: [{ id: 'runtime', label: '行为与模型' }], active: 'runtime', attr: 'data-config-section' });
//   const tabs = initTabs(host, { attr: 'data-config-section', panelAttr: 'data-config-panel', persist: 'qq-console:tab:config', onChange: (id) => {} });
//   tabs.restore();          // 有 persist 时回到上次的分段，没有就停在 active
//   tabs.setCount('pending', 3);   // 标签后的计数；没有计数时显示为空
//
// 面板由页面声明（`<div data-config-panel="runtime" hidden>`），本组件只负责改 hidden 与
// 标签的 is-active / aria-selected / tabindex；面板内部的加载由 onChange 处理。
// 多个标签共用一块面板时传 panelOf（例如两个候选分栏共用一个列表）。

const TEXT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => TEXT_ESCAPES[c]);

const ARROW_KEYS = { ArrowRight: 1, ArrowLeft: -1 };

/**
 * @param {Array<{ id: string, label: string, count?: number|string, title?: string }>} items
 * @param {string} [options.active] 初始选中项；缺省是第一个
 * @param {string} [options.attr] 标签上的标识属性名，默认 data-tab
 * @param {string} [options.compact] 详情页用的紧凑间距
 * @param {string} [options.label] tablist 的无障碍名称
 * @param {string} [options.id] 标签条的节点 id（页面需要直接取到宿主时用）
 * @param {string} [options.className] 追加类名
 */
export function tabsHtml({ items = [], active = '', attr = 'data-tab', compact = false, label = '', id = '', className = '' } = {}) {
  const current = items.some((item) => item.id === active) ? active : (items[0]?.id ?? '');
  const classes = ['tabs', compact ? 'is-compact' : '', className].filter(Boolean).join(' ');
  const idAttr = id ? ` id="${esc(id)}"` : '';
  const buttons = items.map((item) => {
    const on = item.id === current;
    // 计数槽总是渲染：页面可能在拿到数据后调 setCount，届时标签已经画好了。
    const count = `<span class="tabs-count">${item.count === undefined || item.count === null ? '' : esc(item.count)}</span>`;
    const title = item.title ? ` title="${esc(item.title)}"` : '';
    return `<button type="button" class="tabs-tab${on ? ' is-active' : ''}" role="tab"`
      + ` aria-selected="${on}" tabindex="${on ? '0' : '-1'}" ${attr}="${esc(item.id)}"${title}>`
      + `${esc(item.label)}${count}</button>`;
  }).join('');
  const ariaLabel = label ? ` aria-label="${esc(label)}"` : '';
  return `<div class="${classes}" role="tablist"${idAttr}${ariaLabel}>${buttons}</div>`;
}

/**
 * @param {HTMLElement|null} container 标签条宿主
 * @param {{ attr?: string, panelAttr?: string, panels?: Document|HTMLElement, persist?: string, panelOf?: (id: string) => string, onChange?: (id: string) => void }} [options]
 *   panelOf：多个分栏共用一块面板时，把标签 id 映射成面板的标识（例如两个候选分栏共用一个列表）。
 */
export function initTabs(container, { attr = 'data-tab', panelAttr = '', panels = document, persist = '', panelOf, onChange } = {}) {
  if (!container) return { select() {}, current: () => '', setCount() {}, restore() {} };

  const buttons = () => [...container.querySelectorAll(`[${attr}]`)];
  const panelHost = panels || document;
  const panelSelector = panelAttr ? `[${panelAttr}]` : '';
  const idOf = (button) => button.getAttribute(attr) || '';
  const panelKey = (id) => (panelOf ? panelOf(id) : id);

  function current() {
    const active = buttons().find((button) => button.classList.contains('is-active'));
    return active ? idOf(active) : '';
  }

  function paint(id, animate) {
    const motion = animate && current() !== id && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const button of buttons()) {
      const on = idOf(button) === id;
      button.classList.toggle('is-active', on);
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
    }
    if (panelSelector) {
      const key = panelKey(id);
      for (const panel of panelHost.querySelectorAll(panelSelector)) {
        const show = panel.getAttribute(panelAttr) === key;
        // 共用内容区的标签也会替换正文，按选中项变化播放一次。
        panel.hidden = !show;
        if (motion && show) {
          panel.animate?.([{ opacity: 0.68, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
            { duration: 160, easing: 'ease-out' });
        }
      }
    }
  }

  function remember(id) {
    if (!persist) return;
    try { localStorage.setItem(persist, id); } catch { /* 隐私模式下不可用 */ }
  }

  function select(id, { emit = true, animate = true } = {}) {
    if (!buttons().some((button) => idOf(button) === id)) return;
    paint(id, animate);
    remember(id);
    if (emit) onChange?.(id);
  }

  function restore({ emit = true } = {}) {
    let saved = '';
    if (persist) {
      try { saved = localStorage.getItem(persist) ?? ''; } catch { saved = ''; }
    }
    const target = saved && buttons().some((button) => idOf(button) === saved) ? saved : current();
    if (target) select(target, { emit, animate: false });
  }

  function setCount(id, value) {
    const slot = buttons().find((button) => idOf(button) === id)?.querySelector('.tabs-count');
    if (slot) slot.textContent = value === undefined || value === null ? '' : String(value);
  }

  // 事件绑定在宿主上：标签条重绘后仍然生效。
  container.addEventListener('click', (event) => {
    const button = event.target.closest(`[${attr}]`);
    if (!button || !container.contains(button)) return;
    const id = idOf(button);
    if (id && id !== current()) select(id);
  });

  container.addEventListener('keydown', (event) => {
    const list = buttons();
    if (list.length < 2) return;
    const index = list.findIndex((button) => button === document.activeElement);
    let next = -1;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    else if (ARROW_KEYS[event.key]) {
      next = (Math.max(index, 0) + ARROW_KEYS[event.key] + list.length) % list.length;
    }
    if (next < 0 || index < 0) return;
    event.preventDefault();
    list[next].focus();
    select(idOf(list[next]));
  });

  return { select, current, setCount, restore };
}
