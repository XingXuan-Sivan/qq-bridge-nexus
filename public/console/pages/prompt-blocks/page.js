// 提示词结构页：读 /api/prompt/tree，改节点开关与四个全局字段，按会话预览。
//
// 约定：表格只用 table 组件产出，字段只用 renderFields；页面不自拼工具栏、分页与空态。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { dataTableHtml, initDataTables, tableHtml } from '../../components/table/table.js';
import { bindSwitches, getSwitch, renderFields, setSwitch } from '../../components/form/form.js';
import { onPageRefresh } from '../../js/router.js';
import { cardHtml } from '../../components/card/card.js';
import { PROMPT_BLOCK_FIELDS } from './fields.js';

const SOURCE_LABEL = { core: '核心', persona: '人格', platform: '平台', plugin: '插件' };
const PROFILE_LABEL = { wake: '唤醒', context: '前置上下文', continuity: '段内续谈' };
const FOLD_LABEL = { auto: '自动折叠', full: '全量', custom: '自定义' };
const STATUS_LABEL = {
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

function summaryHtml() {
  const stats = payload?.stats ?? {};
  const tags = [
    `<span class="tag">${Number(stats.total) || 0} 个节点</span>`,
    `<span class="tag">可启停 ${Number(stats.switchable) || 0}</span>`,
    `<span class="tag${Number(stats.disabled) ? ' tag--warning' : ''}">已关闭 ${Number(stats.disabled) || 0}</span>`,
    `<span class="tag">插件 ${Number(stats.plugins) || 0}</span>`,
    `<span class="tag">告警阈值 ${Number(payload?.totalWarn) || 0} 字</span>`,
    `<span class="tag">人格上限 ${Number(payload?.personaInjectChars) || 0} 字</span>`,
    `<span class="tag">${payload?.autoFold ? '自动折叠开' : '自动折叠关'}</span>`,
    `<span class="tag">强刷 ${Number(payload?.refreshWakes) || 0} 次</span>`,
  ];
  if (Number(stats.required)) tags.push(`<span class="tag">必填 ${Number(stats.required)}</span>`);
  return tags.join('');
}

function nodeCell(row) {
  const lock = row.required ? '<span class="tag tag--warning" title="契约要求出现，不可关闭">必填</span>' : '';
  const managed = row.switchReason === 'plugin-internal' ? ' · 由插件管理' : '';
  return `<span class="pb-node-name">${esc(row.label || row.id)}</span> ${lock}
    <div class="meta"><code>${esc(row.id)}</code>${managed}</div>`;
}

function typeCell(row) {
  if (row.section === 'preset') return '<span class="tag tag--info">预设</span>';
  if (row.section === 'inline') return '<span class="tag">内联</span>';
  return '<span class="tag">节</span>';
}

function enabledCell(row) {
  const disabled = !row.switchable;
  return `<button class="field-switch" type="button" role="switch" data-field data-node-enabled="${esc(row.id)}"
    aria-checked="${row.enabled ? 'true' : 'false'}"${disabled ? ' disabled' : ''} title="${esc(row.switchable ? '' : `不可启停：${row.switchReason || ''}`)}">
    <span class="field-switch-track"></span><span>${row.enabled ? '开' : '关'}</span></button>`;
}

function profilesCell(row) {
  return (row.profiles ?? ['wake']).map((profile) => `<span class="tag">${esc(PROFILE_LABEL[profile] || profile)}</span>`).join('');
}

function deliveryCell(row) {
  const fold = FOLD_LABEL[row.fold] || row.fold || '全量';
  return `<span class="tag">${esc(fold)}</span>`;
}

function rowHtml(row) {
  const attrs = {
    'data-filter-source': String(row.source || '').split(':')[0],
    'data-filter-profile': (row.profiles ?? ['wake']).join(' '),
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
  if (!rows.length) return '<div class="meta">还没有注册任何提示词节点。</div>';
  return dataTableHtml({
    columns: [
      { label: '节点', width: '240px' },
      { label: '启用', width: '8%' },
      { label: '来源', width: '20%' },
      { label: '类型', width: '12%' },
      { label: '回合', width: '12%' },
      { label: '投递', width: '12%' },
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
        ],
      },
    ],
    meta: `共 ${Number(payload?.stats?.total) || 0} 个节点`,
    actions: '<button class="btn primary" type="button" id="pbSave">保存修改</button>',
    empty: '没有匹配的节点。',
  });
}

function renderSummary() {
  const host = el('pbSummaryRow');
  if (host) host.innerHTML = summaryHtml();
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
    payload = tree;
    sessions = Array.isArray(sessionData?.sessions) ? sessionData.sessions : [];
    renderSummary();
    renderGlobals();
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
  return {
    totalWarn: Number(el('pbTotalWarn')?.value || 0) || 0,
    personaInjectChars: Number(el('pbPersonaInjectChars')?.value || 0) || 0,
    refreshWakes: Number(el('pbRefreshWakes')?.value || 0) || 0,
    autoFold: el('pbAutoFold') ? getSwitch(el('pbAutoFold')) : true,
    changes,
  };
}

async function save() {
  const msg = el('pbSaveMsg');
  if (msg) msg.textContent = '保存中…';
  try {
    const result = await api('/api/prompt/config', 'PATCH', collectPatch());
    if (result?.ok === false) throw new Error(result?.error || '保存失败');
    payload = result;
    renderSummary();
    renderGlobals();
    renderTable();
    if (msg) msg.textContent = `已保存 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    showConsoleToast('提示词结构已保存');
  } catch (error) {
    if (msg) msg.textContent = `保存失败：${error?.message || '未知错误'}`;
  }
}

function previewNodesTable(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return '';
  const rows = nodes.map((node) => [
    `<code>${esc(node.id)}</code>`,
    `<span class="tag">${esc(node.tag || '')}</span>`,
    `<span class="${(STATUS_LABEL[node.status] || ['', 'tag'])[1]}">${esc((STATUS_LABEL[node.status] || [node.status || ''])[0])}</span>`,
    `<span class="meta">${Number(node.chars) || 0}</span>`,
  ]);
  return `<div class="u-mt-12">${tableHtml([
    { label: '节点', width: '260' },
    { label: '标签', width: '120' },
    { label: '状态', width: '110' },
    { label: '字数', width: '80' },
  ], rows)}</div>`;
}

async function preview() {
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
    const chars = Number(result.chars) || 0;
    const threshold = Number(payload?.totalWarn) || 0;
    const tone = threshold > 0
      ? (chars > threshold ? '<span class="tag tag--warning">超过告警阈值</span>' : '<span class="tag tag--success">未超告警阈值</span>')
      : '';
    if (msg) msg.textContent = `已生成：${chars} 字`;
    body.innerHTML = `<div class="row"><span class="tag">${esc(PROFILE_LABEL[result.profile] || result.profile || profile)}</span><span class="tag">${chars} 字</span><span class="tag">阈值 ${threshold > 0 ? esc(`${threshold} 字`) : '不告警'}</span>${tone}<span class="tag">${esc(result.key || key)}</span></div>
      <pre class="code-area pb-preview-text">${esc(result.text || '')}</pre>
      ${previewNodesTable(result.report?.nodes)}`;
  } catch (error) {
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
      title: '提示词结构',
      description: '每次唤醒的提示词由这些节点按固定锚点顺序拼成，节点之间统一空一行。关掉一个节点，当轮就不带它；组节点关闭后整棵子树保留自己的开关值但不生效。',
      body: '<div data-prompt-blocks-fields="summary"></div>',
    }),
    cardHtml({
      title: '节点与全局设置',
      description: '表格按真实渲染顺序排列。只有第二级及以上的可管理节点能启停；必填节点与插件内部节点只读。改完点「保存修改」，下一轮唤醒生效。',
      body: `<div data-prompt-blocks-fields="globals"></div>
      <div data-prompt-blocks-fields="table"></div>`,
    }),
    cardHtml({
      title: '按会话预览',
      description: '用真实会话拼一遍完整提示词，只读：不会取走托付与定时说明，也不记账。',
      body: `<div data-prompt-blocks-fields="preview"></div>
      <div data-prompt-blocks-fields="previewOut"></div>`,
    }),
  ].join('');
}

function renderAll() {
  renderFields(hostFor('summary'), PROMPT_BLOCK_FIELDS.summary, { columns: 2 });
  renderFields(hostFor('globals'), PROMPT_BLOCK_FIELDS.globals, { columns: 2 });
  renderFields(hostFor('table'), PROMPT_BLOCK_FIELDS.table, { columns: 2 });
  renderFields(hostFor('preview'), PROMPT_BLOCK_FIELDS.preview, { columns: 2 });
  renderFields(hostFor('previewOut'), PROMPT_BLOCK_FIELDS.previewOut, { columns: 2 });
}

export function init() {
  renderCards();
  renderAll();
  const host = hostFor('table');
  if (host) {
    bindSwitches(host);
    bindGates(host);
    host.addEventListener('click', (event) => {
      if (event.target.closest('#pbSave')) { void save(); }
    });
  }
  const previewGo = document.getElementById('pbPreviewGo');
  if (previewGo) previewGo.addEventListener('click', () => { void preview(); });
  onPageRefresh('prompt-blocks', () => { void load(); });
  void load();
}
