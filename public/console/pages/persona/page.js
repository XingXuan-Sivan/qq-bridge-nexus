// 手动和插件管理的人格卡共用同一套编辑器。
import { tableToolbarHtml } from '../../components/table/table.js';
import { modalHtml, openModal, closeModal, wireModal } from '../../components/modal/modal.js';
import { renderFields } from '../../components/form/form.js';
import { attachTextareaEditor } from '../../components/code-editor/code-editor.js';
import { confirmBox } from '../../components/message-box/message-box.js';
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { onPageRefresh } from '../../js/router.js';
import { cardHtml } from '../../components/card/card.js';
import { tag } from '../../components/tag/tag.js';
import { tileHtml } from '../../components/tile/tile.js';

const model = { items: [], default: null };
let roleQuery = '';
let roleSource = '';
const baseSources = [{ value: '', label: '全部来源' }, { value: 'local', label: '本地' }];
let editing = null; // { mode:'create'|'edit', item }
let editor = null; // { overlay, title, name, note, text, msg, deleteBtn, saveAsBtn, saveBtn }
let codeHandle = null;
let busy = false;

const listEl = () => document.getElementById('roleList');

function refreshSources() {
  const select = document.getElementById('roleSourceFilter');
  if (!select) return;
  const plugins = new Map();
  for (const item of model.items) {
    for (const link of item.sources) plugins.set(link.plugin, link.label || link.plugin);
  }
  const options = [...baseSources];
  for (const [id, label] of [...plugins].sort((a, b) => a[1].localeCompare(b[1], 'zh-Hans-CN'))) {
    const duplicate = options.some(option => option.label === label)
      || [...plugins].some(([other, name]) => id !== other && name === label);
    options.push({ value: 'plugin:' + id, label: duplicate ? label + '（' + id + '）' : label });
  }
  if (!options.some(option => option.value === roleSource)) roleSource = '';
  select.replaceChildren(...options.map(({ label, value }) => new Option(label, value)));
  select.value = roleSource;
}

function visibleItems() {
  const q = roleQuery.trim().toLowerCase();
  return model.items.filter((item) => {
    if (roleSource === 'local' && item.sources.length) return false;
    if (roleSource.startsWith('plugin:') && !item.sources.some(link => 'plugin:' + link.plugin === roleSource)) return false;
    return !q || [item.name, item.excerpt, ...item.sources.map(link => link.label)]
      .some((value) => value?.toLowerCase().includes(q));
  })
    .sort((a, b) => Number(b.name === model.default) - Number(a.name === model.default)
      || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

function actionsHtml(item) {
  const button = (act, text) => `<button class="btn small${act === 'delete' ? ' danger' : ''}" type="button" data-act="${act}" data-uid="${esc(item.uid)}">${text}</button>`;
  return button('edit', '编辑') + (item.name === model.default ? '' : button('default', '设为默认'))
    + (item.syncSource ? button('sync', '同步') : '')
    + button('delete', '删除');
}

function roleCardHtml(item) {
  return tileHtml({
    id: item.uid,
    title: item.name,
    icon: false,
    badges: [
      item.name === model.default && tag('默认', { type: 'success' }),
      item.approved && tag('已确认修订', { title:'支持系统提示词的会话可使用这一版正文' }),
      ...item.sources.map(link => tag(link.label || link.plugin, { type: 'primary', title: '来源 · ' + (link.label || link.plugin) })),
    ],
    description: `${item.chars ?? '—'} 字符 · ${item.excerpt || '正文暂不可用。'}`,
    actions: actionsHtml(item),
    interactive: true,
    className: 'tile--persona',
  });
}

function renderRoleList() {
  const host = listEl();
  if (!host) return;
  const items = visibleItems();
  const hint = document.getElementById('roleListHint');
  const count = roleSource || roleQuery.trim() ? '匹配 ' + items.length + ' / ' + model.items.length : '共 ' + model.items.length;
  if (hint) hint.textContent = count + ' 张 · 当前默认 ' + (model.default || '未设置');
  if (!items.length) {
    host.innerHTML = '<div class="empty-state">没有符合条件的人格卡。</div>';
    return;
  }
  host.innerHTML = items.map(roleCardHtml).join('');
}

async function roleApi(path, method, body) {
  const result = await api(path, method, body);
  if (result.error || result.ok === false) throw new Error(result.error || '人格操作失败');
  return result;
}

async function refresh() {
  try {
    const data = await api('/api/roles?links=1');
    const cards = new Map(data.cards.map((c) => [c.name, c]));
    model.items = data.summaries.map((item) => {
      const card = cards.get(item.name);
      const links = card?.ref ? (data.links ?? []).filter((link) => link.ref === card.ref) : [];
      const sources = [...new Map(links.map(link => [link.plugin, link])).values()];
      return {
        ...item, uid: item.name, ref: card?.ref, revision: card?.revision, approved:card?.approved,
        sources,
        // 多个来源都能筛到此卡，只有来源唯一时才提供同步操作。
        syncSource: links.length === 1 && links[0].sync ? links[0] : null,
      };
    });
    model.default = data.current;
    refreshSources();
    renderRoleList();
  } catch (error) {
    const host = listEl();
    if (host) host.innerHTML = `<div class="empty-state">人格列表加载失败：${esc(error?.message ?? error)}</div>`;
  }
}

// ── 编辑弹窗 ────────────────────────────────────────────────────────────────
function ensureEditor() {
  if (editor) return editor;
  const wrap = document.createElement('div');
  wrap.innerHTML = modalHtml({
    id: 'personaEditor',
    title: '编辑人格',
    wide: true,
    body: '<div class="form-stack" id="personaEditorBody"></div>',
    footer: `
      <span class="status-badge" id="personaEditMsg"></span>
      <span class="grow"></span>
      <button class="btn danger" id="personaDelete" type="button" hidden>删除</button>
      <button class="btn" id="personaCancel" type="button">取消</button>
      <button class="btn primary" id="personaSave" type="button">保存</button>`,
  });
  const overlay = wrap.firstElementChild;
  document.body.appendChild(overlay);
  renderFields(overlay.querySelector('#personaEditorBody'), [
    {
      type: 'text',
      name: 'personaName',
      label: '人格名',
      maxlength: 40,
      required: true,
      hint: '内部人格名：中文 / 字母 / 数字 / 横线，保存后写入 roles/。',
    },
    {
      type: 'custom',
      name: 'personaTextSlot',
      label: '人格提示词',
      className: 'field-block--stacked',
      html: '<textarea class="code-editor-field" id="personaText" rows="16"></textarea>',
      hint: '保存即确认这版正文。执行体支持时可用于系统提示词，其余会话通过消息接收。',
    },
  ], { columns: 1 });
  // 兼容既有测试与外部脚本：保留原来的块级 id（组件用 data-field-wrap 标记外层）。
  const nameBlock = overlay.querySelector('[data-field-wrap="personaName"]');
  nameBlock.id = 'personaNameBlock';
  nameBlock.classList.add('field-block--stacked');
  nameBlock.querySelector('.field-req')?.remove();
  wireModal(overlay, { onClose: () => { editing = null; } });
  const textarea = overlay.querySelector('#personaText');
  codeHandle = attachTextareaEditor(textarea, { language: 'text', height: 'min(46vh, 460px)' });
  editor = {
    overlay,
    title: overlay.querySelector('.modal-head h3'),
    name: overlay.querySelector('#personaName'),
    nameBlock: overlay.querySelector('#personaNameBlock'),
    nameNote: overlay.querySelector('#personaName-hint'),
    text: textarea,
    msg: overlay.querySelector('#personaEditMsg'),
    deleteBtn: overlay.querySelector('#personaDelete'),
    saveBtn: overlay.querySelector('#personaSave'),
  };
  overlay.querySelector('#personaCancel').addEventListener('click', () => closeModal(overlay));
  overlay.querySelector('#personaSave').addEventListener('click', () => { void saveEditor(); });
  overlay.querySelector('#personaDelete').addEventListener('click', () => { void deleteCurrent(); });
  return editor;
}

function setEditorText(text) {
  const value = String(text ?? '');
  editor.text.value = value;
  if (codeHandle?.setValue) codeHandle.setValue(value);
}

async function openEditor(item) {
  ensureEditor();
  editing = { mode: item ? 'edit' : 'create', item: item ?? null };
  editor.title.textContent = item ? '编辑人格' : '新建人格';
  editor.msg.textContent = '';
  editor.msg.className = 'status-badge';
  editor.name.value = item ? item.name : '';
  editor.name.readOnly = false;
  editor.nameBlock.hidden = false;
  editor.deleteBtn.hidden = !item;
  editor.text.readOnly = false;
  codeHandle?.setReadOnly?.(false);
  editor.saveBtn.disabled = false;
  editor.nameNote.textContent = item ? '改名后已分配的会话会跟随更新。' : '支持中文、字母、数字和横线。';
  setEditorText('');
  if (item) {
    try {
      const r = await roleApi('/api/roles/content?name=' + encodeURIComponent(item.name));
      setEditorText(r.content ?? '');
    } catch (error) {
      editor.msg.textContent = `读取失败：${error?.message ?? error}`;
      editor.text.readOnly = true;
      codeHandle?.setReadOnly?.(true);
      editor.saveBtn.disabled = true;
    }
  }
  openModal(editor.overlay);
}

async function saveEditor() {
  if (busy) return;
  const text = String(editor.text.value ?? '').trim();
  if (!text) { editor.msg.textContent = '提示词不能为空'; return; }
  const name = String(editor.name.value ?? '').trim();
  if (!name) { editor.msg.textContent = '请填写人格名'; return; }
  busy = true;
  editor.saveBtn.disabled = true;
  try {
    if (editing.mode === 'create') {
      await roleApi('/api/roles/create', 'POST', { name, content: text });
      showConsoleToast(`已新建人格「${name}」`, 'success');
    } else {
      const item = editing.item;
      let revision = item.revision;
      if (name !== item.name) {
        const result = await roleApi('/api/roles/rename', 'POST', { from: item.name, to: name, revision });
        revision = result.revision;
        Object.assign(item, { name, revision });
      }
      await roleApi('/api/roles/update', 'POST', { name, content: text, revision });
    }
    closeModal(editor.overlay);
    await refresh();
  } catch (error) {
    editor.msg.textContent = String(error?.message ?? error);
  } finally {
    busy = false;
    editor.saveBtn.disabled = false;
  }
}

function confirmDelete(item) {
  const note = item.syncSource ? `与 ${item.syncSource.label} 的自动同步仍开启，下一次同步可能重建此卡。` : '此操作不可撤销。';
  return confirmBox({ message: `确定删除人格「${item.name}」？${note}`, danger: true, confirmText: '删除' });
}

async function deleteCurrent() {
  if (!editing?.item) return;
  const item = editing.item;
  if (!(await confirmDelete(item))) return;
  try {
    await roleApi('/api/roles/delete', 'POST', { name: item.name, revision: item.revision });
    showConsoleToast(`已删除「${item.name}」`, 'success');
    closeModal(editor.overlay);
    await refresh();
  } catch (error) {
    editor.msg.textContent = String(error?.message ?? error);
  }
}

// ── 卡片操作 ────────────────────────────────────────────────────────────────
async function syncCard(item, button) {
  if (!item?.syncSource || button.disabled) return;
  const { plugin, label, changed } = item.syncSource;
  if (changed && !(await confirmBox({
    message: `「${item.name}」有本地修改。用 ${label} 的设定覆盖当前内容？`, confirmText: '同步',
  }))) return;
  button.disabled = true;
  button.textContent = '同步中…';
  try {
    const result = await api(`/plugin-api/${encodeURIComponent(plugin)}/role-sync`, 'POST',
      { ref: item.ref, revision: item.revision });
    if (!result.ok) throw new Error(result.error || '请刷新列表后重试');
    showConsoleToast(result.status === 'current' ? `「${item.name}」已是最新` : `已同步「${item.name}」`, 'success');
  } catch (error) {
    showConsoleToast(`同步失败：${error?.message ?? error}`, 'danger');
  } finally {
    button.disabled = false;
    button.textContent = '同步';
    await refresh();
  }
}

async function setDefault(uid) {
  try {
    const result = await api('/api/config/role-default', 'POST', { value: uid });
    if (result.error) throw new Error(result.error);
    await refresh();
  } catch (error) {
    showConsoleToast(`设置默认人格失败：${error?.message ?? error}`, 'danger');
  }
}

async function deleteCard(uid) {
  const item = model.items.find((entry) => entry.uid === uid);
  if (!item) return;
  if (!(await confirmDelete(item))) return;
  try {
    await roleApi('/api/roles/delete', 'POST', { name: item.name, revision: item.revision });
    showConsoleToast(`已删除「${item.name}」`, 'success');
    await refresh();
  } catch (error) {
    showConsoleToast(`删除失败：${error?.message ?? error}`, 'danger');
  }
}

/** 工具栏统一由表格组件生成（与预设/定时任务页同一套控件与顺序）。 */
function renderToolbar() {
  const host = document.getElementById('roleToolbar');
  if (!host) return;
  host.innerHTML = tableToolbarHtml({
    refresh: true,
    filters: [{ id: 'source', domId: 'roleSourceFilter', label: '按来源筛选', options: baseSources }],
    search: { id: 'roleSearch', placeholder: '搜索人格名或说明…', value: roleQuery },
    meta: '共 0 张',
    metaId: 'roleListHint',
    actions: '<button class="btn primary" id="roleNew" type="button">新建人格</button>',
  });
}

function bind() {
  const root = document.getElementById('roleList');
  root?.addEventListener('keydown', (e) => {
    if (!e.target.matches('.tile[data-tile-id]') || !['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    e.target.click();
  });
  root?.addEventListener('click', (e) => {
    const button = e.target.closest('[data-act]');
    if (button) {
      const uid = button.dataset.uid;
      const item = model.items.find((entry) => entry.uid === uid) ?? null;
      switch (button.dataset.act) {
        case 'edit': void openEditor(item); break;
        case 'default': void setDefault(uid); break;
        case 'sync': void syncCard(item, button); break;
        case 'delete': void deleteCard(uid); break;
        default: break;
      }
      return;
    }
    const tile = e.target.closest('.tile--persona[data-tile-id]');
    if (!tile) return;
    const item = model.items.find((entry) => entry.uid === tile.dataset.tileId) ?? null;
    void openEditor(item);
  });
  const toolbar = document.getElementById('roleToolbar');
  toolbar?.addEventListener('change', (e) => {
    if (!e.target.matches('#roleSourceFilter')) return;
    roleSource = e.target.value;
    renderRoleList();
  });
  toolbar?.addEventListener('input', (e) => {
    if (!e.target.closest('#roleSearch')) return;
    roleQuery = e.target.value;
    renderRoleList();
  });
  toolbar?.addEventListener('click', (e) => {
    if (e.target.closest('#roleNew')) { void openEditor(null); return; }
    if (e.target.closest('[data-table-refresh]')) void refresh();
  });
}

// ── 卡片外壳 ────────────────────────────────────────────────────────────────
// 卡片外壳由 components/card 的 cardHtml 生成，page.html 只留 #personaCards 宿主；
// 人格卡墙（#roleList）与工具栏（#roleToolbar）仍是 body 里的挂载点，由 renderToolbar() 填充。
const PERSONA_CARDS = [
  {
    title: '人格列表',
    body: '<div id="roleToolbar"></div><div id="roleList" class="tile-list">加载中…</div>',
  },
];

function renderCards() {
  const host = document.getElementById('personaCards');
  if (!host) return;
  host.innerHTML = PERSONA_CARDS.map((card) => cardHtml(card)).join('');
}

export function init() {
  // 卡片外壳先长出来：#roleText / #roleToolbar / #roleList 都在卡片 body 里。
  renderCards();
  renderToolbar();
  bind();
  void refresh();
  onPageRefresh('persona', () => { void refresh(); });
}
