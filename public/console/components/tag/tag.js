// 标签组件：状态/分类/来源等短标记。语义色统一走 --pill-* / --warn-* token，
// 页面不再直接写 class="tag tag--xxx" 之外的临时样式。
//
// 用法：tag('内置')、tag('失败', { type: 'danger' })、tag('v1.2', { type: 'primary', size: 'sm' })
// 可点击的标签（如侧栏的「新版本」）：tag('新版本', { type: 'primary', as: 'button' })。
// 返回 HTML 字符串，便于 dataTableHtml / 行模板直接拼接。

const TYPES = new Set(['default', 'primary', 'success', 'warning', 'danger', 'info']);

function escapeAttr(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * @param {string} text
 * @param {{
 *   type?: 'default'|'primary'|'success'|'warning'|'danger'|'info',
 *   size?: ''|'sm', title?: string, attrs?: Record<string, string>,
 *   as?: 'span'|'button'
 * }} [options]
 */
export function tagRow(names, { type = 'default', limit = 3 } = {}) {
  const list = (names || []).filter(Boolean).map(String);
  if (!list.length) return [];
  if (list.length <= limit) return list.map((name) => tag(name, { type }));
  const head = list.slice(0, limit).map((name) => tag(name, { type }));
  // 多出来的收进「+n」，悬停看全量：一行放不下就把卡片撑歪。
  head.push(tag(`+${list.length - limit}`, { title: list.slice(limit).join('、') }));
  return head;
}

export function tag(text, { type = 'default', size = '', title = '', attrs = {}, as = 'span' } = {}) {
  const safeType = TYPES.has(type) ? type : 'default';
  const classes = ['tag'];
  if (safeType !== 'default') classes.push(`tag--${safeType}`);
  if (size === 'sm') classes.push('tag--sm');
  const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
  // 附加属性给调用方做钩子（例如按宽度折叠时要用 data-* 认人），不参与样式。
  const extra = Object.entries(attrs)
    .map(([key, value]) => (value === '' ? ` ${key}` : ` ${key}="${escapeAttr(value)}"`))
    .join('');
  // as:'button' 只换标签名：颜色、尺寸、圆角仍由 .tag 系列决定，点击行为由调用方绑。
  if (as === 'button') {
    return `<button type="button" class="${classes.join(' ')}"${titleAttr}${extra}>${escapeText(text)}</button>`;
  }
  return `<span class="${classes.join(' ')}"${titleAttr}${extra}>${escapeText(text)}</span>`;
}
