// 弹窗组件：统一「.open 类 + Esc 关闭 + 点遮罩关闭」这套行为。
// 约定：遮罩节点由页面 HTML 提供（id 自定），且必须挂在 document.body 上——
// 片段被注入在 section.card 里，.card 的动画/滤镜会给 position:fixed 造包含块。
// 样式同住本目录 modal.css（.modal-overlay / .modal 系列）。
//
// 插件页例外但同一套语义：插件页面跑在同源 iframe 里，遮罩留在 iframe 文档就只盖得住
// iframe 那一块。所以打开时把遮罩节点搬到**父文档的 body**（与内置页的遮罩同一层，
// 固定定位相对整个窗口），关闭时再搬回它原来的文档——页面自己的 HTML 结构不变。
// 遮罩、面板的样式由父文档已加载的 modal.css / form.css 提供，不需要插件重复定义。
//
// 标准结构（三段式，主体滚动、头尾固定）：
//   .modal-overlay#id > .modal[data-modal-panel]
//     > header.modal-head > h3 + button.modal-close[data-modal-close]
//     > div.modal-body        （只有这段滚动）
//     > footer.modal-foot     （左侧 .modal-status + 右侧 .btn）
// 只要把 .modal 标记成 data-modal-panel，样式就会启用；不标记则是旧的整块滚动弹窗。

/** 嵌入时的宿主 body：同源 iframe 才能拿到，拿不到就返回 null。 */
function hostBodyOf(overlay) {
  try {
    const win = overlay.ownerDocument?.defaultView;
    const parent = win?.parent;
    if (!parent || parent === win) return null;
    return parent.document?.body ?? null;
  } catch {
    return null;
  }
}

export function openModal(overlay) {
  if (!overlay) return false;
  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
  // 先记住原文档，再搬到宿主——搬完 ownerDocument 就变成父文档了。
  const host = hostBodyOf(overlay);
  if (host && overlay.parentElement !== host) {
    if (!overlay.__homeDoc) overlay.__homeDoc = overlay.ownerDocument;
    host.appendChild(overlay);
  }
  // 焦点移进弹窗，Esc/空格等键盘操作才有落点；关闭时交还给原来的元素。
  const panel = overlay.querySelector('.modal');
  const active = overlay.ownerDocument.activeElement;
  if (panel) {
    panel.__returnFocus = active instanceof HTMLElement ? active : null;
    panel.focus({ preventScroll: true });
  }
  return true;
}

export function closeModal(overlay) {
  if (!overlay) return false;
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  const panel = overlay.querySelector('.modal');
  const back = panel?.__returnFocus;
  if (back && back.isConnected) back.focus({ preventScroll: true });
  if (panel) panel.__returnFocus = null;
  // 搬回原文档：页面里的节点位置与 DOM 结构保持打开前的样子。
  const home = overlay.__homeDoc;
  if (home && overlay.ownerDocument !== home && home.body) home.body.appendChild(overlay);
  return true;
}

export function isModalOpen(overlay) {
  return Boolean(overlay?.classList.contains('open'));
}

/**
 * 生成三段式弹窗的 HTML（供 JS 动态建弹窗的页面复用）。
 * @param {{ id: string, title: string, body?: string, footer?: string, wide?: boolean, titleId?: string }} spec
 */
export function modalHtml({ id, title, body = '', footer = '', wide = false, titleId = '' }) {
  const headingId = titleId || `${id}-title`;
  return `<div class="modal-overlay" id="${id}" aria-hidden="true">
  <div class="modal${wide ? ' modal--wide' : ''}" data-modal-panel role="dialog" aria-modal="true" aria-labelledby="${headingId}" tabindex="-1">
    <header class="modal-head">
      <h3 id="${headingId}">${title}</h3>
      <button class="modal-close" type="button" data-modal-close aria-label="关闭">×</button>
    </header>
    <div class="modal-body">${body}</div>
    ${footer ? `<footer class="modal-foot">${footer}</footer>` : ''}
  </div>
</div>`;
}

/**
 * 绑定一次关闭行为（Esc、点遮罩、右上角 ×、任何 [data-modal-close]）。
 * @param {Element} overlay
 * @param {{ signal?: AbortSignal, onClose?: () => void, onBeforeClose?: () => boolean, closeOnBackdrop?: boolean, closeOnEscape?: boolean }} options
 * @returns {() => void} 手动关闭函数（内部会跑 onClose）
 */
export function wireModal(overlay, { signal, onClose = null, onBeforeClose = null, closeOnBackdrop = true, closeOnEscape = true } = {}) {
  if (!overlay) return () => {};
  let closing = false;
  const finish = () => {
    closing = false;
    closeModal(overlay);
    onClose?.();
  };
  const close = () => {
    if (closing || !isModalOpen(overlay)) return;
    // onBeforeClose 返回 false 时保持打开（例如详情里还有未保存的改动）。
    // 也接受 Promise<boolean>：钩子里要弹控制台的确认框（await）再决定时用得上，
    // 等答案期间只认第一次关闭请求，避免连点 Esc 叠出两个确认框。
    const verdict = typeof onBeforeClose === 'function' ? onBeforeClose() : true;
    if (verdict === false) return;
    if (verdict && typeof verdict.then === 'function') {
      closing = true;
      verdict.then((ok) => (ok === false ? (closing = false) : finish())).catch(() => { closing = false; });
      return;
    }
    finish();
  };
  if (closeOnBackdrop) {
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  }
  overlay.addEventListener('click', (event) => {
    // 插件弹窗移入父文档后，动态生成的按钮可能属于另一个 window。
    const hit = event.target?.closest?.('[data-modal-close]');
    if (hit && overlay.contains(hit)) close();
  });
  if (closeOnEscape) {
    // 遮罩可能被搬到父文档（插件页在 iframe 里）：两边都监听，Esc 才总是有效。
    const docs = [document];
    try {
      const parentDoc = window.parent?.document;
      if (parentDoc && parentDoc !== document) docs.push(parentDoc);
    } catch { /* 跨源就只听自己的文档 */ }
    const onKey = (event) => {
      if (event.key === 'Escape' && isModalOpen(overlay)) { event.preventDefault(); close(); }
    };
    for (const doc of docs) doc.addEventListener('keydown', onKey, { signal });
  }
  return close;
}
