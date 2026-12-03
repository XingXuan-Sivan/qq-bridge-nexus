// 记忆插件页：会话清单 + 四个分类的条目管理。
// 只做数据面：注入上限与工具开关在插件详情页的「配置」标签里改。
import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
import { cardHtml } from '/console/components/card/card.js';
import { tableHtml } from '/console/components/table/table.js';
import { selectField, textField, textareaField } from '/console/components/form/form.js';
import { modalHtml, openModal, closeModal, wireModal } from '/console/components/modal/modal.js';
import { alertBox, confirmBox } from '/console/components/message-box/message-box.js';

const CATEGORIES = [
  { id: 'topic', label: '话题' },
  { id: 'thought', label: '想法' },
  { id: 'impression', label: '印象' },
  { id: 'rule', label: '规则' },
];

const state = { sessions: [], key: '', row: null, limits: null, tools: {} };

const base = () => {
  const el = document.getElementById('memoryCards');
  return el;
};

function status(text, tone) {
  const el = document.getElementById('memoryStatus');
  if (!el) return;
  el.textContent = text ?? '';
  el.className = tone ? `form-actions-status ${tone}` : 'form-actions-status';
}

async function reload() {
  status('加载中…');
  const data = await api('/plugin-api/memory/state');
  if (!data?.ok) {
    status(data?.error ?? '读取失败', 'bad');
    return;
  }
  state.sessions = data.sessions ?? [];
  state.limits = data.limits ?? null;
  state.tools = data.tools ?? {};
  if (!state.sessions.some((row) => row.key === state.key)) state.key = state.sessions[0]?.key ?? '';
  await reloadEntries();
}

async function reloadEntries() {
  if (!state.key) {
    state.row = null;
    render();
    status('还没有任何会话的记忆；可以先「新建会话」。');
    return;
  }
  const data = await api(`/plugin-api/memory/entries?key=${encodeURIComponent(state.key)}`);
  if (!data?.ok) {
    state.row = null;
    render();
    status(data?.error ?? '读取失败', 'bad');
    return;
  }
  state.row = data;
  render();
  status('');
}

function sessionToolbar() {
  const options = state.sessions.map((row) => ({ value: row.key, label: `${row.key}（${row.counts.topics}/${row.counts.thoughts}/${row.counts.impressions}/${row.counts.rules}）` }));
  return `<div class="memory-session-bar">
    ${selectField({ id: 'memorySession', label: '会话', options, value: state.key, placeholder: '选择会话' })}
    <div class="form-actions">
      <button class="btn" type="button" id="memoryAddSession">新建会话</button>
      <button class="btn" type="button" id="memoryRefresh">刷新</button>
      <button class="btn danger" type="button" id="memoryDropSession">删除会话</button>
    </div>
  </div>`;
}

function rowsFor(category) {
  const row = state.row;
  if (!row) return [];
  if (category === 'topic') {
    return row.topics.map((item) => [
      `<div>${esc(item.text)}</div><div class="muted text-sm">${item.lastMentionAt ? new Date(item.lastMentionAt).toLocaleString() : ''}${item.pendingQuestion ? ` · 待追问：${esc(item.pendingQuestion)}` : ''}</div>`,
      `<button class="btn small" type="button" data-del="${esc(category)}" data-id="${esc(item.id)}">删除</button>`,
    ]);
  }
  if (category === 'thought') {
    return row.thoughts.map((item) => [
      `<div>${esc(item.text)}</div><div class="muted text-sm">${esc(item.motivation ?? '')}${item.expiresAt ? ` · 至 ${new Date(item.expiresAt).toLocaleString()}` : ''}</div>`,
      `<button class="btn small" type="button" data-del="${esc(category)}" data-id="${esc(item.id)}">删除</button>`,
    ]);
  }
  if (category === 'impression') {
    return row.impressions.map((item) => [
      `<div>${esc(item.target)}</div><div class="muted text-sm">${item.traits.length ? esc(item.traits.join('、')) : '暂无记录'} · 互动 ${item.interactionCount} 次</div>`,
      `<button class="btn small" type="button" data-del="${esc(category)}" data-id="${esc(item.id)}">删除</button>`,
    ]);
  }
  return row.rules.map((item) => [
    `<div class="memory-rule">${item.id}. ${esc(item.text)}</div>`,
    `<button class="btn small" type="button" data-del="${esc(category)}" data-id="${esc(String(item.id))}">删除</button>`,
  ]);
}

function categoryCard(category) {
  const rows = rowsFor(category.id);
  const table = rows.length
    ? tableHtml([{ label: '内容' }, { label: '操作' }], rows)
    : '<div class="memory-empty">这个分类还没有记录。</div>';
  const counts = state.row?.counts ?? { topics: 0, thoughts: 0, impressions: 0, rules: 0 };
  return cardHtml({
    title: CATEGORIES.find((item) => item.id === category.id).label,
    description: `共 ${counts[`${category.id}s`] ?? 0} 条`,
    actions: `<button class="btn small" type="button" data-add="${esc(category.id)}">新增</button><button class="btn small" type="button" data-clear="${esc(category.id)}">清空</button>`,
    body: table,
  });
}

function render() {
  const host = base();
  if (!host) return;
  const body = [
    cardHtml({ title: '记忆', description: '本机轻量记忆：唤醒时注入提示词，也能被智能体主动读写。', body: sessionToolbar(), footer: '<div id="memoryStatus" class="form-actions-status"></div>' }),
    state.row ? CATEGORIES.map(categoryCard).join('') : '<div class="memory-empty">选择或新建一个会话后，这里会列出四个分类的条目。</div>',
  ].join('');
  host.innerHTML = body;
  document.getElementById('memorySession')?.addEventListener('change', (event) => {
    state.key = event.target.value;
    reloadEntries();
  });
  document.getElementById('memoryRefresh')?.addEventListener('click', () => reload());
  document.getElementById('memoryAddSession')?.addEventListener('click', () => addSession());
  document.getElementById('memoryDropSession')?.addEventListener('click', () => dropSession());
  host.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => addEntry(btn.dataset.add)));
  host.querySelectorAll('[data-clear]').forEach((btn) => btn.addEventListener('click', () => clearCategory(btn.dataset.clear)));
  host.querySelectorAll('[data-del]').forEach((btn) => btn.addEventListener('click', () => removeEntry(btn.dataset.del, btn.dataset.id)));
}

async function addSession() {
  const key = await promptDialog('新建会话', '会话 key 形如 `qq:group:123456`', '');
  if (!key) return;
  const r = await api('/plugin-api/memory/sessions', 'POST', { key });
  if (!r?.ok) return alertBox({ title: '新建失败', message: r?.error ?? '未知错误' });
  state.key = key;
  return reload();
}

async function dropSession() {
  if (!state.key) return;
  const ok = await confirmBox({ title: '删除会话', message: `确定删除 ${state.key} 的全部记忆吗？`, confirmText: '删除' });
  if (!ok) return;
  await api('/plugin-api/memory/sessions', 'DELETE', { key: state.key });
  return reload();
}

async function addEntry(category) {
  const isRule = category === 'rule';
  const body = [
    category === 'impression' ? textField({ id: 'memoryTarget', label: '群友名字', placeholder: '星苒' }) : '',
    textareaField({ id: 'memoryContent', label: isRule ? '规则内容' : '内容', rows: 3, maxlength: isRule ? 200 : 500 }),
  ].join('');
  const ok = await formDialog(`新增${CATEGORIES.find((item) => item.id === category).label}`, body, async () => {
    const content = document.getElementById('memoryContent')?.value ?? '';
    const target = document.getElementById('memoryTarget')?.value ?? '';
    const r = await api('/plugin-api/memory/entries', 'POST', { key: state.key, category, content, extra: category === 'impression' ? { target } : {} });
    return r?.ok ? '' : (r?.error ?? '保存失败');
  });
  if (ok) reloadEntries();
}

async function removeEntry(category, id) {
  const r = await api('/plugin-api/memory/entries', 'DELETE', { key: state.key, category, id });
  if (!r?.ok) return alertBox({ title: '删除失败', message: r?.error ?? '未知错误' });
  return reloadEntries();
}

async function clearCategory(category) {
  const ok = await confirmBox({ title: '清空分类', message: `确定清空这个会话的「${CATEGORIES.find((item) => item.id === category).label}」吗？`, confirmText: '清空' });
  if (!ok) return;
  await api('/plugin-api/memory/entries/clear', 'POST', { key: state.key, category });
  return reloadEntries();
}

function mountDialog(id, title, body, footer) {
  const overlay = document.createElement('div');
  overlay.innerHTML = modalHtml({ id, title, body, footer });
  document.body.appendChild(overlay.firstElementChild);
  const el = document.getElementById(id);
  openModal(el);
  wireModal(el, { onClose: () => el.remove() });
  return el;
}

function promptDialog(title, hint, value) {
  return new Promise((resolve) => {
    const el = mountDialog('memoryPromptDialog', title, `${textField({ id: 'memoryPromptInput', label: hint, value })}`, '<button class="btn primary" type="button" id="memoryPromptOk">确定</button><button class="btn" type="button" id="memoryPromptCancel">取消</button>');
    const finish = (result) => { closeModal(el); el.remove(); resolve(result); };
    el.querySelector('#memoryPromptOk').addEventListener('click', () => finish(document.getElementById('memoryPromptInput')?.value?.trim() ?? ''));
    el.querySelector('#memoryPromptCancel').addEventListener('click', () => finish(''));
  });
}

function formDialog(title, body, onSubmit) {
  return new Promise((resolve) => {
    const el = mountDialog('memoryFormDialog', title, `${body}<div id="memoryFormStatus" class="form-actions-status"></div>`, '<button class="btn primary" type="button" id="memoryFormOk">保存</button><button class="btn" type="button" id="memoryFormCancel">取消</button>');
    const finish = (result) => { closeModal(el); el.remove(); resolve(result); };
    el.querySelector('#memoryFormOk').addEventListener('click', async () => {
      const error = await onSubmit();
      if (error) {
        const statusEl = document.getElementById('memoryFormStatus');
        statusEl.textContent = error;
        statusEl.className = 'form-actions-status bad';
        return;
      }
      finish(true);
    });
    el.querySelector('#memoryFormCancel').addEventListener('click', () => finish(false));
  });
}

render();
reload().catch((error) => status(error?.message ?? '加载失败', 'bad'));
