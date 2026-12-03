// 插件页面：把插件自带的 console 入口铺满内容区。
// 路由形如 #ext/<插件 id>，子段由这里解释（路由器只负责传下来）。
//
// 三件事：
//   1. 内容区只有这一个 iframe，不套卡片、不加标题与按钮；
//   2. 高度跟着内容区走（窗口缩放、侧栏折叠都重算），页面自己不滚第二次；
//   3. 主题由父页面推进 iframe 文档——插件页只需引 theme-boot.js，切换主题时跟着变色。
import { api } from '../../js/api.js';
import { onPageRoute } from '../../js/router.js';

const frame = document.getElementById('extFrame');
let currentSub = '';
let plugins = [];

/** 内容区剩下的高度：略去外边距，避免父页面出现第二条滚动条。 */
function fitFrame() {
  if (!frame || frame.hidden) return;
  const top = frame.getBoundingClientRect().top;
  const height = Math.max(320, window.innerHeight - top - 16);
  frame.style.height = `${height}px`;
}

/** 父页面的主题是唯一事实来源：加载完成与切换时都写一遍。 */
function syncTheme() {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  try {
    frame?.contentDocument?.documentElement?.setAttribute('data-theme', theme);
  } catch (error) {
    // 跨源或文档还没建好：下一次 load 再写。
  }
}

function consoleUrl(plugin) {
  return `/console-ext/${plugin.id}/${String(plugin.console || '').replace(/^\/+/, '')}`;
}

function render() {
  if (!frame) return;
  const plugin = plugins.find((item) => item.id === currentSub);
  const usable = Boolean(plugin && plugin.console && plugin.status === 'active');
  frame.hidden = !usable;
  if (!usable) {
    frame.removeAttribute('src');
    return;
  }
  const next = consoleUrl(plugin);
  if (frame.getAttribute('src') !== next) frame.setAttribute('src', next);
  fitFrame();
}

async function load() {
  const result = await api('/api/plugins');
  plugins = Array.isArray(result.plugins) ? result.plugins : [];
  render();
}

export function init() {
  frame?.addEventListener('load', () => { syncTheme(); fitFrame(); });
  window.addEventListener('resize', fitFrame);
  void load();
  onPageRoute('ext', ({ sub }) => {
    currentSub = String(sub || '');
    void load();
  });
}
