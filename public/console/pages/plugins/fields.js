// 桥接插件：工具行、清单容器与「插件设置」弹窗的字段清单。
// 页面只负责挂载与事件，控件与文案都在这里生成；开关由页面统一 bindSwitches，值在 aria-checked 上。
import { tag } from '../../components/tag/tag.js';
import { tableToolbarHtml } from '../../components/table/table.js';

// 工具栏统一由表格组件生成：刷新 / 搜索 / 设置 / 全部重载同在一行，与人格、命令等列表页同构。
const TOOLBAR_HTML = tableToolbarHtml({
  refresh: { label: '刷新', attrs: { id: 'pluginsRefresh' } },
  filters: [{
    id: 'status',
    label: '按状态筛选',
    domId: 'pluginsFilter',
    options: [
      { value: '', label: '全部状态' },
      { value: 'active', label: '启用' },
      { value: 'disabled', label: '停用' },
      { value: 'updated', label: '有更新' },
    ],
  }],
  search: { id: 'pluginSearch', placeholder: '搜索插件名或标签…' },
  meta: '加载中…',
  metaId: 'pluginsMeta',
  actions: '<button class="btn" type="button" id="pluginsSettings">插件设置</button>'
    + '<button class="btn" type="button" id="pluginsReloadAll">全部重载</button>',
});

/**
 * 「插件设置」弹窗的两节：运行、市场工具。
 * 一节一张卡，卡片与字段都由组件生成，弹窗只提供外壳与底部动作。
 */
export const PLUGIN_SETTINGS_SECTIONS = [
  {
    title: '运行',
    description: '启用状态写回 config.json 的 plugins 段，重启后保持；改动对下一次唤醒生效。',
    fields: [
      { type: 'switch', name: 'pluginFilterInbound', label: '入站过滤', hint: '打开后，申请了 inbound:filter 的插件可以丢弃或改写消息，改完立即生效。' },
      { type: 'switch', name: 'pluginWatch', label: '文件监听自动重载', hint: '只影响开发时的自动重载，不影响线上发送。' },
      { type: 'number', name: 'pluginHookTimeout', label: '钩子超时', unit: 'ms', min: 100, max: 10000, step: 100, hint: '插件钩子单次执行的上限；留空表示不改。' },
      { type: 'number', name: 'pluginAppendLimit', label: '插件注入上限', unit: '字符', min: 0, max: 20000, step: 100, hint: '插件往 prompt 追加内容的总长度上限；留空表示不改。' },
      { type: 'switch', name: 'pluginInstallEnabled', label: '允许安装', hint: '关掉后市场里也装不了新插件，已经装好的不受影响。' },
    ],
  },
  {
    title: '市场工具',
    description: '这两个开关只决定给不给 AI 工具；能不能真的装，由那一次会话自己的权限与审批决定，插件系统不另设权限。',
    fields: [
      { type: 'switch', name: 'pluginMarketSearch', label: '查询插件', hint: '允许 AI 按关键词检索索引里的插件。' },
      { type: 'switch', name: 'pluginMarketInstall', label: '安装与卸载', hint: '允许 AI 用会话令牌发起安装；改动插件清单与目录，属于写操作。' },
    ],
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

export const PLUGINS_FIELDS = {
  toolbar: { html: TOOLBAR_HTML },
  list: { html: '<div id="pluginsList" class="tile-list">加载中…</div>' },
};
