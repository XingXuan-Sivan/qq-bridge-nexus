// 插件页面：把插件自带的 console 入口挂进整页 iframe。
// 路由形如 #ext/<插件 id>，子段由 pages/ext/page.js 自己解释（路由器只负责传下来）。
import { api } from '../../js/api.js';
import { onPageRoute } from '../../js/router.js';
import { esc } from '../../js/ui.js';

let currentSub = '';
let plugins = [];

function consoleUrl(plugin) {
  return `/console-ext/${plugin.id}/${String(plugin.console || '').replace(/^\/+/, '')}`;
}

function render() {
  const head = document.getElementById('extHead');
  const frame = document.getElementById('extFrame');
  const empty = document.getElementById('extEmpty');
  if (!head || !frame || !empty) return;
  const plugin = plugins.find((item) => item.id === currentSub);
  head.innerHTML = plugin
    ? `<span class="tag">${esc(plugin.id)}</span><span class="meta">${esc(plugin.name || '')}</span><a class="btn small" href="#plugins/${esc(plugin.id)}">插件详情</a>`
    : '';
  const usable = Boolean(plugin && plugin.console && plugin.status === 'active');
  frame.hidden = !usable;
  empty.hidden = usable;
  if (!usable) {
    frame.removeAttribute('src');
    empty.textContent = plugin
      ? `插件「${plugin.name || plugin.id}」当前没有可显示的页面。`
      : '这个插件页面不存在，或它已经被卸载。';
    return;
  }
  const next = consoleUrl(plugin);
  if (frame.getAttribute('src') !== next) frame.setAttribute('src', next);
}

async function load() {
  const result = await api('/api/plugins');
  plugins = Array.isArray(result.plugins) ? result.plugins : [];
  render();
}

export function init() {
  void load();
  onPageRoute('ext', ({ sub }) => {
    currentSub = String(sub || '');
    void load();
  });
}
