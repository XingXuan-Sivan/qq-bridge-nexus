// 插件页 iframe 的宿主侧：让 iframe 高度等于插件页文档的高度。
//
// 为什么不用固定高度 + 内层滚动：插件页看起来就该和系统页一样——整页跟着内容长，
// 滚动发生在内容区（main）上。固定高度会让页面里出现第二条滚动条、底部还留一段空白，
// 用户已经明确否掉这种做法。
//
// 同源所以父页面能直接读 contentDocument：加载完量一次，之后用 ResizeObserver 盯住
// body 的尺寸变化（切标签、表格分页、图片加载都会触发）。
//
// 量的是「内容最后一行元素的底边」，不是 scrollHeight：插件页的 body 是单栏块流，
// 内容比视口短时 scrollHeight 会被撑到视口高度，用它会把 iframe 定在一个比内容大的值上，
// 页面底部就多出一段空白（用户报过这个现象）。
const MIN_HEIGHT = 320;

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

// 内容底边：沿 body 走一遍，跳过 fixed/hidden，穿进 display:contents 的包装层。
function contentHeight(doc) {
  const body = doc.body;
  if (!body) return MIN_HEIGHT;
  const view = doc.defaultView || window;
  let bottom = 0;
  const walk = (node) => {
    for (const child of node.children) {
      const style = view.getComputedStyle(child);
      if (style.display === 'none' || style.position === 'fixed') continue;
      if (style.display === 'contents') {
        walk(child);
        continue;
      }
      const rect = child.getBoundingClientRect();
      if (rect.height <= 0 && rect.width <= 0) continue;
      bottom = Math.max(bottom, rect.bottom);
    }
  };
  walk(body);
  const padBottom = parseFloat(view.getComputedStyle(body).paddingBottom) || 0;
  return Math.ceil(Math.max(bottom + padBottom, MIN_HEIGHT));
}

/**
 * 把 iframe 挂成「高度自适应内容」。
 * @param {HTMLIFrameElement} frame 目标 iframe
 * @returns {{ remeasure: () => void, syncTheme: (theme?: string) => void }}
 */
export function mountPluginFrame(frame) {
  let observer = null;
  let mutationObserver = null;
  let timers = [];
  let resizeListener = null;

  const detach = () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    for (const timer of timers) clearTimeout(timer);
    timers = [];
    if (resizeListener) {
      resizeListener();
      resizeListener = null;
    }
  };

  const remeasure = () => {
    if (!frame || frame.hidden) return;
    const doc = frame.contentDocument;
    if (!doc || !doc.documentElement) return;
    const height = contentHeight(doc);
    if (frame.style.height !== `${height}px`) frame.style.height = `${height}px`;
  };

  const syncTheme = (theme) => {
    const doc = frame?.contentDocument;
    if (!doc || !doc.documentElement) return;
    const next = theme || currentTheme();
    if (doc.documentElement.dataset.theme !== next) {
      doc.documentElement.dataset.theme = next;
    }
  };

  const bind = () => {
    detach();
    const doc = frame?.contentDocument;
    if (!doc || !doc.body) return;
    syncTheme();
    remeasure();
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(remeasure);
      observer.observe(doc.body);
      observer.observe(doc.documentElement);
    }
    // resize 观察器只在元素尺寸变化时回调；插件页是「先挂空壳、再由自己的脚本填内容」，
    // 首次测量经常早于填充完成。这里再盯一次 DOM 结构变化，并在加载后的几个时间点补测，
    // 避免 iframe 停在最小高度、内容被裁掉。多次补测的开销可以忽略。
    if (typeof MutationObserver === 'function') {
      mutationObserver = new MutationObserver(remeasure);
      mutationObserver.observe(doc.body, { childList: true, subtree: true });
    }
    for (const delay of [0, 120, 400, 1200, 2400, 4000]) {
      timers.push(setTimeout(remeasure, delay));
    }
    // 字体就位后行高会变（表格里的中文换行尤其明显），补一次。
    if (doc.fonts && typeof doc.fonts.ready?.then === 'function') {
      doc.fonts.ready.then(remeasure).catch(() => {});
    }
    // 老浏览器没有 ResizeObserver 时退化成窗口尺寸变化时重量一次。
    if (!observer) {
      const onResize = () => remeasure();
      window.addEventListener('resize', onResize);
      resizeListener = () => window.removeEventListener('resize', onResize);
    }
    doc.addEventListener('transitionend', remeasure, { passive: true });
  };

  frame.addEventListener('load', bind);

  return { remeasure, syncTheme };
}
