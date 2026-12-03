// 插件图标块：有图标显示图标，没有就用清单里的首个字形兜底。
// 用法：iconBlockHtml({ icon, glyph, size })  → HTML 片段
//       icon, glyph 二选一；icon 是内核转好的 data URL。
// 样式在 icon-block.css，尺寸只切 size='sm' | 'md'。
//
// 图标按内联 svg 渲染（`[data-icon-src]` 占位，由 js/icons.js 换成内联图形）：
// 插件作者的图标用 `currentColor` 画，内联后颜色跟主题走；直接 <img> 会退化成黑色。
import { esc } from '../../js/ui.js';

const SIZES = new Set(['sm', 'md']);

export function iconBlockHtml({ icon = '', glyph = '◈', size = 'md' } = {}) {
  const cls = `icon-block icon-block--${SIZES.has(size) ? size : 'md'}`;
  if (icon) {
    return `<span class="${cls}" data-icon-src="${esc(icon)}" aria-hidden="true"></span>`;
  }
  return `<span class="${cls}" aria-hidden="true">${glyph || '◈'}</span>`;
}
