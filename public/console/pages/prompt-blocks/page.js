// 提示词结构页：读 /api/prompt/tree，改节点开关与四个全局字段，按会话预览。
//
// 约定：表格只用 table 组件产出，字段只用 renderFields；页面不自拼工具栏、分页与空态。
import { settingsDialog } from '../../components/modal/settings.js';
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { dataTableHtml, initDataTables, tableHtml } from '../../components/table/table.js';
import { bindSwitches, getSwitch, renderFields, setSwitch } from '../../components/form/form.js';
import { onPageRefresh } from '../../js/router.js';
import { tag } from '../../components/tag/tag.js';
import { cardHtml } from '../../components/card/card.js';
import { PROMPT_BLOCK_FIELDS } from './fields.js';

const SOURCE_LABEL = { core: '核心', persona: '人格', platform: '平台', plugin: '插件' };
const PROFILE_LABEL = { wake: '唤醒', context: '前置上下文', continuity: '段内续谈', midturn: '回合内追加' };
const FOLD_LABEL = { auto: '自动折叠', full: '全量', custom: '自定义' };
const STATUS_LABEL = {
  planned: ['预计系统正文', 'tag tag--info'], pending: ['待确认', 'tag tag--warning'],
  confirmed: ['系统已确认', 'tag tag--success'], reminder: ['短提醒', 'tag tag--info'],
  unchanged: ['内容未变'], 'no-trigger': ['无有效触发'], 'no-match': ['未匹配'], unbound: ['未绑定'],
  disabled: ['已停用'], unavailable: ['服务不可用'], timeout: ['超时'],
  injected: ['已带入'], truncated: ['已截断'], skipped: ['跳过'],
  full: ['全文', 'tag tag--success'],
  ref: ['引用', 'tag tag--info'],
  omit: ['不带', 'tag'],
  empty: ['空', 'tag'],
  off: ['已关闭', 'tag tag--warning'],
  timing: ['非本时机', 'tag'],
  preset: ['预设', 'tag'],
  error: ['失败', 'tag tag--danger'],
  conflict: ['冲突', 'tag tag--danger'],
};

let payload = null;
let sessions = [];
let initial = new Map();
let previewId = 0;

function el(id) {
  return document.getElementById(id);
}

function sourceLabel(row) {
  const source = String(row.source || '');
  if (source === 'core' || source === 'persona') return SOURCE_LABEL[source];
  if (source.startsWith('platform:')) return `${SOURCE_LABEL.platform} ${source.slice('platform:'.length)}`;
  if (source.startsWith('plugin:')) return `${SOURCE_LABEL.plugin} ${source.slice('plugin:'.length)}`;
  return source || '—';
}

function nodeCell(row) {
  const lock = row.required ? '<span class="tag tag--warning" title="契约要求出现，不可关闭">必填</span>' : '';
  const managed = row.switchReason === 'plugin-internal' ? ' · 由插件管理' : '';
  return `<span class="pb-node-name">${esc(row.label || row.id)}</span> ${lock}
    <div class="meta"><code>${esc(row.id)}</code>${managed}${row.dynamic ? ' · 动态取数' : ''}</div>`;
}

function typeCell(row) {
  if (row.section === 'preset') return '<span class="tag tag--info">预设</span>';
  if (row.section === 'inline') return '<span class="tag">内联</span>';
  return '<span class="tag">节</span>';
}

function enabledCell(row) {
  const disabled = !row.switchable;
  return `<button class="field-switch" type="button" role="switch" data-field data-node-enabled="${esc(row.id)}"
    aria-label="${esc(row.label || row.id)}"
    aria-checked="${row.enabled ? 'true' : 'false'}"${disabled ? ' disabled' : ''} title="${esc(row.switchable ? '' : `不可启停：${row.switchReason || ''}`)}">
    <span class="field-switch-track"></span><span>${row.enabled ? '开' : '关'}</span></button>`;
}

function pathsOf(row) {
  return row.paths ?? row.profiles;
}

function recentCell(row) {
  return pathsOf(row).map((path) => {
    const counts = row.deliveries?.[path];
    if (!counts?.last) return '';
    const { at, status, chars, systemChars } = counts.last;
    const tip = `${new Date(at).toLocaleString()} · 消息 ${Number(chars)} 字${systemChars ? ` · 系统 ${Number(systemChars)} 字` : ''}`;
    return `<div class="meta" title="${esc(tip)}">${esc(PROFILE_LABEL[path] || path)} ${Number(counts.included)}/${Number(counts.attempts)} · ${esc(STATUS_LABEL[status]?.[0] || status)}</div>`;
  }).join('') || '<span class="meta">暂无记录</span>';
}

function profilesCell(row) {
  const tags = pathsOf(row).map((profile) => `<span class="tag">${esc(PROFILE_LABEL[profile] || profile)}</span>`).join('');
  return tags ? `<span class="pb-profiles">${tags}</span>` : '';
}

function deliveryCell(row) {
  if (row.channels?.includes('pull')) return tag('按需读取');
  const label = row.id === 'persona' ? '按角色刷新' : FOLD_LABEL[row.fold] || row.fold;
  return tag(label, { title: row.channels?.includes('system')
    ? '支持按请求提供系统正文，实际位置取决于会话能力与授权' : '消息投递' });
}

function rowHtml(row) {
  const attrs = {
    'data-filter-source': String(row.source || '').split(':')[0],
    'data-filter-profile': pathsOf(row).join(' '),
  };
  return {
    id: row.id,
    attrs,
    cells: [
      nodeCell(row),
      enabledCell(row),
      `<span class="meta">${esc(sourceLabel(row))}</span>`,
      typeCell(row),
      profilesCell(row),
      deliveryCell(row),
      recentCell(row),
    ],
  };
}

function buildRows() {
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
  const byParent = new Map();
  for (const row of nodes) {
    const key = row.parent || '';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(row);
  }
  const build = (row) => {
    const children = (byParent.get(row.id) ?? []).map(build);
    return { ...rowHtml(row), hasChildren: Boolean(row.hasChildren || children.length), children };
  };
  return (byParent.get('') ?? []).map(build);
}

function tableMarkup() {
  const rows = buildRows();
  return dataTableHtml({
    columns: [
      { label: '节点', width: '240px' },
      { label: '启用', width: '8%' },
      { label: '来源', width: '14%' },
      { label: '类型', width: '7%' },
      { label: '回合', width: '15%' },
      { label: '投递', width: '9%' },
      { label: '近 24 小时 · 最近状态', width: '21%' },
    ],
    rows,
    tree: { expandDepth: 0 },
    pager: false,
    fit: true,
    search: { placeholder: '搜索节点名 / id' },
    refresh: { label: '重新读取' },
    filters: [
      {
        id: 'source',
        label: '来源',
        options: [
          { value: '', label: '全部来源' },
          { value: 'core', label: '核心' },
          { value: 'persona', label: '人格' },
          { value: 'platform', label: '平台' },
          { value: 'plugin', label: '插件' },
        ],
      },
      {
        id: 'profile',
        domId: 'pbProfileFilter',
        label: '回合',
        multi: true,
        options: [
          { value: '', label: '全部回合' },
          { value: 'wake', label: '唤醒' },
          { value: 'context', label: '前置上下文' },
          { value: 'continuity', label: '段内续谈' },
          { value: 'midturn', label: '回合内追加' },
        ],
      },
    ],
    meta: `共 ${Number(payload?.stats?.total) || 0} 个节点`,
    actions: '<button class="btn" type="button" id="pbConfigure">提示词配置</button>'
      + '<button class="btn primary" type="button" id="pbSave">保存修改</button>',
    empty: '没有匹配的节点。',
  });
}

function renderGlobals() {
  const set = (id, value) => {
    const node = el(id);
    if (!node || document.activeElement === node) return;
    node.value = String(value);
  };
  set('pbTotalWarn', Number(payload?.totalWarn) || 0);
  set('pbPersonaInjectChars', Number(payload?.personaInjectChars) || 8000);
  set('pbRefreshWakes', Number(payload?.refreshWakes) || 30);
  const auto = el('pbAutoFold');
  if (auto) setSwitch(auto, payload?.autoFold !== false);
}

function fillSessionOptions() {
  const select = el('pbPreviewKey');
  if (!select) return;
  const current = select.value;
  select.innerHTML = sessions.map((entry) => {
    const name = entry.displayName || entry.key;
    const label = name === entry.key ? entry.key : `${name}（${entry.key}）`;
    return `<option value="${esc(entry.key)}">${esc(label)}</option>`;
  }).join('');
  if (current && sessions.some((entry) => entry.key === current)) select.value = current;
}

function syncGates() {
  if (!payload) return;
  const nodes = new Map(payload.nodes.map((row) => [row.id, row]));
  const current = (id) => {
    const button = document.querySelector(`[data-node-enabled="${CSS.escape(id)}"]`);
    return button ? getSwitch(button) : Boolean(nodes.get(id)?.enabled);
  };
  for (const row of payload.nodes) {
    const button = document.querySelector(`[data-node-enabled="${CSS.escape(row.id)}"]`);
    if (!button) continue;
    let gated = false;
    let cursor = nodes.get(row.parent || '');
    while (cursor) {
      if (!current(cursor.id)) { gated = true; break; }
      cursor = nodes.get(cursor.parent || '');
    }
    button.disabled = !row.switchable || gated;
    button.title = !row.switchable
      ? `不可启停：${row.switchReason || ''}`
      : (gated ? '上级节点已关闭，本项保留但不生效' : '');
  }
}

function renderTable() {
  const host = el('pbTable');
  if (!host) return;
  host.innerHTML = tableMarkup();
  initial = new Map(payload.nodes.map((row) => [row.id, Boolean(row.enabled)]));
  initDataTables(host, {
    onRefresh: () => { void load(); },
    onTreeLoad: () => {},
  });
  syncGates();
}

function bindGates(host) {
  host.addEventListener('click', (event) => {
    if (event.target.closest('[data-node-enabled]')) setTimeout(syncGates, 0);
  });
}

async function load() {
  try {
    const [tree, sessionData] = await Promise.all([api('/api/prompt/tree'), api('/api/sessions')]);
    if (!Array.isArray(tree?.nodes)) throw new Error(tree?.error || '节点不可用');
    payload = tree;
    sessions = Array.isArray(sessionData?.sessions) ? sessionData.sessions : [];
    renderTable();
    fillSessionOptions();
  } catch (error) {
    const host = el('pbTable');
    if (host) host.innerHTML = `<div class="meta err">读取失败：${esc(error?.message || '未知错误')}</div>`;
  }
}

function collectPatch() {
  const changes = [];
  document.querySelectorAll('[data-node-enabled]').forEach((button) => {
    const id = button.dataset.nodeEnabled;
    const now = getSwitch(button);
    if (initial.has(id) && initial.get(id) !== now) {changes.push({ id, enabled: now });}
  });
  return { changes };
}

function clearSavedPreview() {
  previewId += 1;
  el('pbPreviewBody')?.replaceChildren();
  const message = el('pbPreviewMsg');
  if (message?.textContent) message.textContent = '配置已更新，请重新预览。';
}

async function saveGlobals() {
  const result = await api('/api/prompt/config', 'PATCH', {
    totalWarn: el('pbTotalWarn').valueAsNumber,
    personaInjectChars: el('pbPersonaInjectChars').valueAsNumber,
    refreshWakes: el('pbRefreshWakes').valueAsNumber,
    autoFold: getSwitch(el('pbAutoFold')),
  });
  if (!result?.ok) throw new Error(result?.error || '保存失败');
  // 保留表格上的节点草稿、筛选和展开状态。
  payload = result;
  clearSavedPreview();
}

async function save() {
  const button = el('pbSave');
  button.disabled = true;
  try {
    const result = await api('/api/prompt/config', 'PATCH', collectPatch());
    if (!result?.ok) throw new Error(result?.error || '保存失败');
    payload = result;
    renderTable();
    clearSavedPreview();
    showConsoleToast('提示词节点已保存');
  } catch (error) {
    showConsoleToast(`保存失败：${error?.message || '未知错误'}`, 'danger');
  } finally {
    button.disabled = false;
  }
}

function previewNodesTable(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return '';
  const dynamic = new Set(payload?.nodes?.filter(row => row.dynamic).map(row => row.id));
  const rows = nodes.map((node) => [
    `<code>${esc(node.id)}</code>`,
    `<span class="tag">${esc(node.tag || '')}</span>`,
    dynamic.has(node.id) && node.status === 'empty'
      ? '<span class="tag">未执行动态取数</span>'
      : `<span class="${(STATUS_LABEL[node.status] || ['', 'tag'])[1]}">${esc((STATUS_LABEL[node.status] || [node.status || ''])[0])}</span>`,
    esc(node.channel === 'system' ? '系统' : node.chars ? '消息' : '—'),
    Number(node.systemChars || node.chars) || 0,
  ]);
  return `<div class="u-mt-12">${tableHtml([
    { label: '节点', width: '260' },
    { label: '标签', width: '120' },
    { label: '状态', width: '110' },
    { label: '预计位置', width: '96' },
    { label: '字数', width: '80' },
  ], rows)}</div>`;
}

async function preview() {
  const requestId = ++previewId;
  const key = el('pbPreviewKey')?.value?.trim();
  const profile = el('pbPreviewProfile')?.value || 'wake';
  const reason = el('pbPreviewReason')?.value || 'atMention';
  const msg = el('pbPreviewMsg');
  const body = el('pbPreviewBody');
  if (!body) return;
  if (!key) {
    if (msg) msg.textContent = '还没有可预览的会话';
    return;
  }
  if (msg) msg.textContent = '生成中…';
  try {
    const query = new URLSearchParams({ key, profile, reason });
    const result = await api(`/api/prompt/preview?${query.toString()}`);
    if (requestId !== previewId) return;
    const chars = Number(result.chars) || 0;
    const threshold = Number(payload?.totalWarn) || 0;
    const tone = threshold > 0
      ? (chars > threshold ? '<span class="tag tag--warning">超过告警阈值</span>' : '<span class="tag tag--success">未超告警阈值</span>')
      : '';
    const system = result.system.map(node => node.text).join('\n');
    const pull = payload.nodes.filter(row => row.channels?.includes('pull') && row.effectiveEnabled);
    if (msg) msg.textContent = `本轮消息 ${chars} 字`;
    body.innerHTML = `<div class="row">${tag(PROFILE_LABEL[result.profile] || profile)}${tag(result.key || key)}${tone}</div>
      ${system ? `<h4>预计系统提示词</h4><pre class="code-area pb-preview-text">${esc(system)}</pre>` : ''}
      <h4>本轮消息</h4><pre class="code-area pb-preview-text">${esc(result.text)}</pre>
      ${pull.length ? `<div class="row">可按需读取 ${pull.map(row => tag(row.label)).join('')}</div>` : ''}
      ${previewNodesTable(result.blocks)}`;
  } catch (error) {
    if (requestId !== previewId) return;
    if (msg) msg.textContent = `生成失败：${error?.message || '未知错误'}`;
    body.innerHTML = `<div class="meta err">${esc(error?.message || '未知错误')}</div>`;
  }
}

function hostFor(name) {
  return document.querySelector(`[data-prompt-blocks-fields="${name}"]`);
}

function renderCards() {
  const host = document.getElementById('promptBlocksCards');
  if (!host) return;
  host.innerHTML = [
    cardHtml({
      title: '提示词节点',
      description: '开关只影响提示词内容，工具权限保持不变。关闭上级节点会暂停其子项，并保留子项设置。',
      body: '<div data-prompt-blocks-fields="table"></div>',
    }),
    cardHtml({
      title: '按会话预览',
      description: '按已保存的配置预览下一轮内容。令牌已隐藏，动态取数和媒体处理仅在实发时执行。最近投递结果见上表。',
      body: `<div data-prompt-blocks-fields="preview"></div>
      <div data-prompt-blocks-fields="previewOut"></div>`,
    }),
  ].join('');
}

function renderAll() {
  renderFields(hostFor('table'), PROMPT_BLOCK_FIELDS.table, { columns: 2 });
  renderFields(hostFor('preview'), PROMPT_BLOCK_FIELDS.preview, { columns: 2 });
  renderFields(hostFor('previewOut'), PROMPT_BLOCK_FIELDS.previewOut, { columns: 2 });
}

export function init() {
  renderCards();
  renderAll();
  const configure = settingsDialog({
    id: 'pbSettings', title: '提示词配置',
    sections: [
      { title: '长度与告警', fields: PROMPT_BLOCK_FIELDS.limits },
      { title: '折叠与刷新', fields: PROMPT_BLOCK_FIELDS.folding },
    ],
    fill: renderGlobals, save: saveGlobals,
  });
  const host = hostFor('table');
  if (host) {
    bindSwitches(host);
    bindGates(host);
    host.addEventListener('click', (event) => {
      if (event.target.closest('#pbConfigure')) configure();
      if (event.target.closest('#pbSave')) { void save(); }
    });
  }
  const previewGo = document.getElementById('pbPreviewGo');
  if (previewGo) previewGo.addEventListener('click', () => { void preview(); });
  onPageRefresh('prompt-blocks', () => { void load(); });
  void load();
}
