// 共享 Markdown 渲染组件（marked + DOMPurify + highlight.js，vendor 见 ./vendor/markdown.js）。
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

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 非安全上下文或权限被拒时退回 execCommand；临时节点用 CSS 类隐藏，不写内联样式。
    const area = document.createElement('textarea');
    area.className = 'code-copy-area';
    area.setAttribute('readonly', '');
    area.value = text;
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

function codeLanguage(code) {
  const match = /(?:^|\s)language-([\w-]+)/.exec(code.className || '');
  return match ? match[1].toLowerCase() : '';
}

/**
 * 给每个代码块加一条标题栏（语言名 + 复制按钮），并做语法高亮。
 * 未注册的语言只显示复制按钮，正文保持纯文本。
 */
function enhanceCodeBlocks(container) {
  const vendor = lib();
  for (const pre of [...container.querySelectorAll('pre')]) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const language = codeLanguage(code);
    const source = code.textContent ?? '';
    if (language && typeof vendor?.highlight === 'function') {
      const highlighted = vendor.highlight(source, language);
      if (highlighted) code.innerHTML = highlighted;
    }

    const head = document.createElement('div');
    head.className = 'code-block-head';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.textContent = language || '正文';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'code-copy';
    button.textContent = '复制';
    button.addEventListener('click', async () => {
      const ok = await copyText(source);
      button.textContent = ok ? '已复制' : '复制失败';
      button.classList.toggle('is-copied', ok);
      setTimeout(() => {
        button.textContent = '复制';
        button.classList.remove('is-copied');
      }, 1500);
    });
    head.append(label, button);

    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    pre.replaceWith(wrap);
    wrap.append(head, pre);
  }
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
  enhanceCodeBlocks(container);
  linkify(container);
  await resolveImages(container, onResolveImage);
}
