// 插件图标的渲染：把包内 svg 内联进页面，让 `currentColor` 生效。
//
// 为什么不直接用 <img src="data:...svg">：插件图标是按 `currentColor` 画的（见
// PLUGIN_KERNEL 的 files.icon 约定）。`<img>` 里的 svg 拿不到页面的 color，
// currentColor 退化成黑色，暗色主题下就糊进背景——用户报过这个现象。
// 内联之后图标颜色跟所在容器的 `color` 走，深浅主题都对。
//
// 约定：`[data-icon-src]` 的元素是占位，取到 svg 文本后替换成内联图形；
// 取不到（不是 svg、网络失败）就保留占位里的字形兜底。
const cache = new Map();

function sanitize(text) {
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '');
}

// 控制台的 CSP 是 `connect-src 'self'`，`fetch('data:...')` 会被拦，所以 data URL 自己解码。
function dataUrlText(src) {
  const match = /^data:([^,]*),(.*)$/s.exec(src);
  if (!match) return '';
  const [, meta, payload] = match;
  try {
    if (/;base64/i.test(meta)) {
      const binary = atob(payload);
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
      return new TextDecoder('utf-8').decode(bytes);
    }
    return decodeURIComponent(payload);
  } catch {
    return '';
  }
}

async function loadIcon(src) {
  if (cache.has(src)) return cache.get(src);
  const pending = (src.startsWith('data:')
    ? Promise.resolve(dataUrlText(src))
    : fetch(src, { credentials: 'same-origin' }).then((res) => (res.ok ? res.text() : ''))
  )
    .then((text) => (/<svg[\s>]/i.test(text) ? sanitize(text) : ''))
    .catch(() => '');
  cache.set(src, pending);
  return pending;
}

async function hydrateOne(host) {
  const src = host.dataset.iconSrc;
  if (!src || host.dataset.iconReady === '1') return;
  host.dataset.iconReady = '1';
  const svg = await loadIcon(src);
  if (svg) {
    host.innerHTML = svg;
    return;
  }
  // 不是 svg（png/jpg/webp）：没法内联，退回 <img>，颜色由图片自己决定。
  if (/^data:image\/(?!svg)/i.test(src)) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = src;
    host.replaceChildren(img);
    return;
  }
  delete host.dataset.iconReady;
}

/**
 * 把 root 下所有 `[data-icon-src]` 占位换成内联 svg。
 * @param {ParentNode} [root] 扫描范围，默认整个文档
 * @returns {Promise<void>}
 */
export async function hydrateIcons(root = document) {
  const hosts = [...root.querySelectorAll('[data-icon-src]')];
  await Promise.all(hosts.map((host) => hydrateOne(host)));
}

/** 监听后续插入的图标占位（列表重渲染、切页、详情页切换都靠它）。 */
export function observeIcons() {
  void hydrateIcons();
  if (typeof MutationObserver !== 'function') return;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('[data-icon-src]')) void hydrateOne(node);
        else if (node.querySelectorAll) void hydrateIcons(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}
