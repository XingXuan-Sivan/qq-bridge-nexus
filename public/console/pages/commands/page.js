// 命令页：命令树与本地修改草稿。
//
// 层级来自命令声明里的路径（`/person name` 是 `person` 的子命令），表格直接吃这棵树：
// 页面不维护分组、不维护别名，也没有第二种层级来源。确认保存时一次写入 config.json.commands。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { getSwitch, setSwitch } from '../../components/form/form.js';
import { confirmBox } from '../../components/message-box/message-box.js';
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

let snapshot;
let saving = false;
let requestId = 0;
const changes = new Map();
const rows = new Map();

function edit(id, field, value) {
  if (saving) return;
  requestId++;
  const { entry } = rows.get(id);
  const patch = changes.get(id) || { id };
  if (entry[field] === value) delete patch[field];
  else patch[field] = value;
  if (Object.keys(patch).length > 1) changes.set(id, patch);
  else changes.delete(id);
  updateTree();
}

function updateTree() {
  let disabled = 0;
  function visit(entry, locked) {
    const { row, toggle, select } = rows.get(entry.id);
    const patch = changes.get(entry.id);
    const on = !locked && (patch?.enabled ?? entry.enabled);
    toggle.disabled = locked;
    toggle.title = locked ? '所属命令组已关闭' : '';
    setSwitch(toggle, on);
    row.dataset.filterState = on ? 'on' : 'off';
    if (select) {
      select.disabled = locked;
      select.value = patch?.permission ?? entry.permission;
      row.dataset.filterPermission = PERMISSION_FILTER[select.value];
      if (!on) disabled++;
    }
    for (const child of entry.children || []) visit(child, !on);
  }
  for (const entry of snapshot.groups) visit(entry, false);
  const { stats } = snapshot;
  host.querySelector('[data-table-meta]').textContent =
    `命令 ${stats.commands} 条 · 命令组 ${stats.groups} 个 · 已关闭 ${disabled} 条`
    + (changes.size ? ` · ${changes.size} 项未保存` : '');
  host.querySelector('#commandsSave').disabled = !changes.size;
}

function indexTree(data) {
  snapshot = data;
  changes.clear();
  rows.clear();
  const elements = new Map([...host.querySelectorAll('tr[data-tree-row]')].map(row => [row.dataset.id, row]));
  function index(entry) {
    const row = elements.get(entry.id);
    rows.set(entry.id, { entry, row, toggle: row.querySelector('[data-command-enabled]'), select: row.querySelector('[data-command-permission]') });
    for (const child of entry.children || []) index(child);
  }
  for (const group of data.groups) index(group);
  updateTree();
}

async function save() {
  if (saving || !changes.size) return;
  requestId++;
  saving = host.inert = true;
  try {
    const data = await api('/api/commands', 'POST', { changes: [...changes.values()] });
    if (!data?.ok) throw new Error(data?.error || '保存失败');
    // 插件重载可能改变树结构。结构未变时保留展开状态、焦点和筛选。
    const structure = groups => groups.map(item => [item.id, item.type, structure(item.children || [])]);
    if (JSON.stringify(structure(data.groups)) === JSON.stringify(structure(snapshot.groups))) indexTree(data);
    else render(data);
    showConsoleToast('已保存命令设置', 'success');
  } catch (error) {
    showConsoleToast(String(error?.message ?? error), 'danger');
  } finally {
    saving = host.inert = false;
  }
}

function render(data) {
  host.innerHTML = dataTableHtml({
    columns: COLUMNS,
    rows: data.groups.map(group => rowOf(group, false)),
    tree: { expandDepth: 1 },
    fit: true,
    search: { placeholder: '搜索命令或说明…' },
    refresh: true,
    filters: FILTERS,
    meta: '命令',
    actions: '<button type="button" class="btn primary" id="commandsSave" disabled>保存修改</button>',
    empty: '没有匹配的命令，换个筛选或关键词试试。',
  });
  initDataTables(host, { onRefresh: () => void refresh(true) });
  indexTree(data);
}

async function refresh(manual = false) {
  if (!host || saving) return;
  if (changes.size && (!manual || !await confirmBox({
    title: '刷新命令', message: '刷新会丢弃尚未保存的命令修改。', confirmText: '丢弃并刷新',
  }))) return;
  const mine = ++requestId;
  try {
    const data = await api('/api/commands');
    if (mine !== requestId) return;
    if (!data?.ok) throw new Error(data?.error || '读取失败');
    render(data);
  } catch (error) {
    if (mine !== requestId) return;
    if (snapshot) showConsoleToast(error.message, 'danger');
    else host.innerHTML = `<div class="meta">读取失败：${esc(error?.message || '未知错误')}</div>`;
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
      edit(select.dataset.commandPermission, 'permission', select.value);
    });
    host.addEventListener('click', (event) => {
      if (event.target.closest('#commandsSave')) { void save(); return; }
      const button = event.target.closest('[data-command-enabled]');
      if (!button || button.disabled) return;
      edit(button.dataset.commandEnabled, 'enabled', !getSwitch(button));
    });
  }
  onPageRefresh('commands', () => { refresh().catch(() => {}); });
  refresh().catch(() => {});
}
