// 插件图标块：有图标显示图标，没有就用清单里的首个字形兜底。
// 用法：iconBlockHtml({ icon, glyph, size })  → HTML 片段
//       icon, glyph 二选一；icon 是内核转好的 data URL。
// 样式在 icon-block.css，尺寸只切 size='sm' | 'md'。

const SIZES = new Set(['sm', 'md']);

export function iconBlockHtml({ icon = '', glyph = '◈', size = 'md' } = {}) {
  const cls = `icon-block icon-block--${SIZES.has(size) ? size : 'md'}`;
  if (icon) {
    return `<span class="${cls}"><img src="${icon}" alt="" loading="lazy" decoding="async"></span>`;
  }
  return `<span class="${cls}" aria-hidden="true">${glyph || '◈'}</span>`;
}
