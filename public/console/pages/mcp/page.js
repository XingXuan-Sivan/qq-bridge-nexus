// MCP 页：内置 server 概览 + 外部 MCP 管理 + 工具清单（主从布局）。
// 左右分栏复用 split-view 组件；编辑弹窗复用 form / modal / terminal。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { getCurrentPage, onPageRefresh } from '../../js/router.js';
import { cardHtml } from '../../components/card/card.js';
import { bindSwitches, getSwitch, inlineActions, renderFields, setSwitch } from '../../components/form/form.js';
import { attachTextareaEditor } from '../../components/code-editor/code-editor.js';
import { closeModal, modalHtml, openModal, wireModal } from '../../components/modal/modal.js';
import { confirmBox } from '../../components/message-box/message-box.js';
import { initSplitView, splitItemHtml, splitViewHtml } from '../../components/split-view/split-view.js';
import { dataTableHtml, initDataTables, tableToolbarHtml } from '../../components/table/table.js';
import { tag } from '../../components/tag/tag.js';
import { MCP_FIELDS } from './fields.js';
import { renderTerminalLines, terminalHtml, textToLines } from '../../components/terminal/terminal.js';

const TRANSPORT_LABEL = {
  stdio: 'stdio',
  streamable_http: 'Streamable HTTP',
  sse: 'SSE',
};

const CONFIG_TEMPLATES = {
  stdio: {
    command: 'node',
    args: ['src/mcp-host-server.js'],
    env: { API_KEY: 'secret:apiKey' },
  },
  streamable_http: {
    url: 'https://example.com/mcp',
    headers: { Authorization: 'secret:authorization' },
  },
  sse: {
    url: 'https://example.com/sse',
    headers: { Authorization: 'secret:authorization' },
  },
};

let editorOverlay = null;
let editingId = null;
let transportDrafts = new Map();
let editorTransport = 'stdio';

function toolName(tool) {
  return typeof tool === 'string' ? tool : String(tool?.name ?? '');
}

function toolDescription(tool) {
  return typeof tool === 'string' ? '' : String(tool?.description ?? '');
}

function sourceTag(server) {
  const external = server.source === 'external';
  return tag(external ? '外部' : '内置', { type: external ? 'primary' : 'info' });
}

function statusTag(server) {
  if (server.status === 'loading') return tag('读取中');
  if (server.status === 'error') return tag('读取失败', { type: 'danger' });
  if (isOnline(server)) return tag('在线', { type: 'success' });
  if (server.status === 'disabled') return tag('已停用');
  return tag(server.status === 'stopped' ? '已停止' : server.status || '已停止');
}

// 列表筛选与选中态都放在这里：refresh 只换数据，不重置用户的筛选与选择。
const MCP_STATE = { servers: [], skills: 0, summary: {}, query: '', source: 'all', status: 'all', selected: null, toolQuery: '' };

function serverHaystack(server) {
  const tools = Array.isArray(server.tools) ? server.tools : [];
  return [
    server.name, server.id, server.description, server.note, server.file,
    ...tools.map((tool) => `${toolName(tool)} ${toolDescription(tool)}`),
  ].filter(Boolean).join(' ').toLowerCase();
}

function isOnline(server) {
  return server.status === 'running' || server.status === 'online';
}

function visibleServers() {
  const q = MCP_STATE.query.trim().toLowerCase();
  return MCP_STATE.servers.filter((server) => {
    if (MCP_STATE.source !== 'all' && (server.source === 'external' ? 'external' : 'builtin') !== MCP_STATE.source) return false;
    if (MCP_STATE.status === 'running' && !isOnline(server)) return false;
    if (MCP_STATE.status === 'error' && server.status !== 'error') return false;
    if (MCP_STATE.status === 'stopped' && (isOnline(server) || server.status === 'error' || server.status === 'loading')) return false;
    if (q && !serverHaystack(server).includes(q)) return false;
    return true;
  });
}

function toolbarInfo(servers, summary) {
  const toolCount = Number(summary.tools) || servers.reduce((sum, server) => sum + (Number(server.toolCount) || (server.tools ?? []).length), 0);
  const errors = Number(summary.errors) || servers.filter((server) => server.status === 'error').length;
  const warning = errors ? tag(`${errors} 个读取失败`, { type: 'danger', title: '部分 server 连接失败；打开详情可查看原因' }) : '';
  const tools = servers.some(s => s.status === 'loading') ? '正在读取工具…' : `${toolCount} 个工具`;
  return { meta: `${servers.length} 个 server · ${tools} · ${MCP_STATE.skills} 个技能`, warning };
}

function toolbarMarkup({ meta, warning }) {
  return tableToolbarHtml({
    refresh: true,
    filters: [
      {
        id: 'mcpFilterSource',
        domId: 'mcpFilterSource',
        label: '按来源筛选',
        value: MCP_STATE.source,
        options: [
          { value: 'all', label: '全部来源' },
          { value: 'builtin', label: '内置' },
          { value: 'external', label: '外部' },
        ],
      },
      {
        id: 'mcpFilterStatus',
        domId: 'mcpFilterStatus',
        label: '按状态筛选',
        value: MCP_STATE.status,
        options: [
          { value: 'all', label: '全部状态' },
          { value: 'running', label: '在线' },
          { value: 'error', label: '读取失败' },
          { value: 'stopped', label: '已停止' },
        ],
      },
    ],
    search: { id: 'mcpServerSearch', placeholder: '搜索服务器、工具、说明…', value: MCP_STATE.query },
    meta,
    metaId: 'mcpSummary',
    sideLeading: '<button class="btn primary" type="button" data-mcp-new>新增 MCP</button>',
    actions: `<span id="mcpWarning" ${warning ? '' : 'hidden'}>${warning}</span>`,
  });
}

/** 详情栏的键值行：列表只留标题、徽标与一行摘要，其余事实都摊在这里。 */
function propertyRows(server) {
  const tools = Array.isArray(server.tools) ? server.tools : [];
  const count = Number(server.toolCount) || tools.length;
  const rows = [
    ['ID', `<code>${esc(server.id)}</code>`],
    ['来源', sourceTag(server)],
    ['状态', statusTag(server)],
    ['工具数', server.status === 'loading' ? '读取中…' : `${count} 个`],
  ];
  if (server.transport) rows.push(['连接方式', esc(TRANSPORT_LABEL[server.transport] ?? server.transport)]);
  if (server.file) rows.push(['清单文件', `<code>${esc(server.file)}</code>`]);
  return rows;
}

/**
 * 详情栏：属性与工具两节卡。
 * 属性用表格组件摊平事实；工具节自带筛选与分页，不再另起标题。
 */
function detailMarkup(server) {
  if (!server) return '<div class="split-empty">从左侧选一个 server 查看工具清单</div>';
  const tools = Array.isArray(server.tools) ? server.tools : [];
  const external = server.source === 'external';
  const description = server.status === 'error'
    ? `读取失败：${server.error || '未知错误'}`
    : (server.description || server.note || '');
  // 内置 server 没有启用开关：它由安装期写进执行体配置，这里只能看。
  const builtinNote = external ? '' : '内置 server 由安装期写进执行体配置，不能在这里停用。';
  const descriptionText = [description, builtinNote].filter(Boolean).join(' · ');
  // 外部 server 的写操作放在属性卡里（与平台二级页的实例 / 默认卡同一位置）：
  // 卡头只留标题，窄栏（1024 屏右栏约 330px）里标题与四个按钮不必抢同一行。
  const actions = external
    ? inlineActions({
      items: [
        { label: '删除', variant: 'danger', attrs: { 'data-mcp-act': 'delete', 'data-id': server.id } },
        { label: '日志', attrs: { 'data-mcp-act': 'logs', 'data-id': server.id } },
        { label: '测试', attrs: { 'data-mcp-act': 'test', 'data-id': server.id } },
        { label: '编辑', variant: 'primary', attrs: { 'data-mcp-act': 'edit', 'data-id': server.id } },
      ],
      status: 'mcpDetailMsg',
    })
    : '';
  return [
    cardHtml({
      title: server.name || server.id,
      description: descriptionText ? esc(descriptionText) : '',
      body: `${actions}${dataTableHtml({
        columns: [{ label: '项目', width: '120px' }, { label: '值' }],
        rows: propertyRows(server).map(([label, value]) => ({ cells: [esc(label), value] })),
        pageSize: 20,
        fit: true,
      })}`,
    }),
    cardHtml({
      title: '工具',
      description: '工具名与说明来自这个 server 的 <code>tools/list</code>；连接失败时这里没有行。',
      body: dataTableHtml({
        columns: [{ label: '工具', width: 260 }, { label: '说明' }],
        rows: tools.map((tool) => ({
          cells: [
            `<code>${esc(toolName(tool))}</code>`,
            esc(toolDescription(tool) || '—'),
          ],
        })),
        pageSize: 10,
        search: { placeholder: '筛选工具名或说明…' },
        meta: server.status === 'loading' ? '' : `共 ${tools.length} 个工具`,
        empty: server.status === 'loading' ? '正在读取工具…' : tools.length ? '没有匹配的工具。' : '没有注册工具。',
      }),
    }),
  ].join('');
}

function paintList() {
  const host = document.querySelector('#mcpSplit .split-list');
  if (!host) return;
  const servers = visibleServers();
  if (!servers.length) {
    host.innerHTML = `<div class="split-empty">${MCP_STATE.servers.length ? '没有匹配的 server' : '没有登记 MCP server'}</div>`;
    return;
  }
  host.innerHTML = servers.map((server) => {
    const online = isOnline(server);
    const badges = `${sourceTag(server)}${statusTag(server)}`;
    const count = Number(server.toolCount) || (server.tools ?? []).length;
    // 一行摘要只留「怎么连 + 有多少工具」：清单文件这类长字段挪到详情页的属性表。
    const meta = [TRANSPORT_LABEL[server.transport] ?? '', server.status === 'loading' ? '' : `${count} 个工具`].filter(Boolean).join(' · ');
    const item = splitItemHtml({
      key: server.id,
      title: server.name || server.id,
      badges,
      meta,
      active: server.id === MCP_STATE.selected,
      attrs: !online ? 'data-offline="1"' : '',
    });
    // 内置 server 改不了，也不该给删除入口；外部 server 悬停时在行尾露出一个删除按钮，
    // 右下角常驻一个启用开关（它就是全局默认：新会话建好后默认带上这些工具）。
    if (server.source !== 'external') return item;
    const on = server.enabled !== false;
    const toggle = `<button class="mcp-split-switch" type="button" role="switch" aria-checked="${on ? 'true' : 'false'}" data-mcp-toggle="${esc(server.id)}" title="${on ? '点击停用' : '点击启用'}" aria-label="${on ? '停用' : '启用'} ${esc(server.name || server.id)}"><span class="mcp-split-switch-track" aria-hidden="true"></span></button>`;
    return `<div class="mcp-split-row">${item}${toggle}<button class="mcp-split-del" type="button" data-mcp-del="${esc(server.id)}" title="删除这个 server" aria-label="删除 ${esc(server.name || server.id)}"></button></div>`;
  }).join('');
}

function paintDetail() {
  const host = document.querySelector('#mcpSplit [data-split-detail]');
  if (!host) return;
  const server = MCP_STATE.servers.find((item) => item.id === MCP_STATE.selected) || null;
  host.innerHTML = detailMarkup(server);
  initDataTables(host);
}

function selectServer(id) {
  if (!id || id === MCP_STATE.selected) return;
  MCP_STATE.selected = id;
  paintDetail();
}

function render(data) {
  const host = document.getElementById('mcpList');
  if (!host) return;
  const servers = Array.isArray(data.mcp) ? data.mcp : [];
  const previous = MCP_STATE.servers.find(item => item.id === MCP_STATE.selected);
  const changed = JSON.stringify(servers) !== JSON.stringify(MCP_STATE.servers);
  MCP_STATE.servers = servers;
  MCP_STATE.summary = data.summary ?? {};
  MCP_STATE.skills = Number(MCP_STATE.summary.skills) || (Array.isArray(data.skills) ? data.skills.length : 0);
  if (!MCP_STATE.selected || !servers.some((server) => server.id === MCP_STATE.selected)) {
    MCP_STATE.selected = servers[0]?.id ?? null;
    MCP_STATE.toolQuery = '';
  }
  // 工具栏是左栏的一部分：筛选与搜索只作用于这份清单，统计与新增也跟在这里。
  const info = toolbarInfo(servers, MCP_STATE.summary);
  if (host.querySelector('#mcpSplit')) {
    const summary = host.querySelector('#mcpSummary');
    if (summary.textContent !== info.meta) summary.textContent = info.meta;
    if (!changed) return;
    const warning = host.querySelector('#mcpWarning');
    warning.innerHTML = info.warning;
    warning.hidden = !info.warning;
    paintList();
    const current = servers.find(item => item.id === MCP_STATE.selected);
    if (JSON.stringify(previous) !== JSON.stringify(current)) paintDetail();
    return;
  }
  host.innerHTML = splitViewHtml({
    id: 'mcpSplit',
    listLabel: 'MCP 服务器',
    toolbar: toolbarMarkup(info),
    empty: '从左侧选一个 server 查看工具清单',
  });
  paintList();
  paintDetail();
  initSplitView(document.getElementById('mcpSplit'), { onSelect: selectServer });
}

let activeRead = null;
let lastLoaded = 0;

async function refreshMcp(mode = 'auto') {
  const list = document.getElementById('mcpList');
  if (!list) return;
  if (mode === 'auto' && (activeRead || Date.now() - lastLoaded < 10_000)) return;
  if (mode === 'force' && activeRead?.mode === 'force') return;
  // 写入后的读取优先级更高，迟到的旧响应不能撤销刚刚保存的状态。
  const request = activeRead = { mode };
  const first = !list.querySelector('#mcpSplit');
  if (first) list.innerHTML = '<div class="meta">读取中…</div>';
  list.setAttribute('aria-busy', 'true');
  try {
    const query = mode === 'force' ? '?refresh=1' : first || mode === 'write' ? '?preview=1' : '';
    const data = await api('/api/extensions' + query);
    if (activeRead !== request) return;
    render(data);
    if (data.pending) {
      const complete = await api('/api/extensions');
      if (activeRead !== request) return;
      render(complete);
    }
    lastLoaded = Date.now();
  } catch (error) {
    if (activeRead !== request) return;
    lastLoaded = 0;
    if (list.querySelector('#mcpSplit')) {
      showConsoleToast(`读取 MCP 清单失败：${error.message}`, 'danger');
      render({ mcp: MCP_STATE.servers.map(s => s.status === 'loading'
        ? { ...s, status: 'error', error: error.message } : s), summary: MCP_STATE.summary });
    } else list.innerHTML = `<div class="field-warn">读取失败：${esc(error.message)}</div>`;
  } finally {
    if (activeRead === request) {
      activeRead = null;
      list.removeAttribute('aria-busy');
    }
  }
}

function field(id) {
  return document.getElementById(id);
}

function lines(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function pairs(text) {
  const out = {};
  for (const line of lines(text)) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

function templateFor(transport) {
  return JSON.stringify(CONFIG_TEMPLATES[transport] ?? CONFIG_TEMPLATES.stdio, null, 2);
}

function connectionConfig(config) {
  if (!config) return CONFIG_TEMPLATES.stdio;
  if (config.transport === 'stdio') {
    return {
      command: config.command ?? '',
      args: Array.isArray(config.args) ? config.args : [],
      ...(config.env && Object.keys(config.env).length ? { env: config.env } : {}),
    };
  }
  return {
    url: config.url ?? '',
    ...(config.headers && Object.keys(config.headers).length ? { headers: config.headers } : {}),
  };
}

function syncTransportFields() {
  const select = field('mcpEditTransport');
  const transport = select?.value ?? 'stdio';
  const arbitrary = field('mcpEditAllowArbitrary')?.closest('.form-cols > div')
    ?? field('mcpEditAllowArbitrary')?.closest('.field-block');
  const privateNet = field('mcpEditAllowPrivate')?.closest('.form-cols > div')
    ?? field('mcpEditAllowPrivate')?.closest('.field-block');
  if (arbitrary) arbitrary.hidden = transport !== 'stdio';
  if (privateNet) privateNet.hidden = transport === 'stdio';
  const logs = field('mcpEditLogs');
  if (logs) {
    // 日志按钮一直留在底栏：新建时还没有 server，置灰并说明原因，不要让它凭空消失。
    logs.hidden = false;
    logs.disabled = !editingId;
    logs.title = editingId ? `查看 ${editingId} 的日志` : '保存之后才能查看日志';
  }
}

function fillEditor(config = null) {
  editingId = config?.id ?? null;
  transportDrafts = new Map();
  const idInput = field('mcpEditId');
  if (idInput) {
    idInput.value = config?.id ?? '';
    idInput.disabled = Boolean(config?.id);
  }
  field('mcpEditName').value = config?.name ?? '';
  field('mcpEditDescription').value = config?.description ?? '';
  const transport = config?.transport ?? 'stdio';
  editorTransport = transport;
  field('mcpEditTransport').value = transport;
  field('mcpEditTimeout').value = String(config?.timeoutMs ?? 60000);
  setSwitch(field('mcpEditEnabled'), config?.enabled !== false);
  setSwitch(field('mcpEditAllowArbitrary'), config?.allowArbitraryCommand === true);
  setSwitch(field('mcpEditAllowPrivate'), config?.allowPrivateNetwork === true);
  field('mcpEditSecrets').value = '';
  field('mcpEditSecrets')._codeEditorHandle?.setValue('');
  const configText = JSON.stringify(connectionConfig(config), null, 2);
  transportDrafts.set(transport, configText);
  const configField = field('mcpEditConfig');
  configField.value = configText;
  // 编辑器是把 textarea 遮住的 CodeMirror；重新打开弹窗时要把新内容同步过去。
  configField._codeEditorHandle?.setValue(configText);
  field('mcpEditMsg').textContent = '';
  syncTransportFields();
}

function parseEditor() {
  const id = editingId || String(field('mcpEditId').value ?? '').trim();
  const transport = field('mcpEditTransport').value;
  if (!id) throw new Error('ID 不能为空');
  let parsed;
  try {
    parsed = JSON.parse(String(field('mcpEditConfig').value ?? '') || '{}');
  } catch (error) {
    throw new Error(`连接配置不是合法 JSON：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('连接配置必须是 JSON 对象');
  }
  const config = {
    ...parsed,
    id,
    name: String(field('mcpEditName').value ?? '').trim() || id,
    description: String(field('mcpEditDescription').value ?? '').trim(),
    transport,
    timeoutMs: Number(field('mcpEditTimeout').value) || 60000,
    enabled: getSwitch(field('mcpEditEnabled')),
    allowArbitraryCommand: transport === 'stdio' && getSwitch(field('mcpEditAllowArbitrary')),
    allowPrivateNetwork: transport !== 'stdio' && getSwitch(field('mcpEditAllowPrivate')),
  };
  if (transport === 'stdio' && !String(config.command ?? '').trim()) throw new Error('stdio 需要 command');
  if (transport !== 'stdio' && !String(config.url ?? '').trim()) throw new Error(`${TRANSPORT_LABEL[transport]} 需要 url`);
  return { config, secrets: pairs(field('mcpEditSecrets').value) };
}

function overlay() {
  if (editorOverlay) return editorOverlay;
  const html = modalHtml({
    id: 'mcpEditor',
    title: '外部 MCP',
    wide: true,
    body: '<div data-mcp-fields="edit"></div>',
    footer: '<span class="modal-status" id="mcpEditMsg"></span>'
      + '<button class="btn" type="button" id="mcpEditLogs">日志</button>'
      + '<button class="btn" type="button" id="mcpEditTest">测试连接</button>'
      + '<button class="btn" type="button" data-modal-close>取消</button>'
      + '<button class="btn primary" type="button" id="mcpEditSave">保存</button>',
  });
  const host = document.createElement('div');
  host.innerHTML = html;
  editorOverlay = host.firstElementChild;
  document.body.appendChild(editorOverlay);
  return editorOverlay;
}

async function openEditor(id = '') {
  const layer = overlay();
  let config = null;
  try {
    if (id) {
      const data = await api(`/api/extensions/mcp/${encodeURIComponent(id)}`);
      config = data.config;
    }
  } catch (error) {
    showConsoleToast(`读取失败：${error.message}`, 'danger');
    return;
  }
  fillEditor(config);
  openModal(layer);
  bindSwitches(layer);
  // 连接配置与凭据都用项目自带编辑器（整行、标签在上）；textarea 本身仍保存内容，提交时照旧读它。
  const configField = field('mcpEditConfig');
  if (configField) {
    const handle = attachTextareaEditor(configField, { language: 'json', height: '320px' });
    handle?.setValue?.(configField.value);
  }
  const secretsField = field('mcpEditSecrets');
  if (secretsField) {
    const handle = attachTextareaEditor(secretsField, { language: 'text', height: '160px' });
    handle?.setValue?.(secretsField.value);
  }
  syncTransportFields();
}

function openLogs(id) {
  if (!id) return;
  const layer = document.createElement('div');
  layer.innerHTML = modalHtml({
    id: 'mcpLogs',
    title: `日志 · ${id}`,
    wide: true,
    body: terminalHtml({ id: 'mcpLogText', height: 420, label: `${id} 日志`, placeholder: '读取中…' }),
    footer: '<button class="btn" type="button" data-modal-close>关闭</button>',
  });
  const overlayEl = layer.firstElementChild;
  document.body.appendChild(overlayEl);
  openModal(overlayEl);
  wireModal(overlayEl, { onClose: () => overlayEl.remove() });
  api(`/api/extensions/mcp/${encodeURIComponent(id)}/logs?limit=300`).then((data) => {
    const term = document.getElementById('mcpLogText');
    if (term) renderTerminalLines(term, textToLines((data.lines ?? []).join('\n')), { placeholder: '（没有日志）' });
  }).catch((error) => {
    renderTerminalLines(document.getElementById('mcpLogText'), [`读取失败：${error.message}`], { scroll: false });
  });
}

async function handleAction(action, id) {
  try {
    if (action === 'edit') {
      await openEditor(id);
      return;
    }
    if (action === 'test') {
      // 结果写在卡片里的状态位：换一个 server 就会重画，不会与下一个 server 的结论搞混。
      const status = document.getElementById('mcpDetailMsg');
      if (status) status.textContent = '测试中…';
      try {
        const data = await api(`/api/extensions/mcp/${encodeURIComponent(id)}/test`, 'POST', {});
        const text = data.ok !== false ? `测试通过：${(data.tools ?? []).length} 个工具` : `测试失败：${data.error ?? '未知错误'}`;
        if (status) status.textContent = text; else showConsoleToast(text);
      } catch (error) {
        if (status) status.textContent = `测试失败：${error.message}`; else showConsoleToast(`操作失败：${error.message}`, 'danger');
      }
      return;
    }
    if (action === 'delete') {
      if (!(await confirmBox({ message: `删除外部 MCP「${id}」？`, danger: true, confirmText: '删除' }))) return;
      const data = await api(`/api/extensions/mcp/${encodeURIComponent(id)}`, 'DELETE');
      if (data.ok === false) throw new Error(data.error || '删除失败');
      showConsoleToast('已删除', 'success');
      void refreshMcp('write');
    }
  } catch (error) {
    showConsoleToast(`操作失败：${error.message}`, 'danger');
  }
}

/**
 * 启用/停用一台外部 MCP：只 PATCH `enabled`，其余字段由存储层按 previous 合并保留。
 * 先乐观翻转开关，成功后重画清单（工具数与在线状态会跟着变），失败则由刷新回滚。
 */
async function toggleServer(id, button) {
  const server = MCP_STATE.servers.find((item) => item.id === id);
  const next = !(server?.enabled !== false);
  if (button) button.setAttribute('aria-checked', next ? 'true' : 'false');
  try {
    const data = await api(`/api/extensions/mcp/${encodeURIComponent(id)}`, 'PATCH', { enabled: next });
    if (data.ok === false) throw new Error(data.error || '保存失败');
    showConsoleToast(next ? '已启用' : '已停用');
  } catch (error) {
    showConsoleToast(`操作失败：${error.message}`, 'danger');
  }
  void refreshMcp('write');
}

function bindEditor() {
  const layer = overlay();
  const host = layer.querySelector('[data-mcp-fields="edit"]');
  renderFields(host, MCP_FIELDS.edit.fields, { columns: 2 });
  bindSwitches(layer);
  wireModal(layer, {
    onClose: () => {
      editingId = null;
      transportDrafts.clear();
    },
  });

  field('mcpEditTransport')?.addEventListener('change', () => {
    const select = field('mcpEditTransport');
    const textarea = field('mcpEditConfig');
    transportDrafts.set(editorTransport, textarea.value);
    const next = select.value;
    textarea.value = transportDrafts.get(next) ?? templateFor(next);
    textarea._codeEditorHandle?.setValue(textarea.value);
    editorTransport = next;
    syncTransportFields();
  });
  field('mcpEditLogs')?.addEventListener('click', () => openLogs(editingId));

  field('mcpEditTest')?.addEventListener('click', async () => {
    const msg = field('mcpEditMsg');
    let payload;
    try {
      payload = parseEditor();
    } catch (error) {
      msg.textContent = `❌ ${error.message}`;
      return;
    }
    msg.textContent = '测试中…';
    try {
      const data = await api('/api/extensions/mcp/test', 'POST', payload);
      if (data.ok === false) throw new Error(data.error || '连接失败');
      msg.textContent = `✅ 连接成功：${(data.tools ?? []).length} 个工具`;
    } catch (error) {
      msg.textContent = `❌ ${error.message}`;
    }
  });

  field('mcpEditSave')?.addEventListener('click', async () => {
    const msg = field('mcpEditMsg');
    let payload;
    try {
      payload = parseEditor();
    } catch (error) {
      msg.textContent = `❌ ${error.message}`;
      return;
    }
    try {
      const path = editingId ? `/api/extensions/mcp/${encodeURIComponent(editingId)}` : '/api/extensions/mcp';
      const data = await api(path, editingId ? 'PATCH' : 'POST', { ...payload.config, secrets: payload.secrets });
      if (data.ok === false) throw new Error(data.error || '保存失败');
      closeModal(layer);
      showConsoleToast('已保存', 'success');
      void refreshMcp('write');
    } catch (error) {
      msg.textContent = `❌ ${error.message}`;
    }
  });
}

export function init() {
  document.querySelectorAll('[data-mcp-fields]').forEach((host) => {
    const spec = MCP_FIELDS[host.dataset.mcpFields];
    if (spec && host.dataset.mcpFields !== 'edit') renderFields(host, spec.fields, { columns: 2 });
  });
  bindEditor();
  document.getElementById('mcpList')?.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('[data-mcp-new]')) {
      openEditor('').catch(() => {});
      return;
    }
    if (target.closest('[data-mcp-refresh]') || target.closest('[data-table-refresh]')) {
      void refreshMcp('force');
      return;
    }
    const toggle = target.closest('[data-mcp-toggle]');
    if (toggle) {
      toggleServer(toggle.dataset.mcpToggle, toggle).catch(() => {});
      return;
    }
    const hit = target.closest('[data-mcp-act]');
    if (!hit) {
      // 左栏行尾的删除按钮：和详情里的「删除」走同一条确认 + 删除流程。
      const del = target.closest('[data-mcp-del]');
      if (del) handleAction('delete', del.dataset.mcpDel).catch(() => {});
      return;
    }
    if (hit.dataset.mcpAct === 'logs') { openLogs(hit.dataset.id); return; }
    handleAction(hit.dataset.mcpAct, hit.dataset.id).catch(() => {});
  });
  // 搜索与筛选只重画左栏，不打断右侧正在看的详情。
  document.getElementById('mcpList')?.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === 'mcpServerSearch') { MCP_STATE.query = target.value; paintList(); }
  });
  document.getElementById('mcpList')?.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.id === 'mcpFilterSource') { MCP_STATE.source = target.value; paintList(); }
    else if (target.id === 'mcpFilterStatus') { MCP_STATE.status = target.value; paintList(); }
  });
  onPageRefresh('mcp', () => void refreshMcp());
  setInterval(() => { if (getCurrentPage() === 'mcp' && !document.hidden) void refreshMcp(); }, 30_000);
  void refreshMcp();
}
