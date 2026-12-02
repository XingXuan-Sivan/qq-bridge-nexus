// 共享 Markdown 渲染组件（marked + DOMPurify，vendor 见 ./vendor/markdown.js）。
// 用法：
//   renderMarkdown(container, text)                        // 纯文本渲染
//   renderMarkdown(container, text, { onResolveImage })    // 包内相对图片交给调用方换成 blob URL
// 说明：这里只做「把不可信 Markdown 变成安全 DOM」；样式全部在 markdown.css，跟随主题变量。

const lib = () => window.ConsoleMarkdown || null;

const EXTERNAL = /^(https?:)?\/\//i;

function safeUrl(url) {
  const value = String(url ?? '').trim();
  if (!value) return '';
  if (/^(data|blob):/i.test(value)) return value;
  if (EXTERNAL.test(value)) return value;
  // 其余（相对路径、锚点）由调用方决定是否解析，这里先保留原样。
  return value;
}

function linkify(container) {
  for (const anchor of container.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') ?? '';
    if (/^javascript:/i.test(href)) {
      anchor.removeAttribute('href');
      continue;
    }
    if (EXTERNAL.test(href)) {
      anchor.target = '_blank';
      anchor.rel = 'noreferrer noopener';
    }
  }
}

async function resolveImages(container, onResolveImage) {
  if (typeof onResolveImage !== 'function') return;
  const images = [...container.querySelectorAll('img[src]')];
  await Promise.all(images.map(async (image) => {
    const src = safeUrl(image.getAttribute('src'));
    if (!src || /^(data|blob):/i.test(src) || EXTERNAL.test(src)) return;
    try {
      const resolved = await onResolveImage(src);
      if (resolved) image.src = resolved;
      else image.remove();
    } catch {
      image.remove();
    }
  }));
}

/**
 * 渲染 Markdown 到容器。
 *
 * @param {HTMLElement} container 目标容器
 * @param {string} text Markdown 原文
 * @param {{ onResolveImage?: (src: string) => Promise<string | null> }} [options]
 * @returns {Promise<void>}
 */
export async function renderMarkdown(container, text, { onResolveImage = null } = {}) {
  if (!container) throw new Error('renderMarkdown: container 不能为空');
  const body = String(text ?? '');
  container.classList.add('markdown-body');
  const vendor = lib();
  if (!vendor?.marked?.parse || !vendor?.DOMPurify?.sanitize) {
    container.textContent = body;
    return;
  }
  const html = vendor.marked.parse(body, { gfm: true, breaks: false, async: false });
  container.innerHTML = vendor.DOMPurify.sanitize(html, {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
    FORBID_ATTR: ['style', 'onerror', 'onload'],
    ADD_ATTR: ['target', 'rel'],
  });
  linkify(container);
  await resolveImages(container, onResolveImage);
}
