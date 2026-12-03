// 图标组件：页面上所有「图标位」都走这一份实现，不要在各页各组件里各写一套。
//
// 用法：iconHtml({ icon, title, size, chip, tone, className }) → HTML 片段
//   icon 可以是四种来源里的任意一种：
//     { glyph: '◍' }                  字形（字体图标也归这一类）
//     { svg: '/console-ext/x/icon.svg' } 或 data:image/svg+xml;base64,…  包内 svg
//     { src: 'https://…/logo.png' }   图片（png/jpg/webp/gif/ico）
//     { font: 'bi bi-folder' }        外部图标库的 class（Bootstrap Icons 这类 class 图标）
//   也可以直接传字符串：以 `data:image/svg+xml`、`.svg` 结尾或含 `<svg` 的按 svg 处理，
//   含空格的按 font 处理，其余按字形处理。
//
// 渲染约定：
//   - svg 一律**内联**成 DOM，不用 <img>：<img> 里的 currentColor 拿不到页面颜色，
//     按 currentColor 画的图标在暗色主题下会糊进背景。
//   - 内联走 [data-icon-src] 占位：启动时 hydrateIcons(document) 一次，之后
//     MutationObserver 继续处理动态插入的节点（observeIcons()）。
//   - 图片（位图）退化成 <img>：位图没有 currentColor，按原色显示。
//   - CSP 是 connect-src 'self'，fetch('data:…') 会被拦，所以 data URL 自己解码。
//
// 样式在 icon.css：尺寸只切 size（xs/sm/md/lg），chip 决定要不要外框底。

export const ICON_SIZES = new Set(['xs', 'sm', 'md', 'lg']);

const SVG_HINT = /^(data:image\/svg\+xml|.*\.svg(?:$|[?#]))|^<svg/i;

const cache = new Map();

/** 把 data: URL 解成文本；不是 data: URL 就返回 null。 */
function dataUrlText(url) {
  const m = /^data:([^,]*),(.*)$/is.exec(String(url || ''));
  if (!m) return null;
  const meta = m[1] || '';
  const payload = m[2] || '';
  try {
    if (/;base64/i.test(meta)) {
      const bin = atob(payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

/** 内联前清洗：去掉脚本与事件属性，svg 只留图形本身。 */
function sanitize(text) {
  return String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

/** 取 svg 文本：data URL 直接解、包内路径走 fetch、字符串里本来就是 <svg> 的原样用。 */
async function loadSvg(src) {
  if (cache.has(src)) return cache.get(src);
  const inline = dataUrlText(src);
  let text = null;
  if (inline) text = inline;
  else if (String(src).trim().startsWith('<svg')) text = String(src);
  else {
    try {
      const res = await fetch(src, { credentials: 'same-origin' });
      if (res.ok) text = await res.text();
    } catch {
      text = null;
    }
  }
  text = text && /<svg[\s>]/i.test(text) ? sanitize(text) : null;
  cache.set(src, text);
  return text;
}

/** 一个图标位的中间内容：占位（svg 待内联）或 <img>。 */
function mediaHtml(source) {
  const { kind, value } = source;
  if (kind === 'svg') return `<span class="icon-media" data-icon-src="${esc(value)}"></span>`;
  if (kind === 'img') return `<img class="icon-media" src="${esc(value)}" alt="" decoding="async" loading="lazy">`;
  return `<span class="icon-media icon-media--text">${esc(value)}</span>`;
}

/** 把 icon 参数归一成 { kind, value }；没有可用的来源时用 title 首字兜底。 */
export function normalizeIcon(icon, title = '') {
  if (typeof icon === 'string' && icon.trim()) {
    if (SVG_HINT.test(icon.trim())) return { kind: 'svg', value: icon.trim() };
    if (/\s/.test(icon.trim())) return { kind: 'font', value: icon.trim() };
    return { kind: 'glyph', value: icon.trim() };
  }
  if (icon && typeof icon === 'object') {
    if (icon.svg) return { kind: 'svg', value: String(icon.svg) };
    if (icon.src) return { kind: 'img', value: String(icon.src) };
    if (icon.font) return { kind: 'font', value: String(icon.font) };
    if (icon.glyph) return { kind: 'glyph', value: String(icon.glyph) };
  }
  const fallback = [...String(title || '')][0] || '◈';
  return { kind: 'glyph', value: fallback };
}

export function iconHtml({ icon, title = '', size = 'md', chip = false, tone = '', className = '' } = {}) {
  const sizeClass = ICON_SIZES.has(size) ? `icon--${size}` : 'icon--md';
  const chipClass = chip ? ' icon--chip' : '';
  const toneClass = tone ? ` icon--${esc(tone)}` : '';
  const cls = ['icon', sizeClass, chipClass.trim(), toneClass.trim(), className].filter(Boolean).join(' ');
  const source = normalizeIcon(icon, title);
  const fallbackGlyph = source.kind === 'glyph' ? ` data-icon-fallback="1"` : '';
  const textClass = source.kind === 'font' ? `icon-media icon-media--font` : '';
  const media = source.kind === 'font'
    ? `<i class="${textClass} ${esc(source.value)}" aria-hidden="true"></i>`
    : mediaHtml(source);
  return `<span class="${cls}"${fallbackGlyph} aria-hidden="true">${media}</span>`;
}

/** 内联单个占位。 */
async function hydrateOne(host) {
  const src = host.getAttribute('data-icon-src');
  if (!src) return;
  host.removeAttribute('data-icon-src');
  const text = await loadSvg(src);
  if (!text) {
    const img = document.createElement('img');
    img.className = 'icon-media';
    img.alt = '';
    img.src = src;
    host.replaceChildren(img);
    return;
  }
  host.innerHTML = text;
  const svg = host.firstElementChild;
  if (svg && svg.tagName && svg.tagName.toLowerCase() === 'svg') {
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.classList.add('icon-media');
    // 图标按 currentColor 画才跟主题；作者显式写死的颜色保留。
    svg.setAttribute('focusable', 'false');
  }
}

/** 处理 root 下所有还没内联的占位。 */
export function hydrateIcons(root = document) {
  const list = root.querySelectorAll?.('[data-icon-src]') ?? [];
  for (const host of list) void hydrateOne(host);
}

let observer = null;

/** 观察 DOM 变化，动态插入的图标位也会被内联。整个控制台只调用一次。 */
export function observeIcons() {
  if (observer || typeof MutationObserver !== 'function') return;
  hydrateIcons(document);
  observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('[data-icon-src]')) void hydrateOne(node);
        else if (node.querySelector?.('[data-icon-src]')) hydrateIcons(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
