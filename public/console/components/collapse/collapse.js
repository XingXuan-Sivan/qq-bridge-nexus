// 折叠面板：统一 <details class="settings-group"> 的结构、箭头与可选展开记忆。
// 用法：collapseHtml({ id: 'advanced', title: '高级选项', body: html, open: true, persist: true })
// 需要记住展开状态时传 persist（存 localStorage 'qq-console:collapse:<id>'）。
// 传 plain 时换成「非卡片」的外观：没有外框与底色，只有一行可点的小标题，
// 用于卡片内部的分类分组，或详情页的附注段（原始声明这类）。

const TEXT_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => TEXT_ESCAPES[c]);

export function collapseHtml({ id = '', title = '', body = '', open = false, persist = false, defaultClosed = false, plain = false, className = '', elementId = '' } = {}) {
  const classes = ['settings-group', plain ? 'is-plain' : '', className].filter(Boolean).join(' ');
  const attrs = [
    `class="${classes}"`,
    elementId ? `id="${esc(elementId)}"` : '',
    id ? `data-collapse-id="${esc(id)}"` : '',
    persist && id ? `data-collapse-persist="${esc(id)}"` : '',
    defaultClosed ? 'data-default-open="closed"' : '',
    open ? 'open' : '',
  ].filter(Boolean).join(' ');
  return `<details ${attrs}><summary>${esc(title)}</summary><div class="settings-content">${body}</div></details>`;
}

/** 恢复已记忆的展开状态，并监听后续 toggle（幂等）。 */
export function hydrateCollapses(root = document) {
  root.querySelectorAll('details[data-collapse-persist]').forEach((el) => {
    const id = el.dataset.collapsePersist;
    if (!id || el.dataset.collapseBound === '1') return;
    el.dataset.collapseBound = '1';
    const key = `qq-console:collapse:${id}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null) el.open = saved === '1';
    } catch { /* ignore */ }
    el.addEventListener('toggle', () => {
      try { localStorage.setItem(key, el.open ? '1' : '0'); } catch { /* ignore */ }
    });
  });
}

// ── 表格折叠的公共动画 ───────────────────────────────────────────────
// <details> 的折叠动效在 css/base.css（::details-content），组件不重复写。
// 表格行高由内容撑开、本身过渡不了，所以把参与折叠的行的单元格内容包进 .fold-clip
// （样式在 components/table/table.css），由 CSS 过渡「内容高度 + 单元格内边距」：
// 行高连续变化，下方的行也就跟着连续移动，子行是逐行长出来的，不会瞬间跳出。
// 这里不写动画，只负责三件事：打状态类、等一个 --fold-dur、收完才真正隐藏行。
// 用法：foldTable(wrap, { open, rows, apply, mark })
//   rows  —— 参与动画的行（展开只给它下面一层，收起给整棵子树）
//   apply —— 真正的行显隐（open=true 显示 / false 隐藏）
//   mark  —— 立刻生效的视觉状态（箭头 aria-expanded、组头 .open），不等动画
const FOLD_FALLBACK = 160;
// 一次折叠上百行时不逐行过渡：每帧要重排上千个单元格，反而卡顿，直接切换更稳。
const MAX_FOLD_ROWS = 80;
const runningFolds = new WeakMap();

/** 读 tokens.css 的 --fold-dur；用户要求减少动效、或浏览器不支持 auto 高度过渡时返回 0。 */
function foldDuration() {
  if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return 0;
  if (!globalThis.CSS?.supports?.('interpolate-size', 'allow-keywords')) return 0;
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--fold-dur').trim();
  const value = raw.endsWith('ms') ? parseFloat(raw) : parseFloat(raw) * 1000;
  return Number.isFinite(value) && value > 0 ? value : FOLD_FALLBACK;
}

/** 单元格内容包一层 .fold-clip（幂等）：行高只能跟着内容高度变，要有一层自己的盒子。 */
function clipCells(rows) {
  for (const row of rows) {
    for (const cell of row.cells || []) {
      if (cell.firstElementChild?.classList.contains('fold-clip')) continue;
      const clip = document.createElement('div');
      clip.className = 'fold-clip';
      while (cell.firstChild) clip.append(cell.firstChild);
      cell.append(clip);
    }
  }
}

/**
 * 表格（树表 / 分组表）的折叠动画。
 * @param {HTMLElement|null} container 表格容器（.table-wrap）
 * @param {{open:boolean, rows?:HTMLElement[], apply:(open:boolean)=>void, mark?:(open:boolean)=>void}} options
 */
export function foldTable(container, { open, rows = [], apply, mark } = {}) {
  const wrap = container;
  const live = (rows || []).filter(Boolean);
  mark?.(open);
  const duration = wrap ? foldDuration() : 0;

  // 连点：上一段直接到位，再开新的一段，避免两段过渡叠在同一批元素上。
  const previous = wrap ? runningFolds.get(wrap) : null;
  if (previous) {
    clearTimeout(previous.timer);
    runningFolds.delete(wrap);
    previous.settle();
  }

  if (!duration || !live.length || live.length > MAX_FOLD_ROWS || typeof apply !== 'function') {
    apply?.(open);
    return;
  }

  clipCells(live);
  for (const row of live) row.classList.add('fold-row');
  wrap.classList.add('is-folding');
  wrap.classList.add('is-folded');

  // 内边距用行内样式归零：页面常按 #id 给单元格写内边距，类选择器盖不住。
  const cells = live.flatMap((row) => [...(row.cells || [])]);
  const zeroPadding = () => {
    for (const cell of cells) {
      cell.style.paddingTop = '0px';
      cell.style.paddingBottom = '0px';
    }
  };
  const clearPadding = () => {
    for (const cell of cells) {
      cell.style.paddingTop = '';
      cell.style.paddingBottom = '';
    }
  };

  const settle = () => {
    runningFolds.delete(wrap);
    apply(open);
    clearPadding();
    wrap.classList.remove('is-folding');
    wrap.classList.remove('is-folded');
    for (const row of live) row.classList.remove('fold-row');
  };

  zeroPadding();
  if (open) {
    // 先让行以「高度 0」出现，再撤掉收起态：过渡从 0 长到自然高度。
    apply(true);
    void wrap.offsetHeight;
    wrap.classList.remove('is-folded');
    clearPadding();
  }

  const timer = setTimeout(settle, duration);
  runningFolds.set(wrap, { timer, settle });
}
