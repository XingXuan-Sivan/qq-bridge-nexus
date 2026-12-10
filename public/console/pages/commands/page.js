// 命令页：注册表的只读视图 + 每条的权限/启用覆盖。
//
// 层级来自命令声明里的路径（`/person name` 是 `person` 的子命令），表格直接吃这棵树：
// 页面不维护分组、不维护别名，也没有第二种层级来源。改动即时写入 config.json.commands。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { onPageRefresh } from '../../js/router.js';

const PERMISSION_LABEL = { all: '所有人', admin: '管理员', owner: '所有者' };
const PERMISSION_FILTER = { all: 'everyone', admin: 'admin', owner: 'owner' };

const COLUMNS = [
  { label: '命令', width: '260px' },
  { label: '类型', width: '88px' },
  { label: '来源', width: '150px' },
  { label: '描述' },
  { label: '权限', width: '120px' },
  { label: '启用', width: '84px' },
];

const FILTERS = [
  {
    id: 'source',
    label: '来源',
    options: [
      { value: 'all', label: '全部来源' },
      { value: 'bridge', label: '核心' },
      { value: 'plugin', label: '插件' },
    ],
  },
  {
    id: 'permission',
    label: '权限',
    options: [
      { value: 'all', label: '全部权限' },
      { value: 'owner', label: '所有者' },
      { value: 'admin', label: '管理员' },
      { value: 'everyone', label: '所有人' },
    ],
  },
  {
    id: 'state',
    label: '状态',
    options: [
      { value: 'all', label: '全部状态' },
      { value: 'on', label: '已启用' },
      { value: 'off', label: '已关闭' },
    ],
  },
];

let host = null;

function permissionCell(entry, locked) {
  if (entry.type === 'group') return '<span class="meta">—</span>';
  const options = Object.entries(PERMISSION_LABEL).map(([value, label]) =>
    `<option value="${value}"${entry.permission === value ? ' selected' : ''}>${label}</option>`).join('');
  const disabled = locked ? ' disabled' : '';
  return `<select class="table-select" data-command-permission="${esc(entry.id)}"${disabled} aria-label="命令权限">${options}</select>`;
}

function enabledCell(entry, locked) {
  const on = entry.effectiveEnabled !== false;
  const disabled = locked ? ' disabled' : '';
  const hint = locked ? ' title="所属命令组已关闭"' : '';
  return `<button type="button" class="field-switch" role="switch" data-command-enabled="${esc(entry.id)}" aria-checked="${on}" aria-label="启用 ${esc(entry.command)}"${disabled}${hint}><span class="field-switch-track" aria-hidden="true"></span><span>${on ? '开' : '关'}</span></button>`;
}

function sourceCell(entry) {
  return entry.source === 'plugin'
    ? `<span class="tag tag--primary">插件 ${esc(entry.pluginId || '')}</span>`
    : '<span class="tag tag--info">核心</span>';
}

function rowOf(entry, locked) {
  const available = !locked && entry.effectiveEnabled !== false;
  const attrs = {
    'data-filter-source': entry.source === 'plugin' ? 'plugin' : 'bridge',
    'data-filter-state': available ? 'on' : 'off',
  };
  if (entry.type === 'command') attrs['data-filter-permission'] = PERMISSION_FILTER[entry.permission] || 'everyone';
  const args = entry.type === 'command' && entry.args ? ` <span class="meta">${esc(entry.args)}</span>` : '';
  return {
    id: entry.id,
    attrs,
    cells: [
      `<code>${esc(entry.command)}</code>${args}`,
      entry.type === 'group' ? '<span class="tag">命令组</span>' : '<span class="tag tag--info">命令</span>',
      sourceCell(entry),
      esc(entry.help || '（没有说明）'),
      permissionCell(entry, locked),
      enabledCell(entry, locked),
    ],
    children: (entry.children || []).map((child) => rowOf(child, locked || entry.effectiveEnabled === false)),
  };
}

async function saveCommand(id, patch) {
  try {
    const result = await api(`/api/commands/${encodeURIComponent(id)}`, 'POST', patch);
    if (!result?.ok) throw new Error(result?.error || '保存失败');
    showConsoleToast('已保存命令设置', 'success');
  } catch (error) {
    showConsoleToast(String(error?.message ?? error), 'danger');
  }
  await refresh();
}

async function refresh() {
  if (!host) return;
  try {
    const data = await api('/api/commands');
    if (!data?.ok) throw new Error(data?.error || '读取失败');
    const stats = data.stats || {};
    const rows = (data.groups || []).map((group) => rowOf(group, false));
    host.innerHTML = dataTableHtml({
      columns: COLUMNS,
      rows,
      tree: { expandDepth: 1 },
      fit: true,
      search: { placeholder: '搜索命令或说明…' },
      refresh: true,
      filters: FILTERS,
      meta: `命令 ${stats.commands ?? 0} 条 · 命令组 ${stats.groups ?? 0} 个 · 已关闭 ${stats.disabled ?? 0} 条`,
      empty: '没有匹配的命令，换个筛选或关键词试试。',
    });
    initDataTables(host, { onRefresh: () => { refresh().catch(() => {}); } });
  } catch (error) {
    host.innerHTML = `<div class="meta">读取失败：${esc(error?.message || '未知错误')}</div>`;
  }
}

export function init() {
  host = document.querySelector('[data-command-tree]');
  if (!host) {
    console.error('命令页宿主缺失：page.html 需要 [data-command-tree]');
    return;
  }
  // 表格每次刷新都会重绘，事件委托绑在宿主上；宿主本身不重绘，所以只绑一次。
  if (host.dataset.bound !== '1') {
    host.dataset.bound = '1';
    host.addEventListener('change', (event) => {
      const select = event.target.closest('[data-command-permission]');
      if (!select) return;
      void saveCommand(select.dataset.commandPermission, { permission: select.value });
    });
    host.addEventListener('click', (event) => {
      const button = event.target.closest('[data-command-enabled]');
      if (!button || button.disabled) return;
      const next = button.getAttribute('aria-checked') !== 'true';
      void saveCommand(button.dataset.commandEnabled, { enabled: next });
    });
  }
  onPageRefresh('commands', () => { refresh().catch(() => {}); });
  refresh().catch(() => {});
}
