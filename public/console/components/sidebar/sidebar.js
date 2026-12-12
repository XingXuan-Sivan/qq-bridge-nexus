// 侧栏组件：折叠状态 + 持久化 + 无障碍。
// 结构在 index.html（.sidebar / #mainNav / .sidebar-bottom），这个文件只管行为；
// 折叠后的尺寸与动画在 sidebar.css（挂在 <html data-sidebar> 上，见 js/sidebar-boot.js）。
//
// 复用方式：骨架里有 .sidebar，以及一个带 [data-sidebar-toggle] 的按钮，调 initSidebar() 即可。
// 页面（包括插件页）都不需要知道折叠是怎么实现的，也不会在页面里写死一份。

const STORAGE_KEY = 'qq-console-sidebar';
const COLLAPSED = 'collapsed';
const EXPANDED = 'expanded';

function storedState() {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === COLLAPSED || value === EXPANDED ? value : null;
  } catch {
    return null;
  }
}

function remember(state) {
  try { localStorage.setItem(STORAGE_KEY, state); } catch { /* 隐私模式下写不了就不用记 */ }
}

/**
 * 装配侧栏折叠：状态写到 `<html data-sidebar="expanded|collapsed">`，按钮切一下即可。
 * 初值由 js/sidebar-boot.js 先写到同一个属性上（首屏不闪），这里再接管。
 * @param {{ scope?: HTMLElement, root?: Element | null, toggle?: Element | null }} [options]
 * @returns {{ state: () => string, set: (state: string) => void, toggle: () => void } | null}
 */
export function initSidebar({
  scope = document.documentElement,
  root = document.querySelector('.sidebar'),
  toggle = document.querySelector('[data-sidebar-toggle]'),
} = {}) {
  if (!root) return null;
  let state = storedState() ?? EXPANDED;

  function paint() {
    scope.dataset.sidebar = state;
    // 折叠后侧栏只是变窄（64px 图标条，导航仍可点），所以这里不挂 inert / aria-hidden：
    // 键盘与读屏依旧能切页，隐藏文字由 CSS 负责。
    if (toggle) {
      const expanded = state === EXPANDED;
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', expanded ? '折叠侧栏' : '展开侧栏');
      toggle.title = expanded ? '折叠侧栏' : '展开侧栏';
    }
  }

  function set(next) {
    state = next === COLLAPSED ? COLLAPSED : EXPANDED;
    remember(state);
    paint();
  }

  const flip = () => set(state === COLLAPSED ? EXPANDED : COLLAPSED);
  toggle?.addEventListener('click', flip);
  paint();
  return { state: () => state, set, toggle: flip };
}
