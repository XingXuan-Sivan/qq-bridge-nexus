// 黑话词库插件页：词条增删改查、触发学习与研究。
//
// 所有数据走 /plugin-api/slang/*（插件自己的接口），页面不持任何密钥；
// 令牌由 console/js/api.js 从 localStorage 取。
import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
import { cardHtml } from '/console/components/card/card.js';
import { tableHtml } from '/console/components/table/table.js';
import { tag } from '/console/components/tag/tag.js';
import { modalHtml, openModal, closeModal, wireModal } from '/console/components/modal/modal.js';
import { textField, textareaField } from '/console/components/form/form.js';
import { alertBox } from '/console/components/message-box/message-box.js';

const STATUS_LABEL = { candidate: '候选', confirmed: '已确认', rejected: '已拒绝' };
const STATUS_TONE = { candidate: 'warn', confirmed: 'ok', rejected: 'danger' };
const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'candidate', label: '候选' },
  { value: 'confirmed', label: '已确认' },
  { value: 'rejected', label: '已拒绝' }
];

let entries = [];
let config = {};
let counts = {};
let filterStatus = 'all';
let filterText = '';
let editingId = null;
let busy = false;

const call = (path, method = 'GET', body) => api(`/plugin-api/slang${path}`, method, body);

function statusTag(status) {
  return tag(STATUS_LABEL[status] ?? status, { type: STATUS_TONE[status] ?? 'default' });
}

function visibleEntries() {
  const needle = filterText.trim();
  return entries.filter((entry) => {
    if (filterStatus !== 'all' && entry.status !== filterStatus) return false;
    if (!needle) return true;
    return [entry.content, entry.meaning, entry.usage, entry.example]
      .some((field) => String(field ?? '').includes(needle));
  });
}

function rows() {
  return visibleEntries().map((entry) => {
    const actions = [
      `<button class="btn btn-sm" type="button" data-slang-edit="${esc(entry.id)}">编辑</button>`
    ];
    if (entry.status === 'candidate') {
      actions.push(`<button class="btn btn-sm" type="button" data-slang-confirm="${esc(entry.id)}">确认</button>`);
    }
    if (entry.status !== 'rejected') {
      actions.push(`<button class="btn btn-sm" type="button" data-slang-reject="${esc(entry.id)}">拒绝</button>`);
    }
    actions.push(`<button class="btn btn-sm" type="button" data-slang-delete="${esc(entry.id)}">删除</button>`);
    return {
      cells: [
        `<div class="slang-content"><strong>${esc(entry.content)}</strong></div>`,
        esc(entry.meaning || '—'),
        statusTag(entry.status),
        String(entry.count ?? 1),
        esc(String(entry.updatedAt ?? '').replace('T', ' ').slice(0, 16) || '—'),
        `<div class="slang-rows">${actions.join('')}</div>`
      ]
    };
  });
}

function countsHtml() {
  return ['confirmed', 'candidate', 'rejected']
    .map((status) => tag(`${STATUS_LABEL[status]} ${counts[status] ?? 0}`, { type: STATUS_TONE[status] ?? 'default' }))
    .join('');
}

function render() {
  const host = document.getElementById('slangCards');
  if (!host) return;
  const list = visibleEntries();
  host.innerHTML = [
    cardHtml({
      id: 'slang-overview',
      title: '黑话词库',
      note: `每次唤醒最多注入 ${config.injectMax ?? 8} 条已确认词条；学习和研究走内核的 Agent 会话。`,
      body: `<div class="slang-counts">${countsHtml()}</div>
        <div class="slang-bar" style="margin-top:12px">
          <div class="slang-bar-grow"><label class="field-label" for="slangSearch">搜索</label>
            <input class="input" id="slangSearch" type="search" placeholder="按词条、含义、用法过滤" value="${esc(filterText)}"></div>
          <div><label class="field-label" for="slangStatus">状态</label>
            <select class="select" id="slangStatus">${FILTERS.map((item) =>
    `<option value="${item.value}"${item.value === filterStatus ? ' selected' : ''}>${item.label}</option>`).join('')}</select></div>
          <div class="slang-rows">
            <button class="btn" type="button" id="slangAdd">新增词条</button>
            <button class="btn" type="button" id="slangLearn">学习当前窗口</button>
            <button class="btn" type="button" id="slangResearch">研究候选</button>
          </div>
        </div>`
    }),
    cardHtml({
      id: 'slang-list',
      title: `词条（${list.length}）`,
      body: list.length
        ? tableHtml(
          [{ label: '词条' }, { label: '含义' }, { label: '状态' }, { label: '次数' }, { label: '更新' }, { label: '操作' }],
          rows()
        )
        : '<div class="slang-empty">没有匹配的词条。</div>'
    })
  ].join('');
}

async function load() {
  const data = await call('/state');
  if (data?.error) { await alertBox({ message: data.error, type: 'danger' }); return; }
  entries = Array.isArray(data?.entries) ? data.entries : [];
  config = data?.config ?? {};
  counts = data?.counts ?? {};
  render();
}

function editOverlay() {
  return document.getElementById('slangEditOverlay');
}

function openEditor(entry) {
  editingId = entry?.id ?? null;
  const overlay = editOverlay();
  const title = overlay.querySelector('.modal-title');
  if (title) title.textContent = editingId ? '编辑词条' : '新增词条';
  document.getElementById('slangEditContent').value = entry?.content ?? '';
  document.getElementById('slangEditMeaning').value = entry?.meaning ?? '';
  document.getElementById('slangEditUsage').value = entry?.usage ?? '';
  document.getElementById('slangEditExample').value = entry?.example ?? '';
  const status = document.getElementById('slangEditStatus');
  if (status) status.value = entry?.status ?? 'candidate';
  openModal(overlay);
  document.getElementById('slangEditContent').focus();
}

async function saveEditor() {
  const payload = {
    content: document.getElementById('slangEditContent').value.trim(),
    meaning: document.getElementById('slangEditMeaning').value.trim(),
    usage: document.getElementById('slangEditUsage').value.trim(),
    example: document.getElementById('slangEditExample').value.trim()
  };
  const status = document.getElementById('slangEditStatus')?.value;
  if (status) payload.status = status;
  if (!payload.content) { await alertBox({ message: '词条不能为空', type: 'warning' }); return; }
  const data = editingId
    ? await call('/entries/update', 'POST', { ...payload, id: editingId })
    : await call('/entries', 'POST', payload);
  if (data?.error) { await alertBox({ message: data.error, type: 'danger' }); return; }
  closeModal(editOverlay());
  await load();
}

async function withBusy(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); } finally { busy = false; }
}

function wire() {
  const host = document.getElementById('slangCards');
  host.addEventListener('input', (event) => {
    if (event.target.id !== 'slangSearch') return;
    filterText = event.target.value;
    render();
    document.getElementById('slangSearch')?.focus();
  });
  host.addEventListener('change', (event) => {
    if (event.target.id !== 'slangStatus') return;
    filterStatus = event.target.value;
    render();
  });
  host.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const id = target.dataset.slangEdit ?? target.dataset.slangConfirm ?? target.dataset.slangReject ?? target.dataset.slangDelete;
    if (id && target.dataset.slangEdit) { openEditor(entries.find((entry) => entry.id === id)); return; }
    if (id && target.dataset.slangConfirm) {
      void withBusy(async () => {
        const data = await call('/entries/update', 'POST', { id, status: 'confirmed' });
        if (data?.error) await alertBox({ message: data.error, type: 'danger' });
        await load();
      });
      return;
    }
    if (id && target.dataset.slangReject) {
      void withBusy(async () => {
        const data = await call('/entries/update', 'POST', { id, status: 'rejected' });
        if (data?.error) await alertBox({ message: data.error, type: 'danger' });
        await load();
      });
      return;
    }
    if (id && target.dataset.slangDelete) {
      void withBusy(async () => {
        const data = await call('/entries/delete', 'POST', { id });
        if (data?.error) await alertBox({ message: data.error, type: 'danger' });
        await load();
      });
      return;
    }
    if (target.id === 'slangAdd') { openEditor(null); return; }
    if (target.id === 'slangLearn') {
      void withBusy(async () => {
        const data = await call('/learn/extract', 'POST', {});
        await alertBox({ message: data?.error || '已触发学习，稍后刷新查看结果', type: data?.error ? 'danger' : 'success' });
        await load();
      });
      return;
    }
    if (target.id === 'slangResearch') {
      void withBusy(async () => {
        const data = await call('/learn/research', 'POST', {});
        await alertBox({ message: data?.error || `已触发研究 ${data?.count ?? 0} 条`, type: data?.error ? 'danger' : 'success' });
        await load();
      });
    }
  });
}

function mountModal() {
  if (document.getElementById('slangEditOverlay')) return;
  const html = modalHtml({
    id: 'slangEdit',
    title: '新增词条',
    body: [
      textField({ id: 'slangEditContent', label: '词条', placeholder: '群友反复说的那个词', maxlength: 50, required: true }),
      textareaField({ id: 'slangEditMeaning', label: '含义', rows: 3, maxlength: 200 }),
      textareaField({ id: 'slangEditUsage', label: '用法', rows: 2, maxlength: 200 }),
      textareaField({ id: 'slangEditExample', label: '例句', rows: 2, maxlength: 200 }),
      `<div class="field"><label class="field-label" for="slangEditStatus">状态</label>
        <select class="select" id="slangEditStatus">
          <option value="candidate">候选</option>
          <option value="confirmed">已确认</option>
          <option value="rejected">已拒绝</option>
        </select></div>`
    ].join(''),
    footer: '<button class="btn" type="button" id="slangEditCancel">取消</button><button class="btn btn-primary" type="button" id="slangEditSave">保存</button>'
  });
  document.body.insertAdjacentHTML('beforeend', html);
  const overlay = editOverlay();
  overlay.querySelector('#slangEditCancel').addEventListener('click', () => closeModal(overlay));
  overlay.querySelector('#slangEditSave').addEventListener('click', () => { void saveEditor(); });
  wireModal(overlay, { onClose: () => { editingId = null; } });
}

export function init() {
  mountModal();
  wire();
  void load();
}

init();
