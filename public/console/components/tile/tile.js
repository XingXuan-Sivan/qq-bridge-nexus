// 插件 / 人格 / 平台列表共用的小卡片（tile）：图标 + 标题 + 状态标签 + 补充行 + 介绍 + 标签行 + 事实行 + 错误 + 操作行。
// 样式沿用 .tile / .tile-head / .tile-tags / .tile-desc（都在 components/tile/tile.css），
// 图标位统一走 components/icon 组件（卡片与详情页头共用带框图标块）。

import { iconHtml as iconComponentHtml } from '../icon/icon.js';
import { tag } from '../tag/tag.js';

const TEXT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => TEXT_ESCAPES[c]);
const ICON_TONES = new Set(['accent', 'ok', 'warn', 'danger']);

export function tileIconHtml(icon, title) {
  if (icon === false) return '';
  const tone = ICON_TONES.has(icon?.tone) ? icon.tone : '';
  return iconComponentHtml({
    icon: icon?.src ? { svg: icon.src } : { glyph: icon?.glyph },
    title,
    size: 'xl',
    chip: true,
    tone,
  });
}

/**
 * @param {{
 *   id?: string, title: string,
 *   icon?: false | { glyph?: string, src?: string, tone?: 'accent'|'ok'|'warn'|'danger' },
 *   badges?: string[], meta?: string, description?: string,
 *   tags?: string[], facts?: Array<string | { text: string, title?: string }>, error?: string, actions?: string,
 *   interactive?: boolean, className?: string
 * }} spec
 */
export function tileHtml({
  id = '',
  title = '',
  icon = null,
  badges = [],
  meta = '',
  description = '',
  tags = [],
  facts = '',
  error = '',
  actions = '',
  body = '',
  interactive = false,
  className = '',
} = {}) {
  const classes = ['tile', interactive ? 'tile--interactive' : '', className].filter(Boolean).join(' ');
  const attrs = [id ? `data-tile-id="${esc(id)}"` : '', interactive ? 'role="button" tabindex="0"' : '']
    .filter(Boolean)
    .join(' ');
  const badgeHtml = badges.filter(Boolean).join('');
  // 适用范围（平台、桥接版本）是纯文本：可以给字符串，也可以给 { text, title } 把说明挂到悬停上。
  const factItems = (Array.isArray(facts) ? facts : [facts])
    .filter(Boolean)
    .map((item) => (typeof item === 'string' ? { text: item } : item));
  const factsHtml = factItems
    .map((item) => tag(item.text, { type: item.type ?? 'default', title: item.title ?? '', attrs: { 'data-tile-fact': '' } }))
    .join('');
  // 自定义标签只占一行：放不下时由 fitTiles() 收成「+n」，悬停看全量。
  const tagHtml = tags
    .filter(Boolean)
    .map((name) => tag(name, { attrs: { 'data-tile-tag': '' } }))
    .join('');
  const inner = body || `
    <div class="tile-head">${tileIconHtml(icon, title)}<div class="tile-head-body"><div class="tile-title-row"><strong title="${esc(title)}">${esc(title)}</strong>${badgeHtml}</div>${meta ? `<div class="tile-meta">${esc(meta)}</div>` : ''}</div></div>
    ${description ? `<div class="meta tile-desc" data-tile-desc>${esc(description)}</div>` : ''}
    ${tagHtml ? `<div class="row tile-tags" data-tile-tags>${tagHtml}</div>` : ''}
    ${factsHtml ? `<div class="row tile-tags" data-tile-facts>${factsHtml}</div>` : ''}`;
  return `<div class="${classes}"${attrs ? ` ${attrs}` : ''}>
    ${inner}
    ${error ? `<div class="meta err">${esc(error)}</div>` : ''}
    ${actions ? `<div class="row tile-actions">${actions}</div>` : ''}
  </div>`;
}

// 视口变宽变窄都会改变卡片宽度：这里统一重测一次，页面不用各写一个 resize 监听。
const liveRoots = new Set();
let resizeBound = false;

function bindResize() {
  if (resizeBound || typeof window === 'undefined') return;
  resizeBound = true;
  let frame = 0;
  window.addEventListener('resize', () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      for (const root of liveRoots) {
        if (root.isConnected) fitTiles(root);
        else liveRoots.delete(root);
      }
    });
  });
}

/**
 * 渲染后收尾：介绍超过两行时补 title（悬停看全文），标签行放不下时收成「+n」。
 * 依赖布局宽度，所以由页面在写进 DOM 之后调用；重复调用安全，先复位再算。
 * @param {ParentNode} [root]
 */
export function fitTiles(root = document) {
  liveRoots.add(root);
  bindResize();
  for (const desc of root.querySelectorAll('[data-tile-desc]')) {
    if (desc.scrollHeight > desc.clientHeight + 1) desc.title = desc.textContent.trim();
    else desc.removeAttribute('title');
  }

  for (const row of root.querySelectorAll('[data-tile-tags]')) {
    row.querySelector('[data-tile-more]')?.remove();
    const items = [...row.querySelectorAll('[data-tile-tag]')];
    for (const item of items) item.hidden = false;
    const available = row.clientWidth;
    if (items.length < 2 || !available) continue;

    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 6;
    const widths = items.map((node) => node.offsetWidth);
    const total = widths.reduce((sum, width) => sum + width, 0) + gap * (items.length - 1);
    if (total <= available) continue;

    // 从后往前丢，直到「留下的 + 一个计数标签」放得下；计数标签的宽度随数字变化，所以逐步量。
    let keep = items.length - 1;
    let more = null;
    while (keep >= 0) {
      more?.remove();
      more = document.createElement('span');
      more.className = 'tag';
      more.dataset.tileMore = '';
      more.textContent = `+${items.length - keep}`;
      row.append(more);
      const keptWidth = widths.slice(0, keep).reduce((sum, width) => sum + width, 0);
      const used = keptWidth + gap * keep + more.offsetWidth + (keep ? gap : 0);
      if (used <= available) break;
      keep -= 1;
    }
    if (keep < 0) {
      more?.remove();
      continue;
    }
    for (const item of items.slice(keep)) item.hidden = true;
    more.title = items.slice(keep).map((node) => node.textContent.trim()).join('、');
  }
}
