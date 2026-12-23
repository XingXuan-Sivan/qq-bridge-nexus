// 记忆插件页：注入上限、本机轻量记忆（会话表 + 四分类条目）、工具开关。
// 页面结构与系统页一致：一个 page-stack，三张卡片由 cardHtml 生成，没有自建外壳。
import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
import { dataTableHtml, initDataTables } from '/console/components/table/table.js';
import { renderFields, bindSwitches, getSwitch, setSwitch, switchField } from '/console/components/form/form.js';
import { openModal, closeModal, wireModal } from '/console/components/modal/modal.js';
import { alertBox, confirmBox } from '/console/components/message-box/message-box.js';
import { cardHtml } from '/console/components/card/card.js';
import { tabsHtml, initTabs } from '/console/components/tabs/tabs.js';

const CATEGORIES = [
  { id: 'topic', label: '话题', count: 'topics' },
  { id: 'thought', label: '想法', count: 'thoughts' },
  { id: 'impression', label: '印象', count: 'impressions' },
  { id: 'rule', label: '规则', count: 'rules' },
];

let state = { inject: {}, limits: {}, tools: {}, sessions: [] };
let currentKey = '';
let currentView = null;
let category = 'topic';
let editing = null;

const el = (id) => document.getElementById(id);

function msg(id, text, kind = '') {
  const host = el(id);
  if (!host) return;
  host.textContent = text;
  host.className = kind ? `form-actions-status ${kind}` : 'form-actions-status';
}

function fmtAt(value) {
  const at = Number(value) || 0;
  if (!at) return '—';
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

function categoryCounts() {
  return currentView?.counts ?? {};
}

function renderCards() {
  const host = el('memoryCards');
  if (!host) return;
  host.innerHTML = [
    cardHtml({
      id: 'memInjectCard',
      title: '记忆注入',
      description: '唤醒时把本会话的记忆摘录进提示词；超长会截断。',
      body: `
        <div class="cols">
          <div class="col-12 col-md-6">
            <label>注入上限（字）</label>
            <input type="number" id="memInjectMaxChars" min="0" max="20000" step="100" value="${Number(state.inject?.maxChars) || 0}">
            <div class="meta">0 表示不注入；默认 2400。</div>
          </div>
        </div>
        <div class="form-actions"><span class="form-actions-status" id="memInjectMsg"></span><button class="btn primary" type="button" id="memInjectSave">保存</button></div>`,
    }),
    cardHtml({
      id: 'memLocalCard',
      title: '本机轻量记忆',
      description: '按会话保存话题 / 想法 / 印象 / 规则，只存在这台机器上。',
      body: `
        <div class="row u-mt-6 u-gap-6">
          <select id="memSessionSelect" class="u-flex-1-minw-240"></select>
          <button class="btn" type="button" id="memSessionAdd">新建会话</button>
          <button class="btn" type="button" id="memSessionRefresh">刷新</button>
          <button class="btn danger" type="button" id="memSessionDrop">删除会话</button>
        </div>
        <div id="memoryLocalTabs" class="u-mb-6"></div>
        <div id="memoryLocalTable"></div>
        <div class="form-actions"><span class="form-actions-status" id="memLocalMsg"></span></div>`,
    }),
    cardHtml({
      id: 'memToolsCard',
      title: '工具',
      description: '智能体是否可以主动读取或写入这里的记忆。',
      body: `
        <div class="cols">
          <div class="col-12 col-md-6">${switchField({ id: 'memToolsRecall', label: '读取（memory_recall / memory_query）', checked: state.tools?.recall === true, hint: '允许智能体检索记忆' })}</div>
          <div class="col-12 col-md-6">${switchField({ id: 'memToolsNote', label: '写入（memory_note / memory_append）', checked: state.tools?.note === true, hint: '允许智能体记一条' })}</div>
        </div>
        <div class="form-actions"><span class="form-actions-status" id="memToolsMsg"></span><button class="btn primary" type="button" id="memToolsSave">保存</button></div>`,
    }),
  ].join('');
  bindSwitches(host);
  setSwitch(el('memToolsRecall'), state.tools?.recall === true);
  setSwitch(el('memToolsNote'), state.tools?.note === true);
  el('memInjectSave').addEventListener('click', saveInject);
  el('memToolsSave').addEventListener('click', saveTools);
  el('memSessionAdd').addEventListener('click', openSessionAdd);
  el('memSessionRefresh').addEventListener('click', () => loadEntries({ quiet: false }));
  el('memSessionDrop').addEventListener('click', dropSession);
  el('memSessionSelect').addEventListener('change', (event) => {
    currentKey = event.target.value;
    currentView = null;
    loadEntries({ quiet: false });
  });
}

async function loadState() {
  const data = await api('/plugin-api/memory/state');
  if (!data.ok) throw new Error(data.error || '读取插件状态失败');
  state = { inject: data.inject ?? {}, limits: data.limits ?? {}, tools: data.tools ?? {}, sessions: data.sessions ?? [] };
}

function renderSessionSelect() {
  const select = el('memSessionSelect');
  if (!select) return;
  const keys = state.sessions.map((item) => item.key);
  if (currentKey && !keys.includes(currentKey)) keys.unshift(currentKey);
  if (!currentKey && keys.length) currentKey = keys[0];
  select.innerHTML = keys.length
    ? keys.map((key) => `<option value="${esc(key)}"${key === currentKey ? ' selected' : ''}>${esc(key)}</option>`).join('')
    : '<option value="">（还没有会话记忆）</option>';
}

function renderTabs() {
  const host = el('memoryLocalTabs');
  if (!host) return;
  const counts = categoryCounts();
  host.innerHTML = tabsHtml({
    id: 'memoryLocalTabsStrip',
    attr: 'data-cat',
    active: category,
    compact: true,
    items: CATEGORIES.map((item) => ({ id: item.id, label: item.label, count: Number(counts[item.count]) || 0 })),
  });
  initTabs(host, {
    attr: 'data-cat',
    onChange: (id) => {
      category = id;
      renderTable();
    },
  });
}

function columns() {
  if (category === 'topic') return [{ label: '话题' }, { label: '参与者', width: 160 }, { label: '待追问', width: 200 }, { label: '最近提起', width: 170 }, { label: '操作', width: 120 }];
  if (category === 'thought') return [{ label: '想法' }, { label: '动机', width: 140 }, { label: '过期时间', width: 170 }, { label: '操作', width: 120 }];
  if (category === 'impression') return [{ label: '对象', width: 160 }, { label: '标签' }, { label: '互动', width: 90 }, { label: '最近', width: 170 }, { label: '操作', width: 120 }];
  return [{ label: '编号', width: 70 }, { label: '规则内容' }, { label: '设定时间', width: 170 }, { label: '操作', width: 120 }];
}

function rows() {
  const view = currentView ?? {};
  const actions = (id) => `<button class="btn" type="button" data-mem-edit="${esc(String(id))}">编辑</button> <button class="btn danger" type="button" data-mem-del="${esc(String(id))}">删除</button>`;
  if (category === 'topic') return (view.topics ?? []).map((t) => [esc(t.text), esc((t.participants ?? []).join('、') || '—'), esc(t.pendingQuestion || '—'), fmtAt(t.lastMentionAt), actions(t.id)]);
  if (category === 'thought') return (view.thoughts ?? []).map((t) => [esc(t.text), esc(t.motivation || '—'), fmtAt(t.expiresAt), actions(t.id)]);
  if (category === 'impression') return (view.impressions ?? []).map((t) => [esc(t.target), esc((t.traits ?? []).join('、') || '—'), String(Number(t.interactionCount) || 0), fmtAt(t.lastSeenAt), actions(t.id)]);
  return (view.rules ?? []).map((t) => [`#${esc(String(t.id))}`, esc(t.text), fmtAt(t.at), actions(t.id)]);
}

function renderTable() {
  const host = el('memoryLocalTable');
  if (!host) return;
  renderTabs();
  if (!currentKey) {
    host.innerHTML = '<div class="meta">还没有会话记忆；点「新建会话」选一个会话即可开始。</div>';
    return;
  }
  if (!currentView) {
    host.innerHTML = '<div class="meta">加载中…</div>';
    return;
  }
  const label = CATEGORIES.find((item) => item.id === category)?.label ?? '';
  host.innerHTML = dataTableHtml({
    columns: columns(),
    rows: rows(),
    empty: `（${label}为空）`,
    pageSize: 10,
    sizes: [10, 20, 50],
    search: { placeholder: `搜索${label}…` },
    actions: `<button type="button" class="btn primary" data-mem-add>新增${label}</button>`,
    meta: `${Number(categoryCounts()[category]) || 0} 条`,
  });
  initDataTables(host);
  host.querySelectorAll('[data-mem-add]').forEach((node) => node.addEventListener('click', () => openEntry(null)));
  host.querySelectorAll('[data-mem-edit]').forEach((node) => node.addEventListener('click', () => openEntry(node.dataset.memEdit)));
  host.querySelectorAll('[data-mem-del]').forEach((node) => node.addEventListener('click', () => removeEntry(node.dataset.memDel)));
}

async function loadEntries({ quiet = false } = {}) {
  if (!currentKey) { renderTable(); return; }
  if (!quiet) msg('memLocalMsg', '加载中…');
  try {
    const data = await api(`/plugin-api/memory/entries?key=${encodeURIComponent(currentKey)}`);
    if (!data.ok) {
      currentView = null;
      msg('memLocalMsg', data.error === '这个会话还没有记忆' ? '' : `❌ ${data.error || '失败'}`, data.error === '这个会话还没有记忆' ? '' : 'err');
    } else {
      currentView = data;
      if (!quiet) msg('memLocalMsg', '', '');
    }
    renderTable();
  } catch (error) {
    msg('memLocalMsg', `❌ ${error.message}`, 'err');
  }
}

function openSessionAdd() {
  const form = el('memSessionAddForm');
  if (!form) return;
  renderFields(form, [{ name: 'memSessionKey', type: 'text', label: '会话 key', span: 2, placeholder: '例如 qq:group:123456789', hint: '与桥接里的会话 key 一致；建好后可以在「管理」里加条目。' }], { columns: 1 });
  msg('memSessionAddMsg', '');
  openModal(el('memSessionAddModal'));
}

async function saveSessionAdd() {
  const key = String(el('memSessionKey')?.value ?? '').trim();
  if (!key) { msg('memSessionAddMsg', '会话 key 不能为空', 'err'); return; }
  try {
    const data = await api('/plugin-api/memory/sessions', 'POST', { key });
    if (!data.ok) { msg('memSessionAddMsg', `❌ ${data.error || '新建失败'}`, 'err'); return; }
    closeModal(el('memSessionAddModal'));
    await loadState();
    currentKey = key;
    currentView = null;
    renderSessionSelect();
    await loadEntries({ quiet: false });
  } catch (error) {
    msg('memSessionAddMsg', `❌ ${error.message}`, 'err');
  }
}

async function dropSession() {
  if (!currentKey) return;
  if (!(await confirmBox({ message: `删除会话 ${currentKey} 及其全部记忆？`, danger: true, confirmText: '删除' }))) return;
  const data = await api('/plugin-api/memory/sessions', 'DELETE', { key: currentKey });
  if (!data.ok) { await alertBox({ message: data.error || '删除失败', type: 'danger' }); return; }
  currentKey = '';
  currentView = null;
  await loadState();
  renderSessionSelect();
  renderTable();
}

function fieldsOf(target) {
  const text = { name: 'memEntryContent', type: 'textarea', label: category === 'rule' ? '规则内容' : '内容', span: 2, rows: 3 };
  if (category === 'topic') {
    return [text,
      { name: 'memEntryParticipants', type: 'text', label: '参与者', placeholder: '逗号分隔', value: (target?.participants ?? []).join(',') },
      { name: 'memEntryPending', type: 'text', label: '待追问', placeholder: '可选', value: target?.pendingQuestion ?? '' }];
  }
  if (category === 'thought') {
    return [text, { name: 'memEntryMotivation', type: 'text', label: '动机', placeholder: '可选', value: target?.motivation ?? '' }];
  }
  if (category === 'impression') {
    return [{ name: 'memEntryTarget', type: 'text', label: '对象', placeholder: '对这个人的印象', value: target?.target ?? '' },
      { name: 'memEntryTraits', type: 'text', label: '标签', placeholder: '逗号分隔', value: (target?.traits ?? []).join(',') },
      { name: 'memEntryInteractions', type: 'number', label: '互动次数', min: 0, value: Number(target?.interactionCount) || 0 }];
  }
  return [{ ...text, value: target?.text ?? '' }];
}

function extraOf() {
  const read = (id) => String(el(id)?.value ?? '').trim();
  if (category === 'topic') {
    return {
      participants: read('memEntryParticipants') ? read('memEntryParticipants').split(/[,，、\s]+/).filter(Boolean).slice(0, 20) : [],
      pendingQuestion: read('memEntryPending').slice(0, 80),
    };
  }
  if (category === 'thought') return { motivation: read('memEntryMotivation').slice(0, 40) };
  if (category === 'impression') {
    return {
      traits: read('memEntryTraits') ? read('memEntryTraits').split(/[,，、\s]+/).filter(Boolean).slice(0, 8) : [],
      interactionCount: Number(el('memEntryInteractions')?.value) || 0,
    };
  }
  return {};
}

function openEntry(id) {
  const target = id ? findEntry(id) : null;
  editing = { id: id ?? '', category };
  const title = el('memEntryTitle');
  if (title) title.textContent = `${id ? '编辑' : '新增'}${CATEGORIES.find((item) => item.id === category)?.label ?? ''}`;
  const form = el('memEntryForm');
  if (!form) return;
  renderFields(form, fieldsOf(target), { columns: 2 });
  msg('memEntryMsg', '');
  openModal(el('memEntryModal'));
}

function findEntry(id) {
  const view = currentView ?? {};
  const pool = category === 'impression' ? (view.impressions ?? []) : (view[category === 'topic' ? 'topics' : category === 'thought' ? 'thoughts' : 'rules'] ?? []);
  return pool.find((item) => String(item.id) === String(id)) ?? null;
}

async function saveEntry() {
  const content = String(el('memEntryContent')?.value ?? el('memEntryTarget')?.value ?? '').trim();
  const key = currentKey;
  if (!key) return;
  if (!content) { msg('memEntryMsg', '内容不能为空', 'err'); return; }
  const body = { key, category, content, extra: extraOf() };
  const verb = editing?.id ? 'PATCH' : 'POST';
  if (editing?.id) body.id = editing.id;
  try {
    const data = await api('/plugin-api/memory/entries', verb, body);
    if (!data.ok) { msg('memEntryMsg', `❌ ${data.error || '保存失败'}`, 'err'); return; }
    closeModal(el('memEntryModal'));
    await loadState();
    renderSessionSelect();
    await loadEntries({ quiet: true });
    msg('memLocalMsg', '', '');
  } catch (error) {
    msg('memEntryMsg', `❌ ${error.message}`, 'err');
  }
}

async function removeEntry(id) {
  if (!currentKey) return;
  if (!(await confirmBox({ message: '删除这条记忆？', danger: true, confirmText: '删除' }))) return;
  try {
    const data = await api('/plugin-api/memory/entries', 'DELETE', { key: currentKey, category, id });
    if (!data.ok) { await alertBox({ message: data.error || '删除失败', type: 'danger' }); return; }
    await loadEntries({ quiet: true });
  } catch (error) {
    await alertBox({ message: error.message, type: 'danger' });
  }
}

async function saveInject() {
  const maxChars = Math.max(0, Math.min(20000, Number(el('memInjectMaxChars')?.value) || 0));
  const data = await api('/api/plugins/memory/config', 'PATCH', { config: { inject: { maxChars }, limits: state.limits, tools: state.tools } });
  if (!data.ok && data.error) { msg('memInjectMsg', `❌ ${data.error}`, 'err'); return; }
  state.inject = { ...state.inject, maxChars };
  msg('memInjectMsg', '已保存', 'ok');
}

async function saveTools() {
  const tools = { recall: getSwitch(el('memToolsRecall')) === true, note: getSwitch(el('memToolsNote')) === true };
  const data = await api('/api/plugins/memory/config', 'PATCH', { config: { inject: { maxChars: Number(el('memInjectMaxChars')?.value) || state.inject?.maxChars || 0 }, limits: state.limits, tools } });
  if (!data.ok && data.error) { msg('memToolsMsg', `❌ ${data.error}`, 'err'); return; }
  state.tools = tools;
  msg('memToolsMsg', '已保存', 'ok');
}

export async function init() {
  await loadState();
  renderCards();
  renderSessionSelect();
  renderTable();
  wireModal(el('memSessionAddModal'));
  wireModal(el('memEntryModal'));
  el('memSessionAddConfirm')?.addEventListener('click', saveSessionAdd);
  el('memSessionAddCancel')?.addEventListener('click', () => closeModal(el('memSessionAddModal')));
  el('memEntrySave')?.addEventListener('click', saveEntry);
  el('memEntryCancel')?.addEventListener('click', () => closeModal(el('memEntryModal')));
  if (currentKey) await loadEntries({ quiet: true });
}

init().catch((error) => msg('memLocalMsg', `❌ ${error.message}`, 'err'));
