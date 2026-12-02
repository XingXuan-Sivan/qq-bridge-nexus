// 桥接插件：工具行、插件卡片列表、运行设置与安装两块设置。
// 页面只留三张卡的说明与宿主；控件全在这里生成，id 与迁移前保持一致（page.js 按 id 取值）。
// 开关是 <button role="switch">，渲染后由页面统一 bindSwitches，读写走 getSwitch/setSwitch。
import { tag } from '../../components/tag/tag.js';

const TOOLBAR = [
  {
    type: 'action',
    items: [
      { id: 'pluginsRefresh', label: '刷新' },
      { id: 'pluginsReloadAll', label: '全部重载' },
    ],
    status: 'pluginsMeta',
    statusText: '加载中…',
  },
];

const RUNTIME_FIELDS = [
  { type: 'switch', name: 'pluginFilterInbound', label: '入站过滤', hint: '打开后，申请了 inbound:filter 的插件可以丢弃或改写消息，改完立即生效。' },
  { type: 'switch', name: 'pluginWatch', label: '文件监听自动重载', hint: '只影响开发时的自动重载，不影响线上发送。' },
  { type: 'number', name: 'pluginHookTimeout', label: '钩子超时', unit: 'ms', min: 100, max: 10000, step: 100, hint: '插件钩子单次执行的上限；留空表示不改。' },
  { type: 'number', name: 'pluginAppendLimit', label: '插件注入上限', unit: '字符', min: 0, max: 20000, step: 100, hint: '插件往 prompt 追加内容的总长度上限；留空表示不改。' },
  { type: 'switch', name: 'pluginInstallEnabled', label: '允许安装', hint: '关掉后安装接口直接拒绝，已安装的插件不受影响。' },
  {
    type: 'action',
    items: [{ id: 'pluginSettingsSave', label: '保存运行设置', variant: 'primary' }],
    status: 'pluginSettingsMsg',
  },
];

const INSTALL_HTML = `<div class="row">
  <input class="u-flex-1-minw-220" type="file" id="pluginInstallZip" accept=".zip,application/zip">
  <button class="btn" type="button" id="pluginInstallZipBtn">上传安装</button>
</div>`;

const INSTALL_PATH_FIELDS = [
  { type: 'text', name: 'pluginInstallPath', label: '本地目录', placeholder: '服务器本地目录，例如 D:\\dev\\my-plugin', hint: '读的是桥接所在机器上的目录，不是浏览器所在机器。' },
  {
    type: 'action',
    items: [{ id: 'pluginInstallPathBtn', label: '从目录安装' }],
    status: 'pluginInstallMsg',
  },
];

/** 插件状态的说法与配色：清单卡片与详情页头共用同一份。 */
const PLUGIN_STATUS = {
  active: { label: '已加载', type: 'success' },
  disabled: { label: '已禁用' },
  invalid: { label: '清单无效', type: 'danger' },
  failed: { label: '加载失败', type: 'danger' },
  stopped: { label: '已停止' },
};

export function pluginStatusTag(status) {
  const meta = PLUGIN_STATUS[status] ?? { label: status || '未知' };
  return tag(meta.label, { type: meta.type });
}

const SEARCH_HTML = `<div class="row">
  <input type="search" class="search-box search-box--w240" id="pluginSearch" placeholder="搜索插件名或标签…" aria-label="搜索插件" autocomplete="off">
</div>`;

export const PLUGINS_FIELDS = {
  toolbar: { fields: TOOLBAR },
  search: { html: SEARCH_HTML },
  list: { html: '<div id="pluginsList" class="tile-list">加载中…</div>' },
  runtime: { fields: RUNTIME_FIELDS },
  install: { html: INSTALL_HTML },
  installPath: { fields: INSTALL_PATH_FIELDS },
};
