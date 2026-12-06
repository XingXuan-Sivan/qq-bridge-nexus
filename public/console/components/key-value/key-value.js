// 键值表：详情页的只读事实区。`rows` 里的一项可以是 `[键, 值]` 二元组，也可以是
// `{ label, value, wide }` 对象；`wide` 让这一行独占两栏（长路径、长说明这类）。
import { esc } from '../../js/format.js';

const isWide = (row) => Boolean(row && !Array.isArray(row) && row.wide);

function pair(row) {
  return Array.isArray(row) ? row : [row.label, row.value];
}

export function keyValueHtml({ rows = [] } = {}) {
  const list = (rows || []).filter(Boolean);
  if (!list.length) return '';
  // 宽行单独占一行：它和它的空单元格一起被收进自己的 grid，跨两栏。
  const html = list.map((row) => {
    const [label, value] = pair(row);
    if (isWide(row)) {
      return '<div class="kv kv--wide"><div class="kv__value">' + (value ?? '') + '</div></div>';
    }
    return '<div class="kv"><div class="kv__label">' + esc(label) + '</div><div class="kv__value">' + (value ?? '') + '</div></div>';
  }).join('');
  return '<div class="kv-list">' + html + '</div>';
}
