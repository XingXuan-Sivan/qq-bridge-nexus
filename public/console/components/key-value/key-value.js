// 键值网格：把「项目 / 值」两列表格摊成「两对一行」的紧凑版式。
//
// 两列表格一屏只放得下十行左右，剩下的都是留白；同一份事实换成标签在左、值在右的
// 网格，长度减半，也不再给人「这是可排序的数据」的错觉（属性本来就不是数据集）。
// 值允许是 HTML 片段（标签、代码、补充说明），由调用方自己转义；标签一律按纯文本转义。
//
// 用法：keyValueHtml({ rows: [['来源', '<code>builtin</code>'], ['入站', '<span class="tag">…</span>']] })
// 值很长（路径、说明）时给 row 加 wide：{ label: '配置目录', value: …, wide: true }，独占一整行。
// 事实本身有分组时用 groups：keyValueHtml({ groups: [{ title: '标识', rows: [...] }] })，每组一个小标题。

const TEXT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => TEXT_ESCAPES[c]);

/** 一组行渲染成一个 dl；组只是多一层小标题，网格本身与平铺时完全一致。 */
function gridHtml(rows, columns, className) {
  const items = (rows ?? []).filter(Boolean);
  if (!items.length) return '';
  const cells = items.map((row) => {
    const wide = !Array.isArray(row) && row.wide === true;
    const label = Array.isArray(row) ? row[0] : row.label;
    const value = Array.isArray(row) ? row[1] : row.value;
    return `<div class="kv-grid__row${wide ? ' kv-grid__row--wide' : ''}">`
      + `<dt>${esc(label)}</dt><dd>${value ?? '<span class="meta">—</span>'}</dd></div>`;
  }).join('');
  const cols = [1, 2, 3].includes(Number(columns)) ? Number(columns) : 2;
  const classes = ['kv-grid', `kv-grid--${cols}`, className].filter(Boolean).join(' ');
  return `<dl class="${classes}">${cells}</dl>`;
}

/**
 * @param {object} [options]
 * @param {Array<[string, string]|{label:string, value:string, wide?:boolean}>} [options.rows]
 *   一行一个 `[标签, 值]`；对象形式可标 wide（独占整行）。
 * @param {Array<{title: string, rows: Array, columns?: 1|2|3}>} [options.groups]
 *   分组形式；给了 groups 时忽略 rows。空组的行会被跳过，整组为空则不渲染这一组。
 * @param {1|2|3} [options.columns=2] 一行放几对；值长的用 1。
 * @param {string} [options.className]
 */
export function keyValueHtml({ rows = [], groups = [], columns = 2, className = '' } = {}) {
  const sections = (groups ?? []).filter(Boolean);
  if (!sections.length) return gridHtml(rows, columns, className);
  const html = sections.map((group) => {
    const body = gridHtml(group.rows, group.columns ?? columns, className);
    if (!body) return '';
    return `<section class="kv-group">`
      + `<h4 class="kv-group__title">${esc(group.title)}</h4>${body}</section>`;
  }).join('');
  return html ? `<div class="kv-groups">${html}</div>` : '';
}
