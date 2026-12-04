// 插件 / 人格 / 平台列表共用的小卡片（tile）：图标 + 标题 + 状态标签 + 描述 + 标签行 + 错误 + 操作行。
// 样式沿用 .tile / .tile-head / .tile-actions（都在 components/tile/tile.css），
// 图标位统一走 components/icon 组件（36px 带框图标块，与平台卡一致）。

import { iconHtml as iconComponentHtml } from '../icon/icon.js';

const TEXT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => TEXT_ESCAPES[c]);
const ICON_TONES = new Set(['accent', 'ok', 'warn', 'danger']);

function iconHtml(icon, title) {
  const tone = ICON_TONES.has(icon?.tone) ? icon.tone : '';
  return iconComponentHtml({
    icon: icon?.src ? { svg: icon.src } : { glyph: icon?.glyph },
    title,
    size: 'lg',
    chip: true,
    tone,
  });
}

/**
 * @param {{
 *   id?: string, title: string,
 *   icon?: { glyph?: string, src?: string, tone?: 'accent'|'ok'|'warn'|'danger' },
 *   badges?: string[], meta?: string, description?: string,
 *   tags?: string[], tagRows?: string[][], error?: string, actions?: string,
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
  tagRows = [],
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
  const tagHtml = tags.filter(Boolean).join('');
  // 分类标签与权限标签各占一行：数量多时由调用方截断成「+n」，悬停看全量。
  const rowsHtml = tagRows
    .map((row) => row.filter(Boolean).join(''))
    .filter(Boolean)
    .map((row) => `<div class="row tile-tags">${row}</div>`)
    .join('');
  const inner = body || `
    <div class="tile-head">${iconHtml(icon, title)}<div class="tile-head-body"><strong>${esc(title)}</strong>${badgeHtml}</div></div>
    ${meta ? `<div class="meta">${esc(meta)}</div>` : ''}
    ${description ? `<div class="meta">${esc(description)}</div>` : ''}
    ${tagHtml ? `<div class="row tile-tags">${tagHtml}</div>` : ''}
    ${rowsHtml}`;
  return `<div class="${classes}"${attrs ? ` ${attrs}` : ''}>
    ${inner}
    ${error ? `<div class="meta err">${esc(error)}</div>` : ''}
    ${actions ? `<div class="row tile-actions">${actions}</div>` : ''}
  </div>`;
}
