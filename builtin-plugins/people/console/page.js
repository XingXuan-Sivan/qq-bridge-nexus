// 人物插件页：概览、人物表、人物详情、备注与会话。结构与系统页一致：
// 页面只生成卡片，卡片内容复用 card/dataTable/form/modal 组件。
import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
import { dataTableHtml, initDataTables } from '/console/components/table/table.js';
import { renderFields } from '/console/components/form/form.js';
import { cardHtml } from '/console/components/card/card.js';
import { openModal, closeModal, wireModal } from '/console/components/modal/modal.js';
import { alertBox, confirmBox } from '/console/components/message-box/message-box.js';

const LEVELS = [
  { value: 'listed', label: '见过' },
  { value: 'observed', label: '观察中' },
  { value: 'talked', label: '聊过' },
  { value: 'familiar', label: '熟悉' },
];
const LEVEL_LABEL = Object.fromEntries(LEVELS.map((item) => [item.value, item.label]));
const SOURCES = ['witnessed', 'backread', 'hearsay', 'inferred'];

const state = {
  overview: null,
  people: [],
  q: '',
  level: '',
  selected: null,
};
const el = (id) => document.getElementById(id);

function fmtAt(value) {
  const at = Number(value) || 0;
  return at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '—';
}

function msg(id, text, kind = '') {
  const host = el(id);
  if (!host) return;
  host.textContent = text;
  host.className = kind ? `form-actions-status ${kind}` : 'form-actions-status';
}

function renderCards() {
  const host = el('peopleCards');
  if (!host) return;
  const stats = state.overview?.stats ?? {};
  const pending = Number(state.overview?.pending) || 0;
  host.innerHTML = [
    cardHtml({
      id: 'peopleOverviewCard',
      title: '概览',
      description: '这里只统计插件自己记下的人物，不碰核心状态。',
      body: `
        <div class="people-stats">
          <span class="tag">人物 ${Number(stats.people) || 0}</span>
          <span class="tag">备注 ${Number(stats.notes) || 0}</span>
          <span class="tag">会话 ${Number(stats.conversations) || 0}</span>
          <span class="tag">待审 ${pending}</span>
        </div>
        <div class="form-actions"><span class="form-actions-status" id="peopleOverviewMsg"></span><button class="btn" type="button" id="peopleRefreshAll">刷新</button></div>`,
    }),
    cardHtml({
      id: 'peopleListCard',
      title: '人物',
      description: '按最近出现时间排序；点「查看」打开详情与备注。',
      body: `
        <div class="row u-gap-6 u-mb-6">
          <select id="peopleLevel" class="people-level">
            <option value="">全部关系</option>
            ${LEVELS.map((item) => `<option value="${item.value}">${item.label}</option>`).join('')}
          </select>
          <button class="btn" type="button" id="peopleRefresh">刷新</button>
        </div>
        <div id="peopleTable"></div>`,
    }),
    pending > 0
      ? cardHtml({
        id: 'peoplePendingCard',
        title: '待审核共享',
        description: '其他会话共享出去、还没人确认的备注。',
        body: '<div id="peoplePendingTable"></div>',
      })
      : '',
  ].join('');
  el('peopleLevel').value = state.level;
  el('peopleLevel').addEventListener('change', () => {
    state.level = el('peopleLevel').value;
    void loadPeople();
  });
  el('peopleRefresh').addEventListener('click', () => { void loadPeople(); void loadOverview(); });
  el('peopleRefreshAll').addEventListener('click', () => { void loadOverview(); void loadPeople(); });
  renderPeopleTable();
  if (pending > 0) renderPendingTable();
}

function renderPeopleTable() {
  const host = el('peopleTable');
  if (!host) return;
  const rows = state.people.map((person) => [
    `<div class="people-person"><strong>${esc(person.preferredName || person.alias || person.displayName || person.id)}</strong><span class="meta">${esc(person.displayName || '—')} · ${esc(person.id)}</span></div>`,
    esc(LEVEL_LABEL[person.level] ?? person.level ?? '—'),
    fmtAt(person.lastSeenAt),
    String(Number(person.notes) || 0),
    String(Number(person.conversations) || 0),
    `<button class="btn" type="button" data-people-open="${esc(person.id)}">查看</button>`,
  ]);
  host.innerHTML = dataTableHtml({
    columns: [
      { label: '人物' },
      { label: '关系', width: 96 },
      { label: '最近出现', width: 170 },
      { label: '备注', width: 70 },
      { label: '会话', width: 70 },
      { label: '操作', width: 90 },
    ],
    rows,
    empty: '还没有记录到人物；等有人在本会话发言，或让智能体查一次成员。',
    search: { placeholder: '搜索名字 / QQ' },
    pageSize: 10,
    meta: `共 ${rows.length} 人`,
  });
  initDataTables(host);
  host.querySelectorAll('[data-people-open]').forEach((node) => {
    node.addEventListener('click', () => void openPerson(node.dataset.peopleOpen));
  });
}

function renderPendingTable() {
  const host = el('peoplePendingTable');
  if (!host) return;
  const rows = (state.overview?.pendingItems ?? []).map(({ person, note }) => [
    `<div class="people-person"><strong>${esc(person.preferredName || person.displayName || person.id)}</strong><span class="meta">${esc(person.id)} · ${esc(note.scope)}</span></div>`,
    esc(note.text),
    fmtAt(note.createdAt),
    `<button class="btn" type="button" data-note-approve="${esc(note.id)}">通过</button> <button class="btn danger" type="button" data-note-reject="${esc(note.id)}">拒绝</button>`,
  ]);
  host.innerHTML = dataTableHtml({
    columns: [{ label: '人物' }, { label: '备注' }, { label: '时间', width: 170 }, { label: '操作', width: 150 }],
    rows,
    empty: '没有待审核的共享。',
    pageSize: 10,
  });
  initDataTables(host);
  host.querySelectorAll('[data-note-approve]').forEach((node) => node.addEventListener('click', () => void reviewNote(node.dataset.noteApprove, true)));
  host.querySelectorAll('[data-note-reject]').forEach((node) => node.addEventListener('click', () => void reviewNote(node.dataset.noteReject, false)));
}

async function loadOverview() {
  try {
    state.overview = await api('/plugin-api/people/overview');
    if (!state.overview?.ok) throw new Error(state.overview?.error || '概览读取失败');
    renderCards();
    if (state.selected) await openPerson(state.selected.id, { keepModal: true });
  } catch (error) {
    msg('peopleOverviewMsg', `❌ ${error.message}`, 'err');
  }
}

async function loadPeople() {
  try {
    const q = encodeURIComponent(state.q);
    const level = encodeURIComponent(state.level);
    const data = await api(`/plugin-api/people/people?q=${q}&level=${level}`);
    if (!data?.ok) throw new Error(data?.error || '人物列表读取失败');
    state.people = data.people ?? [];
    renderPeopleTable();
  } catch (error) {
    const host = el('peopleTable');
    if (host) host.innerHTML = `<div class="meta">加载失败：${esc(error.message)}</div>`;
  }
}

function detailFields(person) {
  return [
    { name: 'displayName', type: 'text', label: '平台显示名', value: person.displayName, maxlength: 40, hint: '从群名片或平台资料里读到的名字。' },
    { name: 'alias', type: 'text', label: '别名', value: person.alias, maxlength: 40, hint: '你或智能体给 TA 起的简称。' },
    { name: 'preferredName', type: 'text', label: '偏好称呼', value: person.preferredName, maxlength: 40, hint: '注入时优先用这个称呼。' },
    { name: 'level', type: 'select', label: '关系', value: person.level || 'observed', options: LEVELS },
    { name: 'id', type: 'readonly', label: '平台用户 id', value: person.id },
  ];
}

function noteFields(person) {
  const scopes = [{ value: 'global', label: '全局（所有会话可见）' }];
  for (const conversation of person.conversations ?? []) {
    scopes.push({ value: conversation.key, label: `本会话：${conversation.key}` });
  }
  return [
    { name: 'noteText', type: 'textarea', label: '内容', rows: 3, maxlength: 120, span: 2, placeholder: '一句话，别写推理过程。' },
    { name: 'noteScope', type: 'select', label: '范围', value: 'global', options: scopes },
    { name: 'noteVisibility', type: 'select', label: '可见性', value: 'public', options: [{ value: 'public', label: '公开' }, { value: 'shared', label: '共享' }] },
    { name: 'noteSource', type: 'select', label: '来源', value: 'witnessed', options: SOURCES.map((value) => ({ value, label: value })) },
    { name: 'noteCertainty', type: 'select', label: '把握', value: 'impression', options: [{ value: 'impression', label: '印象' }, { value: 'explicit', label: '明说' }] },
  ];
}

function renderDetail(person) {
  state.selected = person;
  el('peopleDetailTitle').textContent = `人物 · ${person.preferredName || person.alias || person.displayName || person.id}`;
  renderFields(el('peopleDetailForm'), detailFields(person), { columns: 2 });
  msg('peopleDetailMsg', '');
  msg('peopleNoteMsg', '');
  renderNotes(person);
  renderNoteForm(person);
  renderConversations(person);
}

function renderNotes(person) {
  const host = el('peopleNotesTable');
  const rows = (person.notes ?? []).map((note) => [
    esc(note.text),
    `${esc(note.scope)}${note.visibility === 'shared' ? ' · 共享' : ''}`,
    `<span class="tag">${esc(note.shareStatus)}</span>`,
    fmtAt(note.createdAt),
    note.shareStatus === 'pending'
      ? `<button class="btn" type="button" data-note-approve="${esc(note.id)}">通过</button> <button class="btn danger" type="button" data-note-reject="${esc(note.id)}">拒绝</button>`
      : `<button class="btn danger" type="button" data-note-delete="${esc(note.id)}">删除</button>`,
  ]);
  host.innerHTML = dataTableHtml({
    columns: [{ label: '内容' }, { label: '范围', width: 150 }, { label: '状态', width: 90 }, { label: '时间', width: 160 }, { label: '操作', width: 150 }],
    rows,
    empty: '还没有备注。',
    pageSize: 10,
  });
  initDataTables(host);
  host.querySelectorAll('[data-note-approve]').forEach((node) => node.addEventListener('click', () => void reviewNote(node.dataset.noteApprove, true)));
  host.querySelectorAll('[data-note-reject]').forEach((node) => node.addEventListener('click', () => void reviewNote(node.dataset.noteReject, false)));
  host.querySelectorAll('[data-note-delete]').forEach((node) => node.addEventListener('click', () => void deleteNote(node.dataset.noteDelete)));
}

function renderNoteForm(person) {
  renderFields(el('peopleNoteForm'), noteFields(person), { columns: 2 });
}

function renderConversations(person) {
  const host = el('peopleConversations');
  if (!person.conversations?.length) {
    host.innerHTML = '<div class="meta">还没有会话记录。</div>';
    return;
  }
  host.innerHTML = person.conversations.map((conversation) => `
    <div class="people-conversation">
      <span>${esc(conversation.key)}</span>
      <span class="meta">${esc(conversation.status || 'member')} · 最近 ${fmtAt(conversation.lastSeenAt)}</span>
    </div>`).join('');
}

async function openPerson(id, { keepModal = false } = {}) {
  try {
    const data = await api(`/plugin-api/people/person?id=${encodeURIComponent(id)}`);
    if (!data?.ok) throw new Error(data?.error || '人物读取失败');
    renderDetail({
      ...data.person,
      preferred: data.preferred,
      preferences: data.preferences,
      notes: data.notes ?? [],
      conversations: data.conversations ?? [],
    });
    if (!keepModal) openModal(el('peopleDetailModal'));
  } catch (error) {
    await alertBox({ message: error.message, type: 'danger' });
  }
}

async function savePerson() {
  if (!state.selected) return;
  const body = { id: state.selected.id };
  for (const key of ['displayName', 'alias', 'preferredName', 'level']) {
    body[key] = el(key)?.value ?? '';
  }
  try {
    const data = await api('/plugin-api/people/person', 'PATCH', body);
    if (!data?.ok) throw new Error(data?.error || '保存失败');
    msg('peopleDetailMsg', '已保存', 'ok');
    await openPerson(state.selected.id, { keepModal: true });
    await loadPeople();
  } catch (error) {
    msg('peopleDetailMsg', `❌ ${error.message}`, 'err');
  }
}

async function deletePerson() {
  if (!state.selected) return;
  const ok = await confirmBox({ message: `删除 ${state.selected.preferredName || state.selected.id} 及全部备注？`, danger: true, confirmText: '删除' });
  if (!ok) return;
  try {
    const data = await api('/plugin-api/people/person', 'DELETE', { id: state.selected.id });
    if (!data?.ok) throw new Error(data?.error || '删除失败');
    closeModal(el('peopleDetailModal'));
    state.selected = null;
    await Promise.all([loadOverview(), loadPeople()]);
  } catch (error) {
    msg('peopleDetailMsg', `❌ ${error.message}`, 'err');
  }
}

async function addNote() {
  if (!state.selected) return;
  const text = String(el('noteText')?.value ?? '').trim();
  if (!text) { msg('peopleNoteMsg', '内容不能为空', 'err'); return; }
  try {
    const data = await api('/plugin-api/people/note', 'POST', {
      personId: state.selected.id,
      text,
      scope: el('noteScope')?.value || 'global',
      visibility: el('noteVisibility')?.value || 'public',
      source: el('noteSource')?.value || 'witnessed',
      certainty: el('noteCertainty')?.value || 'impression',
      share: false,
    });
    if (!data?.ok) throw new Error(data?.error || '写入失败');
    await openPerson(state.selected.id, { keepModal: true });
    await loadOverview();
  } catch (error) {
    msg('peopleNoteMsg', `❌ ${error.message}`, 'err');
  }
}

async function deleteNote(noteId) {
  if (!state.selected) return;
  const ok = await confirmBox({ message: '删除这条备注？', danger: true, confirmText: '删除' });
  if (!ok) return;
  try {
    const data = await api('/plugin-api/people/note', 'DELETE', { personId: state.selected.id, noteId });
    if (!data?.ok) throw new Error(data?.error || '删除失败');
    await openPerson(state.selected.id, { keepModal: true });
    await loadOverview();
  } catch (error) {
    msg('peopleNoteMsg', `❌ ${error.message}`, 'err');
  }
}

async function reviewNote(noteId, approve) {
  try {
    const data = await api('/plugin-api/people/note/review', 'POST', { noteId, approve });
    if (!data?.ok) throw new Error(data?.error || '审核失败');
    await loadOverview();
    if (state.selected) await openPerson(state.selected.id, { keepModal: true });
    await loadPeople();
  } catch (error) {
    await alertBox({ message: error.message, type: 'danger' });
  }
}

function bindChrome() {
  wireModal(el('peopleDetailModal'));
  el('peopleSave').addEventListener('click', () => void savePerson());
  el('peopleDelete').addEventListener('click', () => void deletePerson());
  el('peopleNoteAdd').addEventListener('click', () => void addNote());
}

async function boot() {
  bindChrome();
  await loadOverview();
  await loadPeople();
}

void boot();
