// 卡片骨架：header / body / footer，header 与 footer 可选。
// 静态页仍保留 <section class="card span-all"> 结构，但统一由这里生成，避免每页手写。
//
// 用法：host.innerHTML = cardHtml({ title: '模型', description: '…', actions: '<button …>', body: '…' })
//
// variant：'' 是页面主卡；'surface' 是弹窗与表单里的独立小卡——底色降到 surface、
// 不叠阴影、内边距更紧、标题降一档，与会话弹窗里的分组卡同一套观感。
// headLevel：标题层级跟着所在容器走。弹窗标题是 h3 时，卡内只能用 h4。

const TEXT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => TEXT_ESCAPES[c]);

/** 可选样式。未知值直接报错，避免拼错的类名静默退化成主卡。 */
export const CARD_VARIANTS = ['surface'];

const HEAD_LEVELS = [2, 3, 4, 5];

/**
 * @param {{
 *   id?: string, title?: string, note?: string, description?: string,
 *   actions?: string, body?: string, footer?: string,
 *   className?: string, headId?: string, bodyId?: string,
 *   variant?: string, headLevel?: number
 * }} spec
 */
export function cardHtml({
  id = '',
  title = '',
  note = '',
  description = '',
  actions = '',
  body = '',
  footer = '',
  className = '',
  headId = '',
  bodyId = '',
  variant = '',
  headLevel = 2,
} = {}) {
  if (variant && !CARD_VARIANTS.includes(variant)) {
    throw new Error(`cardHtml: 未知卡片变体「${variant}」，可选：${CARD_VARIANTS.join(' / ')}`);
  }
  const level = Number(headLevel);
  if (!HEAD_LEVELS.includes(level)) {
    throw new Error(`cardHtml: 标题层级只能是 ${HEAD_LEVELS.join('~')}，收到「${headLevel}」`);
  }
  const classes = ['card', 'span-all', variant ? `card--${variant}` : '', className].filter(Boolean).join(' ');
  const idAttr = id ? ` id="${esc(id)}"` : '';
  const headClasses = actions ? 'card-head' : 'card-head card-head--plain';
  const head = title
    ? `<div class="${headClasses}"${headId ? ` id="${esc(headId)}"` : ''}>
        <h${level}${note ? ` data-note="${esc(note)}"` : ''}>${esc(title)}</h${level}>
        ${actions ? `<div class="row">${actions}</div>` : ''}
      </div>`
    : '';
  const desc = description ? `<p class="meta">${description}</p>` : '';
  const bodyInner = body ? `<div class="card-body"${bodyId ? ` id="${esc(bodyId)}"` : ''}>${body}</div>` : '';
  const foot = footer ? `<div class="card-foot">${footer}</div>` : '';
  return `<section class="${classes}"${idAttr}>${head}${desc}${bodyInner}${foot}</section>`;
}

/** 直接替换宿主内容并返回新建的 section。 */
export function mountCard(host, spec) {
  if (!host) return null;
  host.innerHTML = cardHtml(spec);
  return host.firstElementChild;
}
