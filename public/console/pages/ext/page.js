// 插件页面：内容区里只有插件自己的那一页。
// 路由形如 #ext/<插件 id>，子段由这里解释（路由器只负责传下来）。
//
// 1. 不套卡片、不加标题与按钮；
// 2. 高度等于插件页文档高度（见 js/plugin-frame.js），滚动发生在内容区，插件页内部不滚；
// 3. 主题由父页面推进 iframe 文档，切换时即时变色。
import { api } from '../../js/api.js';
import { onPageRoute } from '../../js/router.js';
import { mountPluginFrame } from '../../js/plugin-frame.js';

const frame = document.getElementById('extFrame');
const view = frame ? mountPluginFrame(frame) : null;
let currentSub = '';
let plugins = [];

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
  if (frame.getAttribute('src') !== next) {
    frame.setAttribute('src', next);
    return;
  }
  view?.remeasure();
  view?.syncTheme();
}

async function load() {
  const result = await api('/api/plugins');
  plugins = Array.isArray(result.plugins) ? result.plugins : [];
  render();
}

export function init() {
  window.addEventListener('resize', () => view?.remeasure());
  void load();
  onPageRoute('ext', ({ sub }) => {
    currentSub = String(sub || '');
    void load();
  });
}
