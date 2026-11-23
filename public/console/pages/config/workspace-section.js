// 全局配置 → 工作区：登记表（/api/workspaces）。
// 这里只改登记，不搬目录：改根只影响之后新建的会话，删除只删清单项。
// 有会话绑定 / 内置工作区时删除按钮直接不可用，免得删完才发现会话无处落脚。
import { api } from '../../js/api.js';
import { renderFields } from '../../components/form/form.js';
import { tableHtml } from '../../components/table/table.js';
import { showConsoleToast, esc } from '../../js/ui.js';

const KIND_LABELS = { shared: '共享目录', project: '项目目录', custom: '自定义目录' };
const KIND_OPTIONS = Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }));

let rows = [];
let defaultId = '';
let editingId = '';

const textValue = (id) => String(document.getElementById(id)?.value ?? '').trim();

function failureText(result, fallback) {
  const errors = Array.isArray(result?.errors) ? result.errors.filter(Boolean) : [];
  if (errors.length) return errors.join('；');
  return result?.error || fallback;
}

function editorFields(item) {
  const shared = (item?.kind ?? 'shared') === 'shared';
  const editing = Boolean(item);
  return [
    {
      type: 'text', name: 'workspaceName', label: '标题', span: 2,
      value: item?.title ?? '', placeholder: '例如：项目仓库',
      hint: '控制台里展示的名字；会话详情的工作区下拉也用这个标题。',
    },
    {
      type: 'select', name: 'workspaceKind', label: '类型',
      value: item?.kind ?? 'shared', options: KIND_OPTIONS, disabled: editing,
      hint: editing ? '类型建好后不能改；要换类型请新建一个工作区。' : '共享目录建在桥接的数据目录下；项目目录与自定义目录都指向本机已有路径。',
    },
    {
      type: 'text', name: 'workspaceRoot', label: '根目录', span: 2,
      value: item?.root ?? '', disabled: shared,
      placeholder: shared ? '共享目录不需要填' : '例如：C:\\Users\\me\\code\\项目',
      hint: shared ? '共享目录由桥接分配根路径，这里不用填。' : '绝对路径，必须已经存在；改根只影响之后新建的会话。',
    },
  ];
}

function rowsHtml() {
  return rows.map((item) => {
    const bound = Number(item.boundSessions) || 0;
    const canDelete = !item.hidden && bound === 0;
    const actions = [
      `<button type="button" class="btn small" data-workspace-edit="${esc(item.id)}">编辑</button>`,
      item.id === defaultId ? '' : `<button type="button" class="btn small" data-workspace-default="${esc(item.id)}">设为默认</button>`,
      canDelete
        ? `<button type="button" class="btn small danger" data-workspace-delete="${esc(item.id)}">删除</button>`
        : `<button type="button" class="btn small danger" disabled title="${item.hidden ? '桥接内置工作区不能删除' : `还有 ${bound} 个会话绑定`}">删除</button>`,
    ].filter(Boolean).join(' ');
    return [
      esc(item.title) + (item.id === defaultId ? ' <span class="tag">默认</span>' : ''),
      `<code>${esc(item.id)}</code>`,
      esc(KIND_LABELS[item.kind] ?? item.kind),
      `<code>${esc(item.root)}</code>`,
      String(bound),
      item.exists ? '存在' : '目录缺失',
      actions,
    ];
  });
}

function renderTable() {
  const host = document.getElementById('workspaceTable');
  if (!host) return;
  if (!rows.length) {
    host.innerHTML = '<p class="meta">还没有登记工作区。</p>';
    return;
  }
  host.innerHTML = tableHtml(
    [
      { label: '标题' }, { label: 'id', width: 140 }, { label: '类型', width: 100 },
      { label: '根目录' }, { label: '会话', width: 70 }, { label: '状态', width: 90 }, { label: '操作', width: 260 },
    ],
    rowsHtml(),
  );
}

function renderEditor() {
  const host = document.getElementById('workspaceFields');
  if (!host) return;
  const item = editingId ? rows.find((row) => row.id === editingId) ?? null : null;
  renderFields(host, editorFields(item), { columns: 2 });
  const heading = document.getElementById('workspaceEditorTitle');
  if (heading) heading.textContent = item ? `编辑工作区「${item.title}」` : '新建工作区';
  const save = document.getElementById('workspaceSave');
  const cancel = document.getElementById('workspaceCancel');
  if (save) save.textContent = editingId ? '保存修改' : '新建';
  if (cancel) cancel.hidden = !editingId;
}

async function loadWorkspaces() {
  try {
    const result = await api('/api/workspaces');
    if (result.ok === false) throw new Error(failureText(result, '读取失败'));
    rows = Array.isArray(result.workspaces) ? result.workspaces : [];
    defaultId = result.default ?? '';
    renderTable();
    renderEditor();
  } catch (error) {
    const host = document.getElementById('workspaceTable');
    if (host) host.innerHTML = `<p class="meta err">读取失败：${esc(error?.message ?? error)}</p>`;
  }
}

async function submitEditor() {
  const title = textValue('workspaceName');
  const kind = textValue('workspaceKind') || 'shared';
  const root = textValue('workspaceRoot');
  if (!title) { showConsoleToast('❌ 工作区要有标题'); return; }
  if (kind !== 'shared' && !root) { showConsoleToast('❌ 项目/自定义工作区要填根目录'); return; }
  try {
    if (editingId) {
      const result = await api(`/api/workspaces/${encodeURIComponent(editingId)}`, 'PATCH', { title, root: kind === 'shared' ? undefined : root });
      if (result.ok === false) throw new Error(failureText(result, '保存失败'));
      showConsoleToast(`✅ 工作区「${title}」已更新`);
    } else {
      const result = await api('/api/workspaces', 'POST', { title, kind, root: kind === 'shared' ? undefined : root });
      if (result.ok === false) throw new Error(failureText(result, '新建失败'));
      showConsoleToast(`✅ 工作区「${title}」已登记`);
      editingId = result.workspace?.id ?? '';
    }
    await loadWorkspaces();
  } catch (error) {
    showConsoleToast(`❌ ${error?.message ?? error}`);
  }
}

async function makeDefault(id) {
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'PATCH', { default: true });
    if (result.ok === false) throw new Error(failureText(result, '设置默认失败'));
    showConsoleToast('✅ 默认工作区已更新');
    await loadWorkspaces();
  } catch (error) {
    showConsoleToast(`❌ ${error?.message ?? error}`);
  }
}

async function removeWorkspace(id) {
  const item = rows.find((row) => row.id === id);
  if (!item) return;
  if (item.boundSessions) { showConsoleToast(`❌ 还有 ${item.boundSessions} 个会话绑在「${item.title}」上`); return; }
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'DELETE');
    if (result.ok === false) {
      const sessions = Array.isArray(result.sessions) ? result.sessions : [];
      throw new Error(sessions.length ? `还有会话绑定：${sessions.join('、')}` : failureText(result, '删除失败'));
    }
    if (editingId === id) editingId = '';
    showConsoleToast(`✅ 已删除工作区「${item.title}」`);
    await loadWorkspaces();
  } catch (error) {
    showConsoleToast(`❌ ${error?.message ?? error}`);
  }
}

export function initWorkspaceSection() {
  const host = document.getElementById('workspacePanel');
  if (!host) return;
  host.innerHTML = `<section class="card span-all">
    <h2>工作区</h2>
    <p class="meta">会话跑在哪个目录由这里登记的工作区决定：共享目录放在桥接的数据目录下，项目目录与自定义目录指向本机已有路径。改登记不搬目录，换根只影响之后新建的会话。</p>
    <div id="workspaceTable"></div>
    <h3 id="workspaceEditorTitle">新建工作区</h3>
    <div id="workspaceFields"></div>
    <p class="detail-actions">
      <button type="button" class="btn" id="workspaceSave">新建</button>
      <button type="button" class="btn small" id="workspaceCancel" hidden>取消编辑</button>
    </p>
  </section>`;

  host.addEventListener('click', (event) => {
    const edit = event.target.closest?.('[data-workspace-edit]');
    if (edit) { editingId = edit.dataset.workspaceEdit; renderEditor(); return; }
    const setDefault = event.target.closest?.('[data-workspace-default]');
    if (setDefault) { void makeDefault(setDefault.dataset.workspaceDefault); return; }
    const remove = event.target.closest?.('[data-workspace-delete]');
    if (remove) { void removeWorkspace(remove.dataset.workspaceDelete); }
  });
  host.querySelector('#workspaceSave')?.addEventListener('click', () => void submitEditor());
  host.querySelector('#workspaceCancel')?.addEventListener('click', () => { editingId = ''; renderEditor(); });
  void loadWorkspaces();
}

export { loadWorkspaces };
