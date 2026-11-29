// 会话与审批页：会话映射（平台侧身份 → 执行体会话）与「请求与审批」两块在同一页用标签页切换。
// 审批可以在本页通过或拒绝；提问既能在本页作答，也能在会话里用「答 #N」回答。
//
// 页面目录约定（docs/PLUGIN_ROADMAP.md §8.7）：page.js 导出 init()，路由器在片段注入后调用。
// 数据来源只有两个接口：/api/sessions（会话清单，已含平台/模式/人格/未读/最近唤醒）与 /api/pending。
// 会话 key 形如 `qq:group:123`、`qq:private:456`：平台前缀用于筛选，页面不假设只有一个平台。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { closeModal, modalHtml, openModal, wireModal } from '../../components/modal/modal.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { initTabs } from '../../components/tabs/tabs.js';
import { tag } from '../../components/tag/tag.js';
import { collapseHtml } from '../../components/collapse/collapse.js';
import { bindCounters, bindSwitches, getSwitch, renderFields, setSwitch, statusBadge } from '../../components/form/form.js';
// 确认框统一用控制台自己的 message-box：原生 confirm 无法换文案样式，也会被浏览器拦。
import { confirmBox } from '../../components/message-box/message-box.js';
import { getCurrentPage, onPageRefresh } from '../../js/router.js';
import { SESSIONS_FIELDS } from './fields.js';
import { requestSettingsFields } from './request-fields.js';
import { cardHtml } from '../../components/card/card.js';
// 平台名、会话类型与上限都从运行期元数据读（B7）：这里是唯一一处「页面认识平台」的地方，
// 而且认识的方式是查表，不是写死 qq。
import {
  activeAgentPlatformId,
  conversationTypeLabel,
  conversationTypeTone,
  listPlatforms,
  loadModelCatalog,
  platformFilterOptions,
  platformLabel,
} from '../../js/registry.js';

const MODE_LABEL = {
  chat: '聊天模式',
  reserved: '一代仿真',
  reserved2: '二代仿真',
};

let activeTab = 'sessions';
let tabs = null;
let sessionsCache = [];
let renameTarget = null;
let workspacesCache = [];
let workspaceDefaultId = '';
let workspaceEditId = '';

function platformOf(entry) {
  return String(entry.key || '').split(':')[0] || 'unknown';
}

function kindPill(entry) {
  const tone = conversationTypeTone(entry.kind);
  const cls = tone ? `tag ${tone}` : 'tag';
  return `<span class="${cls}">${esc(conversationTypeLabel(entry.kind))}</span>`;
}

function modeCell(entry) {
  if (!entry.mode) return '<span class="meta">—</span>';
  return esc(MODE_LABEL[entry.mode] || entry.mode);
}

function personaCell(entry) {
  const p = entry.persona || {};
  if (!p.source || p.source === 'none') return '<span class="meta">未挂卡</span>';
  const name = p.name ? esc(p.name) : '<span class="meta">（未命名）</span>';
  const source = p.source === 'provider' ? '<span class="tag tag--primary">provider</span>' : '<span class="tag">全局卡</span>';
  const stale = p.stale ? '<span class="tag tag--danger">缓存</span>' : '';
  return `<div class="persona-name">${name}</div><div class="session-tags">${source}${stale}</div>`;
}

function whenText(ts) {
  const value = Number(ts) || 0;
  if (!value) return '';
  const d = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function whenCell(ts) {
  if (!ts) return '<span class="meta">—</span>';
  return esc(whenText(ts));
}

function accessPill(value) {
  return value === 'allow'
    ? '<span class="tag tag--success">允许</span>'
    : '<span class="tag tag--danger">拒绝</span>';
}

function accessCell(entry) {
  const access = entry.access || {};
  return `<span class="meta">被动</span> ${accessPill(access.passive)}`
    + ` <span class="meta">主动</span> ${accessPill(access.proactive)}`;
}

function nameCell(entry) {
  const ownerTag = entry.owner ? ' <span class="tag tag--danger">管理员</span>' : '';
  const platform = platformOf(entry);
  const platformTag = `<span class="tag" title="${esc(platform)}">${esc(platformLabel(platform))}</span>`;
  const name = `<strong>${esc(entry.displayName || entry.key)}</strong>`;
  const keyLine = entry.displayName ? `<span class="meta">${esc(entry.key)}</span>` : '';
  return `<div class="session-name">${name}</div>`
    + `<div class="session-tags">${keyLine}${platformTag}${kindPill(entry)}${ownerTag}</div>`;
}

/** 健康度：列表行与详情头部共用一份映射（在线 / 缺失 / 未知），还没有会话就写「未建」。 */
function agentHealthTag(health, sessionId) {
  if (!sessionId) return '<span class="tag">未建</span>';
  const status = health?.status || 'unknown';
  const label = { online: '在线', missing: '缺失', unknown: '未知' }[status] || status;
  return `<span class="${status === 'online' ? 'tag tag--success' : status === 'missing' ? 'tag tag--danger' : 'tag'}">${esc(label)}</span>`;
}


// 平台下拉：登记过的平台 + 会话里出现过的（加载前的降级），名字用平台自己的 label。
// 筛选本身交给 dataTableHtml 的 filters。
function platformOptions() {
  return platformFilterOptions(sessionsCache.map(platformOf));
}

// 类型下拉同理：平台声明的会话类型 ∪ 会话里出现的类型。
// 插件平台声明了 channel / thread，这里就会自动多出「仅频道 / 仅帖子」。
function kindFilterOptions() {
  const types = new Set();
  for (const platform of listPlatforms()) {
    for (const type of platform.conversationTypes ?? []) types.add(String(type).toLowerCase());
  }
  for (const entry of sessionsCache) if (entry.kind) types.add(String(entry.kind).toLowerCase());
  return [
    { value: 'all', label: '全部类型' },
    ...[...types].sort().map((type) => ({ value: type, label: `仅${conversationTypeLabel(type)}` })),
  ];
}

// ── 全局准入：两态单源名单 ──────────────────────────────────────────────────
// 白名单 = 默认拒绝 + 名单内允许；黑名单 = 默认允许 + 名单内拒绝。会话详情的开关
// 改的也是同一份名单，所以这里不再维护第二套「全局/局部」配置。
const ACCESS_AXES = [['passive', '被动行为'], ['proactive', '主动行为']];
const ACCESS_MODE_LABEL = { allow: '白名单', deny: '黑名单' };
let accessDraft = null;   // { passive:{mode,entries}, proactive:{mode,entries} }
let accessSaved = null;   // 上次保存的快照，用来提示“模式已改”

function accessModeLabel(mode) {
  return ACCESS_MODE_LABEL[mode] || '白名单';
}

function accessSwitch(axis) {
  return document.getElementById(axis === 'passive' ? 'accessPassiveMode' : 'accessProactiveMode');
}

function accessTextarea(axis) {
  return document.getElementById(axis === 'passive' ? 'accessPassiveEntries' : 'accessProactiveEntries');
}

function accessLines(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

// 粗校验：`<平台>[@账号]:<类型>:<id>` 或旧形态 `<类型>:<id>`。
// 具体合法性（这个平台有没有这种会话、id 字符集）由后端 resolveAccessEntries 判定 ——
// 它读的是平台声明的会话类型。前端不再写死 qq / group / private 与「必须是正整数」，
// 否则插件新增的平台连填都填不进去。
const ACCESS_KEY_RE = /^(?:[a-z][a-z0-9-]{0,15}(?:@[a-z0-9][a-z0-9._-]{0,31})?:)?[a-z][a-z0-9_-]{0,23}:[^\s:]+$/;

function accessInvalidLines(lines) {
  return lines.filter((line) => !ACCESS_KEY_RE.test(line));
}

/** 从表单读回草稿；mode 用开关的 aria-checked，开=白名单，关=黑名单。 */
function readAccessDraft() {
  const draft = {};
  for (const [axis] of ACCESS_AXES) {
    const sw = accessSwitch(axis);
    const area = accessTextarea(axis);
    draft[axis] = {
      mode: sw && getSwitch(sw) ? 'allow' : 'deny',
      entries: accessLines(area?.value),
    };
  }
  accessDraft = draft;
  return draft;
}

function renderAccessSummary() {
  if (!accessDraft) return;
  const summary = document.getElementById('globalAccessSummary');
  const warning = document.getElementById('accessWarning');
  const invalid = ACCESS_AXES.flatMap(([axis, label]) => accessInvalidLines(accessDraft[axis].entries).map((line) => `${label}：${line}`));
  const notes = [];
  const empty = [];
  for (const [axis, label] of ACCESS_AXES) {
    const cfg = accessDraft[axis];
    if (!cfg.entries.length) {
      empty.push(cfg.mode === 'allow' ? `${label}白名单为空：全部拒绝` : `${label}黑名单为空：全部允许`);
    }
    if (accessSaved && accessSaved[axis]?.mode !== cfg.mode) {
      notes.push(`${label}从「${accessModeLabel(accessSaved[axis]?.mode)}」切到「${accessModeLabel(cfg.mode)}」，保存会翻转所有会话的生效结果`);
    }
  }
  if (summary) {
    summary.textContent = ACCESS_AXES
      .map(([axis, label]) => `${label} ${accessModeLabel(accessDraft[axis].mode)} · ${accessDraft[axis].entries.length} 个`)
      .join(' ｜ ');
  }
  if (warning) {
    const messages = [...invalid.map((line) => `不是合法会话：${line}`), ...empty, ...notes];
    warning.hidden = messages.length === 0;
    warning.textContent = messages.join('；');
  }
}

function fillAccessForm() {
  if (!accessDraft) return;
  for (const [axis] of ACCESS_AXES) {
    const sw = accessSwitch(axis);
    if (sw) setSwitch(sw, accessDraft[axis].mode !== 'deny');
    const area = accessTextarea(axis);
    if (area) area.value = accessDraft[axis].entries.join('\n');
  }
  renderAccessSummary();
}

function applyAccessPayload(data) {
  const access = data?.access || {};
  accessDraft = {
    passive: { mode: access.passive?.mode === 'deny' ? 'deny' : 'allow', entries: Array.isArray(access.passive?.entries) ? access.passive.entries.slice() : [] },
    proactive: { mode: access.proactive?.mode === 'deny' ? 'deny' : 'allow', entries: Array.isArray(access.proactive?.entries) ? access.proactive.entries.slice() : [] },
  };
  accessSaved = JSON.parse(JSON.stringify(accessDraft));
  fillAccessForm();
}

export async function refreshGlobalAccess() {
  if (!document.getElementById('accessPassiveMode')) return;
  const msg = document.getElementById('accessMsg');
  try {
    const r = await api('/api/access');
    if (!r?.ok) throw new Error(r?.error || '读取失败');
    applyAccessPayload(r);
    if (msg) msg.textContent = '';
  } catch (error) {
    if (msg) msg.textContent = `读取失败：${String(error?.message ?? error)}`;
  }
}

function accessBody() {
  const draft = readAccessDraft();
  if (!draft) return null;
  return {
    passive: { mode: draft.passive.mode, entries: draft.passive.entries },
    proactive: { mode: draft.proactive.mode, entries: draft.proactive.entries },
  };
}

async function pushGlobalAccess(body) {
  if (!body) return { ok: false, message: '表单还没渲染' };
  const invalid = ACCESS_AXES.flatMap(([axis]) => accessInvalidLines(body[axis].entries));
  if (invalid.length) return { ok: false, message: `有 ${invalid.length} 行不是合法会话` };
  try {
    let r = await api('/api/access', 'PATCH', body);
    if (!r?.ok && r?.requiresConfirm) {
      const ok = await confirmBox({
        message: r.error || `切换名单模式会翻转所有会话的生效结果（影响 ${r.affected} 个会话），确定保存？`,
        confirmText: '仍然保存',
      });
      if (!ok) return { ok: true, skipped: true, message: '已取消保存' };
      r = await api('/api/access', 'PATCH', { ...body, confirmFlip: true });
    }
    if (!r?.ok) return { ok: false, message: String(r?.error || '保存失败') };
    applyAccessPayload(r);
    const affected = Number(r.affected);
    return { ok: true, message: affected > 0 ? `已保存，影响 ${affected} 个会话` : '已保存，立即生效' };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  }
}

/** 全局准入也走配置页的页面级保存条：read 读当前草稿，save 提交 PATCH /api/access。 */
export const globalAccessSection = {
  id: 'access',
  label: '全局准入',
  read: accessBody,
  save: (value) => pushGlobalAccess(value || accessBody()),
};

export async function saveGlobalAccess(msgId = 'accessMsg') {
  const msg = msgId ? document.getElementById(msgId) : null;
  const done = (text) => {
    if (msg) msg.textContent = text;
    showConsoleToast(text);
  };
  const result = await pushGlobalAccess(accessBody());
  if (result.message) done(result.message);
  return result;
}

function renderSessions() {
  const box = document.getElementById('sessionList');
  if (!box) return;
  const platforms = platformOptions();
  const rows = sessionsCache.map((entry) => {
    const unread = entry.unread ? `<span class="tag tag--danger">${entry.unread}</span>` : '<span class="meta">0</span>';
    // 显示名的唯一写口：对端标题与档案 displayName 由这个弹窗一起写。
    const rename = entry.sessionId
      ? `<button type="button" class="btn small" data-rename-key="${esc(entry.key)}">重命名</button>`
      : '<button type="button" class="btn small" disabled title="还没有执行体会话，下一条消息到达后再改">重命名</button>';
    const delProfile = entry.hasProfile
      ? ` <button type="button" class="btn small danger" data-drop-key="${esc(entry.key)}">删档案</button>`
      : '';
    return {
      cells: [
        nameCell(entry),
        modeCell(entry),
        accessCell(entry),
        personaCell(entry),
        agentHealthTag(entry.health, entry.sessionId),
        unread,
        whenCell(entry.lastWakeAt),
        `<div class="row-actions"><button type="button" class="btn small" data-manage-key="${esc(entry.key)}">管理</button>${rename}${delProfile}</div>`,
      ],
      attrs: { 'data-filter-platform': platformOf(entry), 'data-filter-kind': entry.kind || '' },
    };
  });
  box.innerHTML = dataTableHtml({
    columns: [
      { label: '会话', width: '250px' },
      { label: '模式', width: '110px' },
      { label: '准入（被动 / 主动）', width: '180px' },
      { label: '人格', width: '160px' },
      { label: '状态', width: '80px' },
      { label: '未读', width: '60px' },
      { label: '最近唤醒', width: '95px' },
      { label: '操作', width: '210px' },
    ],
    rows,
    pageSize: 20,
    search: { placeholder: '搜索会话、模式或人格…' },
    refresh: true,
    filters: [
      {
        id: 'platform',
        label: '平台',
        options: platforms,
      },
      {
        id: 'kind',
        label: '类型',
        options: kindFilterOptions(),
      },
    ],
    actions: '<button class="btn small danger" type="button" id="sessionsClearAll">清空所有会话</button>',
    empty: '还没有会话：全局准入名单里的群或好友发来消息、或被唤醒后，会话会显示在这里。',
  });
  initDataTables(box, { onRefresh: refreshSessions });

  const clearButton = box.querySelector('#sessionsClearAll');
  clearButton?.addEventListener('click', async () => {
    const confirmed = await confirmBox({
      title: '清空所有会话',
      message: '将归档全部会话、清除所有上下文映射、清空活动日志。此操作不可撤销。',
      confirmText: '清空',
      danger: true,
    });
    if (!confirmed) return;
    clearButton.disabled = true;
    try {
      const r = await api('/api/sessions/reset-all', 'POST', {});
      if (!r?.ok) throw new Error(r?.error || '清空失败');
      showConsoleToast(`已归档 ${r.archivedCount} 个会话，会话映射已清空`);
      await refreshSessions();
    } catch (error) {
      showConsoleToast(`清空失败：${String(error?.message ?? error)}`);
    } finally {
      clearButton.disabled = false;
    }
  });

  box.querySelectorAll('[data-manage-key]').forEach((btn) => btn.addEventListener('click', () => {
    openDetail(btn.dataset.manageKey);
  }));
  box.querySelectorAll('[data-rename-key]').forEach((btn) => btn.addEventListener('click', () => {
    openRename(btn.dataset.renameKey);
  }));
  box.querySelectorAll('[data-drop-key]').forEach((btn) => btn.addEventListener('click', () => {
    void dropProfile(btn.dataset.dropKey);
  }));
}

async function dropProfile(key) {
  const confirmed = await confirmBox({
    title: '删除会话档案',
    message: `删除 ${key} 的会话档案？执行体上的会话绑定会一起退役（执行体里的会话本身保留），下一条消息按默认档案重建；人格文件与记忆不动。`,
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(key)}/profile`, 'DELETE');
    if (!r?.ok) throw new Error(r?.error || '删除失败');
    showConsoleToast('会话档案已删除');
    await refreshSessions();
  } catch (error) {
    showConsoleToast(`删除失败：${error?.message ?? error}`);
  }
}

// ── 工作区 ──────────────────────────────────────────────────────────────────
// 登记表只改「会话的默认目录」：删登记不删目录，换根只影响之后新建的会话。
// 内置工作区（黑话学习、表情整理）与仍被会话绑定的条目不能删，按钮直接不可用。
const WORKSPACE_KIND_LABELS = { shared: '共享目录', project: '项目目录', custom: '自定义目录' };
const WORKSPACE_KIND_OPTIONS = Object.entries(WORKSPACE_KIND_LABELS).map(([value, label]) => ({ value, label }));

function failureText(result, fallback) {
  const errors = Array.isArray(result?.errors) ? result.errors.filter(Boolean) : [];
  if (errors.length) return errors.join('；');
  return result?.error || fallback;
}

function workspaceEditorFields(item) {
  const editing = Boolean(item);
  const shared = (item?.kind ?? 'shared') === 'shared';
  return [
    {
      type: 'text', name: 'workspaceName', label: '标题', span: 2,
      value: item?.title ?? '', placeholder: '例如：项目仓库',
      hint: '控制台里展示的名字；会话详情的工作区下拉也用这个标题。',
    },
    {
      type: 'select', name: 'workspaceKind', label: '类型', span: 2,
      value: item?.kind ?? 'shared', options: WORKSPACE_KIND_OPTIONS, disabled: editing,
      hint: editing
        ? '类型建好后不能改；要换类型请新建一个工作区。'
        : '共享目录建在桥接的数据目录下；项目目录与自定义目录都指向本机已有路径。',
    },
    {
      type: 'text', name: 'workspaceRoot', label: '根目录', span: 2,
      value: item?.root ?? '', disabled: shared,
      placeholder: shared ? '共享目录不需要填' : '例如：C:\\Users\\me\\code\\项目',
      hint: shared ? '共享目录由桥接分配根路径，这里不用填。' : '绝对路径，必须已经存在；改根只影响之后新建的会话。',
    },
  ];
}

function renderWorkspaces() {
  const box = document.getElementById('workspaceList');
  if (!box) return;
  const rows = workspacesCache.map((item) => {
    const bound = Number(item.boundSessions) || 0;
    const canDelete = !item.hidden && bound === 0;
    const actions = [
      `<button type="button" class="btn small" data-workspace-edit="${esc(item.id)}">编辑</button>`,
      item.id === workspaceDefaultId ? '' : `<button type="button" class="btn small" data-workspace-default="${esc(item.id)}">设为默认</button>`,
      canDelete
        ? `<button type="button" class="btn small danger" data-workspace-delete="${esc(item.id)}">删除</button>`
        : `<button type="button" class="btn small danger" disabled title="${item.hidden ? '桥接内置工作区不能删除' : `还有 ${bound} 个会话绑定`}">删除</button>`,
    ].filter(Boolean).join(' ');
    const title = `${esc(item.title)}${item.id === workspaceDefaultId ? ' ' + tag('默认') : ''}`;
    const status = item.exists
      ? statusBadge({ text: '目录存在', tone: 'ok' })
      : statusBadge({ text: '目录缺失', tone: 'err' });
    return [
      title,
      `<code>${esc(item.id)}</code>`,
      esc(WORKSPACE_KIND_LABELS[item.kind] ?? item.kind),
      `<code class="table-path" title="${esc(item.root)}">${esc(item.root)}</code>`,
      String(bound),
      status,
      actions,
    ];
  });
  box.innerHTML = dataTableHtml({
    columns: [
      { label: '标题', width: '200px' }, { label: 'id', width: '130px' }, { label: '类型', width: '96px' },
      { label: '根目录' }, { label: '会话', width: '64px' }, { label: '状态', width: '104px' },
      { label: '操作', width: '240px' },
    ],
    rows,
    pageSize: 20,
    refresh: true,
    actions: '<button class="btn primary small" type="button" id="workspaceNew">新建工作区</button>',
    empty: '还没有登记工作区。',
  });
  initDataTables(box, { onRefresh: refreshWorkspaces });
  // 表格会整体重绘，监听挂在容器上才不会被换掉。
  box.onclick = (event) => {
    const target = event.target.closest?.('button');
    if (!target) return;
    if (target.id === 'workspaceNew') { openWorkspaceEditor(''); return; }
    if (target.dataset.workspaceEdit) { openWorkspaceEditor(target.dataset.workspaceEdit); return; }
    if (target.dataset.workspaceDefault) { void makeWorkspaceDefault(target.dataset.workspaceDefault); return; }
    if (target.dataset.workspaceDelete) { void removeWorkspace(target.dataset.workspaceDelete); }
  };
}

async function refreshWorkspaces() {
  try {
    const result = await api('/api/workspaces');
    if (result.ok === false) throw new Error(failureText(result, '读取失败'));
    workspacesCache = Array.isArray(result.workspaces) ? result.workspaces : [];
    workspaceDefaultId = result.default ?? '';
    tabs?.setCount('workspaces', workspacesCache.length);
    renderWorkspaces();
  } catch (error) {
    const box = document.getElementById('workspaceList');
    if (box) box.innerHTML = `<div class="empty-state"><strong>读取工作区失败</strong><p>${esc(String(error?.message ?? error))}</p></div>`;
  }
}

function openWorkspaceEditor(id) {
  workspaceEditId = id || '';
  const item = workspaceEditId ? workspacesCache.find((row) => row.id === workspaceEditId) ?? null : null;
  const overlay = document.getElementById('workspaceEditOverlay');
  const host = overlay?.querySelector('[data-sessions-fields="workspaceEdit"]');
  if (!overlay || !host) return;
  renderFields(host, workspaceEditorFields(item), { columns: 2 });
  bindCounters(host);
  // 根目录只在项目/自定义类型下可填：换类型时跟着解锁，否则用户改完类型仍写不进路径。
  const kindSelect = document.getElementById('workspaceKind');
  const rootInput = document.getElementById('workspaceRoot');
  const syncRoot = () => {
    if (rootInput) rootInput.disabled = String(kindSelect?.value ?? 'shared') === 'shared';
  };
  kindSelect?.addEventListener('change', syncRoot);
  syncRoot();
  document.getElementById('workspaceName')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void saveWorkspace(); }
  });
  const title = document.getElementById('workspaceEditTitle');
  if (title) title.textContent = item ? `编辑工作区「${item.title}」` : '新建工作区';
  const who = document.getElementById('workspaceEditWho');
  if (who) who.textContent = item ? `${item.id} · ${item.root}` : '登记一个会话可用的目录。';
  const msg = document.getElementById('workspaceEditMsg');
  if (msg) msg.textContent = '';
  openModal(overlay);
  document.getElementById('workspaceName')?.focus();
}

async function saveWorkspace() {
  const title = String(document.getElementById('workspaceName')?.value ?? '').trim();
  const kind = String(document.getElementById('workspaceKind')?.value ?? '').trim() || 'shared';
  const root = String(document.getElementById('workspaceRoot')?.value ?? '').trim();
  const msg = document.getElementById('workspaceEditMsg');
  const save = document.getElementById('workspaceEditSave');
  if (!title) { if (msg) msg.textContent = '标题不能为空'; return; }
  if (kind !== 'shared' && !root) { if (msg) msg.textContent = '项目目录与自定义目录要填根目录'; return; }
  if (save) save.disabled = true;
  try {
    const body = { title, kind, root: kind === 'shared' ? undefined : root };
    const result = workspaceEditId
      ? await api(`/api/workspaces/${encodeURIComponent(workspaceEditId)}`, 'PATCH', body)
      : await api('/api/workspaces', 'POST', body);
    if (result.ok === false) throw new Error(failureText(result, '保存失败'));
    closeModal(document.getElementById('workspaceEditOverlay'));
    showConsoleToast(workspaceEditId ? `工作区「${title}」已更新` : `工作区「${title}」已登记`, 'success');
    await refreshWorkspaces();
  } catch (error) {
    if (msg) msg.textContent = String(error?.message ?? error);
  } finally {
    if (save) save.disabled = false;
  }
}

async function makeWorkspaceDefault(id) {
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'PATCH', { default: true });
    if (result.ok === false) throw new Error(failureText(result, '设置默认失败'));
    showConsoleToast('默认工作区已更新', 'success');
    await refreshWorkspaces();
  } catch (error) {
    showConsoleToast(`设置默认失败：${String(error?.message ?? error)}`);
  }
}

async function removeWorkspace(id) {
  const item = workspacesCache.find((row) => row.id === id);
  if (!item) return;
  const confirmed = await confirmBox({
    title: '删除工作区登记',
    message: `删除工作区「${item.title}」的登记？目录本身不会被删除。`,
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'DELETE');
    if (result.ok === false) throw new Error(failureText(result, '删除失败'));
    if (workspaceEditId === id) workspaceEditId = '';
    showConsoleToast(`已删除工作区「${item.title}」`, 'success');
    await refreshWorkspaces();
  } catch (error) {
    showConsoleToast(`删除失败：${String(error?.message ?? error)}`);
  }
}

async function refreshSessions() {
  try {
    const s = await api('/api/sessions');
    sessionsCache = Array.isArray(s.sessions) ? s.sessions : [];
    const metric = document.getElementById('metricSessions');
    if (metric) metric.textContent = sessionsCache.length;
    tabs?.setCount('sessions', sessionsCache.length);
    renderSessions();
  } catch (error) {
    const box = document.getElementById('sessionList');
    if (box) box.innerHTML = `<div class="empty-state"><strong>读取会话失败</strong><p>${esc(String(error?.message ?? error))}</p></div>`;
  }
}

// ── 请求表 ──────────────────────────────────────────────────────────────────
// 挂起与已处理是两份数据（/api/pending、/api/requests），在页面上合成一张表：
// 挂起在前、已处理按时间倒序。列与文案只在这里定义一次，别让两边各写一套渲染。
const DECIDED_STATE_TEXT = { allowed: '已通过', denied: '已拒绝', expired: '已忽略', cancelled: '已作废', outdated: '会话已失效' };
const DECIDED_STATE_TONE = { allowed: 'ok', denied: 'err', expired: 'ok', cancelled: '', outdated: 'err' };

// 类型标签由后端类型表给（不在这里写死中文），页内缓存一份供历史行复用。
let requestTypeLabels = new Map();
let pendingOnly = false;
let requestSettingsOverlay = null;
let answerOverlay = null;
let answerTarget = null;

/** 应答者列：谁答的、在哪儿答的。超时与执行体没有地址，只写来源。 */
function settledByText(entry) {
  const by = entry.settledBy?.by;
  if (!by) return '—';
  if (by.kind === 'timeout') return '超时';
  if (by.kind === 'system') return '系统';
  if (by.kind === 'execution-body') return '执行体';
  const who = String(by.name || by.address || '').trim() || (by.kind === 'console' ? '控制台' : '未知');
  return by.address && by.address !== who ? `${who}（${by.address}）` : who;
}

/** 详情列：系统请求看 title/detail，agent 审批看标题 + 理由/参数详情。全文交给 title 提示。 */
function approvalDetailText(entry) {
  const head = entry.title || entry.toolName || '';
  const body = entry.type === 'system-request'
    ? (entry.detail || '')
    : (entry.reason || entry.displayReason || entry.detail || '');
  if (head && body) return `${head}：${body}`;
  if (head) return `${head}：（执行体没有提供说明）`;
  return body || '（没有可展示的详情）';
}

/**
 * 提问的详情：多问只写「N 问 + 第一问」，已答几问也在这里说清楚。
 * 全文（含每个问题）交给 title 提示，不把整段问题塞进单元格。
 */
function questionDetailText(entry) {
  const questions = Array.isArray(entry.questions) ? entry.questions : [];
  if (!questions.length) return '（这条提问没有内容）';
  const answered = Array.isArray(entry.answers) ? entry.answers.length : 0;
  const head = questions.length > 1
    ? `${questions.length} 问：${String(questions[0]?.question ?? '')} 等`
    : String(questions[0]?.question ?? '');
  return answered ? `${head}（已答 ${answered}/${questions.length}）` : head;
}

function typeLabelOf(type) {
  return requestTypeLabels.get(type) ?? String(type || '请求');
}

function typeToneOf(type) {
  return type === 'system-request' ? 'primary' : (type === 'question' ? 'primary' : 'danger');
}

function pendingRowOf(x) {
  const isQuestion = x.kind === 'question';
  return {
    kind: isQuestion ? 'question' : 'approval',
    // 提问与审批共用一个编号空间，所以都用后端给的 approvalId。
    id: String(x.approvalId ?? ''),
    key: x.key || '',
    typeLabel: typeLabelOf(x.type),
    typeTone: typeToneOf(x.type),
    detail: isQuestion ? questionDetailText(x) : approvalDetailText(x),
    stateText: '待处理',
    stateTone: 'warn',
    byText: '—',
    decided: false,
    questions: Array.isArray(x.questions) ? x.questions : [],
    answers: Array.isArray(x.answers) ? x.answers : [],
    numbering: Array.isArray(x.numbering) ? x.numbering : [],
  };
}

function historyRowOf(entry) {
  const isQuestion = entry.type === 'question';
  const answered = Array.isArray(entry.answers) ? entry.answers.length : 0;
  return {
    kind: isQuestion ? 'question' : 'approval',
    id: String(entry.id ?? ''),
    key: entry.key || '',
    typeLabel: typeLabelOf(entry.type),
    typeTone: typeToneOf(entry.type),
    detail: isQuestion ? questionDetailText(entry) : approvalDetailText(entry),
    stateText: DECIDED_STATE_TEXT[entry.state] ?? String(entry.state ?? ''),
    stateTone: DECIDED_STATE_TONE[entry.state] ?? '',
    byText: isQuestion && answered ? `${settledByText(entry)}（答 ${answered} 问）` : settledByText(entry),
    decided: true,
    questions: [],
    answers: [],
    numbering: [],
  };
}

function renderPending(pendingRows, historyRows) {
  const box = document.getElementById('pendingList');
  if (!box) return;
  const all = [...pendingRows, ...historyRows];
  const rows = (pendingOnly ? all.filter((row) => !row.decided) : all).map((row) => {
    const id = row.id ? `#${esc(row.id)}` : '<span class="meta">—</span>';
    const detail = row.detail
      ? `<span class="cell-clamp" title="${esc(row.detail)}">${esc(row.detail)}</span>`
      : '<span class="meta">—</span>';
    const status = statusBadge({ text: row.stateText, tone: row.stateTone });
    const actions = row.decided
      ? '<span class="meta">已结束</span>'
      : row.kind === 'question'
        ? `<button type="button" class="btn primary small" data-answer="${esc(row.id)}">作答</button>`
        : `<button type="button" class="btn primary small" data-approve="${esc(row.id)}">通过</button>
           <button type="button" class="btn danger small" data-deny="${esc(row.id)}">拒绝</button>`;
    return [id, tag(row.typeLabel, { type: row.typeTone }), `<strong>${esc(row.key || '—')}</strong>`, detail, status, esc(row.byText), actions];
  });
  box.innerHTML = dataTableHtml({
    columns: [
      { label: '编号', width: '72px' }, { label: '类型', width: '96px' }, { label: '会话', width: '220px' },
      { label: '详情' }, { label: '状态', width: '108px' }, { label: '应答者', width: '180px' }, { label: '操作', width: '132px' },
    ],
    rows,
    pageSize: 20,
    refresh: true,
    actions: '<button type="button" class="btn small" id="requestSettings">请求设置</button>'
      + `<button type="button" class="btn small" id="requestFilter">${pendingOnly ? '显示已处理' : '只看待处理'}</button>`
      + '<button type="button" class="btn small danger" id="requestClear">清空所有记录</button>',
    empty: '当前没有待处理的请求。',
  });
  initDataTables(box, { onRefresh: refreshPending });
  // 表格整体重绘，监听挂在容器上才不会被换掉。
  box.onclick = (event) => {
    if (event.target.closest('#requestSettings')) { void openRequestSettings(); return; }
    if (event.target.closest('#requestFilter')) { pendingOnly = !pendingOnly; void refreshPending(); return; }
    if (event.target.closest('#requestClear')) { void clearRequestRecords(); return; }
    const answer = event.target.closest('[data-answer]');
    if (answer) {
      const row = [...pendingRows].find((item) => item.id === answer.dataset.answer);
      if (row) void openAnswerModal(row);
      return;
    }
    const approve = event.target.closest('[data-approve]');
    const deny = event.target.closest('[data-deny]');
    const btn = approve ?? deny;
    if (!btn) return;
    void decideApproval(Number(btn.dataset.approve ?? btn.dataset.deny), approve ? 'allow' : 'deny', btn);
  };
}

async function decideApproval(id, decision, button) {
  if (button) button.disabled = true;
  try {
    const r = await api(`/api/requests/${id}/decide`, 'POST', { decision });
    if (r.ok) showConsoleToast(decision === 'allow' ? `已通过审批 #${id}` : `已拒绝审批 #${id}`, 'success');
    else showConsoleToast(r.error === 'already-settled' ? `请求 #${id} 已处理` : `请求 #${id} 未生效：${r.error ?? '未知原因'}`, 'error');
  } catch (error) {
    showConsoleToast(`请求 #${id} 提交失败：${String(error?.message ?? error)}`, 'error');
  } finally {
    if (button) button.disabled = false;
    void refreshPending();
  }
}

// 作答弹窗：每问一组单选（序号用后端给的 numbering，别在前端另算一套），
// 下面留一个输入框——自己写的文字优先于点选的序号（与 QQ 里直接写文字一致）。
function ensureAnswerModal() {
  if (answerOverlay) return answerOverlay;
  const host = document.createElement('div');
  host.innerHTML = modalHtml({
    id: 'requestAnswerModal',
    title: '作答',
    body: '<div id="requestAnswerBody"></div>'
      + '<div class="meta u-mt-8">点序号，或在问题下面写自己的回答；写了文字就以文字为准。</div>',
    footer: '<button class="btn" type="button" data-modal-close>取消</button>'
      + '<button class="btn primary" type="button" id="requestAnswerSave">提交</button>',
  });
  answerOverlay = host.firstElementChild;
  document.body.appendChild(answerOverlay);
  wireModal(answerOverlay);
  answerOverlay.querySelector('#requestAnswerSave')?.addEventListener('click', () => { void submitAnswer(); });
  return answerOverlay;
}

async function openAnswerModal(row) {
  const overlay = ensureAnswerModal();
  answerTarget = row;
  const questions = Array.isArray(row.questions) ? row.questions : [];
  const numbering = Array.isArray(row.numbering) ? row.numbering : [];
  const body = overlay.querySelector('#requestAnswerBody');
  body.innerHTML = questions.length
    ? questions.map((question, index) => {
      const labels = Array.isArray(numbering[index]?.labels) ? numbering[index].labels : [];
      const options = (Array.isArray(question.options) ? question.options : []).map((option, at) => {
        const value = String(option?.label ?? '');
        return `<label class="field-check-item"><input type="radio" name="answer-${index}" value="${esc(value)}">`
          + `<span>${esc(String(labels[at] ?? at + 1))}「${esc(value)}」</span></label>`;
      }).join('');
      return `<div class="field u-mt-12"><div class="field-label">问题 ${index + 1}：${esc(String(question?.question ?? ''))}</div>`
        + (options ? `<div class="field-checklist">${options}</div>` : '')
        + `<div class="field-control u-mt-8"><textarea rows="2" data-custom="${index}" placeholder="或输入自己的回答"></textarea></div></div>`;
    }).join('')
    : '<div class="meta">这条提问没有内容，直接提交即可。</div>';
  openModal(overlay);
}

async function submitAnswer() {
  const row = answerTarget;
  if (!row) return;
  const overlay = ensureAnswerModal();
  const answers = (Array.isArray(row.questions) ? row.questions : []).map((question, index) => {
    const custom = String(overlay.querySelector(`[data-custom="${index}"]`)?.value ?? '').trim();
    const picked = overlay.querySelector(`input[name="answer-${index}"]:checked`);
    return custom
      ? { id: question.id, selected: [], custom }
      : { id: question.id, selected: picked ? [String(picked.value)] : [], custom: '' };
  });
  const save = overlay.querySelector('#requestAnswerSave');
  if (save) save.disabled = true;
  try {
    const r = await api(`/api/requests/${row.id}/answer`, 'POST', { answers });
    if (r.ok) {
      showConsoleToast(r.complete ? `已回答请求 #${row.id}` : `已记录部分答案（还剩 ${r.missing?.length ?? 0} 问）`, 'success');
      closeModal(overlay);
    } else if (r.error === 'already-settled' || r.error === 'outdated') {
      showConsoleToast('这条请求已经结束', 'error');
    } else {
      showConsoleToast(`提交失败：${r.error ?? '未知原因'}`, 'error');
    }
  } catch (error) {
    showConsoleToast(`提交失败：${String(error?.message ?? error)}`, 'error');
  } finally {
    if (save) save.disabled = false;
    void refreshPending();
  }
}

// 请求设置：复用 modalHtml + wireModal（与「编辑管理员权限」同一套范式），
// 字段直接用 form 组件渲染，不自己搭控件与样式。
function ensureRequestSettings() {
  if (requestSettingsOverlay) return requestSettingsOverlay;
  const host = document.createElement('div');
  host.innerHTML = modalHtml({
    id: 'requestSettingsModal',
    title: '请求设置',
    body: '<div id="requestSettingsBody"></div>'
      + '<div class="meta u-mt-8">通知对象同时决定谁能在 QQ 里直接批复；关掉「发送审批信息」只是不推送，审批仍会挂起。提问只投给发起它的会话。</div>',
    footer: '<button class="btn" type="button" data-modal-close>取消</button>'
      + '<button class="btn primary" type="button" id="requestSettingsSave">保存</button>',
  });
  requestSettingsOverlay = host.firstElementChild;
  document.body.appendChild(requestSettingsOverlay);
  wireModal(requestSettingsOverlay);
  requestSettingsOverlay.querySelector('#requestSettingsSave')?.addEventListener('click', () => { void saveRequestSettings(); });
  return requestSettingsOverlay;
}

async function openRequestSettings() {
  const overlay = ensureRequestSettings();
  let settings;
  try {
    const r = await api('/api/requests/settings');
    settings = r.settings ?? {};
  } catch (error) {
    showConsoleToast(`读取请求设置失败：${String(error?.message ?? error)}`, 'error');
    return;
  }
  const host = overlay.querySelector('#requestSettingsBody');
  renderFields(host, requestSettingsFields(settings), { columns: 1 });
  bindSwitches(host);
  openModal(overlay);
}

async function saveRequestSettings() {
  const targets = [...(document.getElementById('requestTargets')?.querySelectorAll('input[type="checkbox"]:checked') ?? [])]
    .map((el) => el.value);
  const timeoutMin = Number(document.getElementById('requestTimeoutMin')?.value);
  const questionTimeoutMin = Number(document.getElementById('questionTimeoutMin')?.value);
  if (!targets.length) { showConsoleToast('审批发送对象至少要选一项', 'error'); return; }
  if (!Number.isFinite(timeoutMin) || timeoutMin < 1) { showConsoleToast('审批超时至少 1 分钟', 'error'); return; }
  if (!Number.isFinite(questionTimeoutMin) || questionTimeoutMin < 1 || questionTimeoutMin > 1440) {
    showConsoleToast('提问超时要在 1 到 1440 分钟之间', 'error');
    return;
  }
  const save = document.getElementById('requestSettingsSave');
  if (save) save.disabled = true;
  try {
    const r = await api('/api/requests/settings', 'POST', {
      notify: getSwitch(document.getElementById('requestNotify')), targets, timeoutMin, questionTimeoutMin,
    });
    if (!r.ok) throw new Error(r.error || '保存失败');
    showConsoleToast('请求设置已保存', 'success');
    closeModal(ensureRequestSettings());
  } catch (error) {
    showConsoleToast(`保存失败：${String(error?.message ?? error)}`, 'error');
  } finally {
    if (save) save.disabled = false;
  }
}

async function clearRequestRecords() {
  const confirmed = await confirmBox({
    title: '清空请求记录',
    message: '只清已处理的记录，仍挂起的请求不受影响。清空后无法恢复。',
    confirmText: '清空',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const r = await api('/api/requests/clear', 'POST');
    showConsoleToast(`已清空 ${Number(r.removed) || 0} 条请求记录`, 'success');
  } catch (error) {
    showConsoleToast(`清空失败：${String(error?.message ?? error)}`, 'error');
  } finally {
    void refreshPending();
  }
}

async function refreshPending() {
  try {
    const [p, h, t] = await Promise.all([
      api('/api/pending'),
      api('/api/requests?limit=50'),
      api('/api/requests/types'),
    ]);
    requestTypeLabels = new Map((Array.isArray(t.types) ? t.types : []).map((item) => [item.id, item.label]));
    const pendingRows = (Array.isArray(p.pending) ? p.pending : []).map(pendingRowOf);
    const historyRows = (Array.isArray(h.requests) ? h.requests : []).map(historyRowOf);
    const metric = document.getElementById('metricPending');
    if (metric) metric.textContent = pendingRows.length;
    const navCount = document.getElementById('pendingCount');
    // 侧栏角标只表示「有待处理」：为 0 时整个藏起来（与 js/app.js 的写法保持一致）。
    if (navCount) {
      navCount.textContent = pendingRows.length ? String(pendingRows.length) : '';
      navCount.hidden = !pendingRows.length;
      navCount.dataset.empty = pendingRows.length ? '0' : '1';
    }
    tabs?.setCount('pending', pendingRows.length ? pendingRows.length : '');
    renderPending(pendingRows, historyRows);
  } catch (error) {
    const box = document.getElementById('pendingList');
    if (box) box.innerHTML = `<div class="empty-state"><strong>读取待处理失败</strong><p>${esc(String(error?.message ?? error))}</p></div>`;
  }
}

function showTab(tab) {
  activeTab = tab;
  if (tab === 'workspaces') void refreshWorkspaces();
}

function openRename(key) {
  const entry = sessionsCache.find((x) => x.key === key);
  const overlay = document.getElementById('sessionRenameOverlay');
  const input = document.getElementById('sessionRenameInput');
  if (!overlay || !input || !entry) return;
  renameTarget = entry;
  input.value = entry.displayName || '';
  input.placeholder = entry.sessionId;
  const who = document.getElementById('sessionRenameWho');
  if (who) who.textContent = `${entry.key} → ${entry.sessionId}`;
  const msg = document.getElementById('sessionRenameMsg');
  if (msg) msg.textContent = '';
  openModal(overlay);
  input.focus();
}

async function saveRename() {
  const input = document.getElementById('sessionRenameInput');
  const msg = document.getElementById('sessionRenameMsg');
  if (!renameTarget || !input) return;
  const title = input.value.trim();
  if (!title) { if (msg) msg.textContent = '请先填标题'; return; }
  const btn = document.getElementById('sessionRenameSave');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/session/rename', 'POST', { key: renameTarget.key, title });
    if (r.ok) {
      closeModal(document.getElementById('sessionRenameOverlay'));
      showConsoleToast('已重命名');
      refreshSessions();
    } else if (msg) {
      msg.textContent = `失败：${r.error || '未知原因'}`;
    }
  } catch (error) {
    if (msg) msg.textContent = `失败：${String(error?.message ?? error)}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── 详情（P1） ────────────────────────────────────────────────────────────
// 详情里的字段统一由底栏「保存」提交：一次只写变化的字段，没改动就不发请求。
let detailKey = null;
let detailCache = null;
let detailDirty = false;
let detailRendering = false; // 渲染期间会主动派发 change 同步下拉联动，不能把它当成用户编辑
// 会话装到哪个 Agent 实例上（GET /api/sessions/:key/agent）：只用它的 `instanceForeign` ——
// 换过平台才在危险操作里给「在新平台上重开」。执行体与工具面的正文在「平台 › 能力」，不在这里复述。
let detailAgent = null;

// 详情弹窗的模型目录：与平台详情页同一个读口（声明 + 实时），打开时取一次，
// 供运行卡的提供方 / 模型 / 思考强度下拉使用。
let detailCatalog = [];
let detailCatalogError = '';
async function ensureDetailCatalog() {
  const id = activeAgentPlatformId();
  const catalog = id ? await loadModelCatalog(id) : null;
  detailCatalog = catalog?.view?.providers ?? [];
  detailCatalogError = catalog?.error ?? '';
  return detailCatalog;
}

/**
 * 会话详情「人格」下拉的数据源：与全局配置同一份 /api/personas（本地卡 + 外部 provider 卡）。
 *
 * 不做模块级缓存：人格页新建/改名/删除角色卡后回到这里必须立刻看到，
 * 以前拿到一次就永不失效，只能刷新页面才有新卡。
 */
let detailPersonas = null;
async function ensurePersonaCatalog() {
  try {
    const r = await api('/api/personas');
    detailPersonas = Array.isArray(r?.items) ? r.items : [];
  } catch {
    // 读取失败沿用上一次结果，别让下拉突然空掉；从没读到过就是空数组。
    detailPersonas ??= [];
  }
  return detailPersonas;
}

/** 人格卡在会话里的存储值：本地卡写名字，外部卡写 `provider:id`。 */
function personaUidOf(item) {
  if (!item) return '';
  if (item.uid) return String(item.uid);
  if (item.source === 'local') return `local:${item.name}`;
  return `${item.provider}:${item.id}`;
}

/**
 * 人格卡下拉的选项：本地卡与外部卡分组交给 select 字段的 `group` 支持；
 * 旧档案里只存外部卡名字时，按名字唯一匹配回 `provider:id`，保存一次就迁移成引用。
 */
function personaSelectOptions(current) {
  const items = Array.isArray(detailPersonas) ? detailPersonas : [];
  let currentUid = current
    ? (String(current).includes(':') ? String(current) : `local:${current}`)
    : '';
  if (currentUid && !items.some((item) => personaUidOf(item) === currentUid)) {
    const byName = items.filter((item) => item.source !== 'local' && item.name === current);
    if (byName.length === 1) currentUid = personaUidOf(byName[0]);
  }
  const groups = new Map();
  for (const item of items) {
    const group = item.source === 'local' ? '本地人格' : `外部人格 · ${item.provider || 'provider'}`;
    if (!groups.has(group)) groups.set(group, []);
    const label = `${item.name || item.id}${item.stale ? '（缓存）' : ''}`;
    groups.get(group).push({ value: personaUidOf(item), label });
  }
  if (currentUid && !items.some((item) => personaUidOf(item) === currentUid)) {
    groups.set('当前值', [{ value: currentUid, label: currentUid }]);
  }
  return {
    uid: currentUid,
    options: [...groups].map(([group, options]) => ({ group, options })),
  };
}

function detailModelOptions(providerId) {
  const provider = (detailCatalog || []).find((p) => p.id === providerId);
  return provider?.models || [];
}

function syncDetailModelSelects(preferredModel = '', preferredReasoning = '') {
  const providerEl = document.getElementById('detailModelProvider');
  const modelEl = document.getElementById('detailModel');
  const reasonEl = document.getElementById('detailModelReasoning');
  if (!providerEl || !modelEl || !reasonEl) return;
  const providerId = providerEl.value;
  if (!providerId) {
    modelEl.innerHTML = '<option value="">跟随平台默认</option>';
    modelEl.disabled = true;
    reasonEl.innerHTML = '<option value="">跟随平台默认</option>';
    reasonEl.disabled = true;
    return;
  }
  const models = detailModelOptions(providerId);
  const modelId = preferredModel || models[0]?.id || '';
  modelEl.disabled = false;
  modelEl.innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.name || m.id)}</option>`).join('');
  modelEl.value = models.some((m) => m.id === modelId) ? modelId : (models[0]?.id || '');
  const entry = models.find((m) => m.id === modelEl.value);
  const efforts = entry?.efforts || [];
  reasonEl.disabled = !efforts.length;
  reasonEl.innerHTML = '<option value="">模型默认</option>'
    + efforts.map((e) => `<option value="${esc(e.id)}">${esc(e.name || e.id)}</option>`).join('');
  if (preferredReasoning && efforts.some((e) => e.id === preferredReasoning)) reasonEl.value = preferredReasoning;
}

/**
 * 权限条目的显示名：执行体目录下发的 `labels` 优先，缺省用条目名本身。
 * 条目叫什么、解释成什么都在执行体那一侧，控制台不另维护一张中文表。
 */
function permissionLabel(data, name) {
  if (!name) return '—';
  return data.permission?.labels?.[name] || name;
}

/** 换过 Agent 平台后，才给「在新平台上重开」（动作在危险操作卡里）。 */
function canReopenOnNewAgent() {
  return detailAgent?.instanceForeign === true;
}

/**
 * 「这个会话能用的工具」：平台声明的工具面，默认折叠。
 *
 * 判定不在这里：`/api/sessions/<key>/profile` 的 `tools` 由 src/session/tools.mjs 算好，
 * 页面只把三列摆出来：组 / 能用 / 用不了（原因写在 title 里）。权限条目不过滤工具，
 * 由执行体在调用时解释，所以这里只按平台声明分组。
 */
function toolsCardHtml(tools) {
  if (!tools || !Array.isArray(tools.groups) || !tools.groups.length) return '';
  const tag = (item, cls = '') => `<span class="tag${cls ? ` ${cls}` : ''}"${item.reason ? ` title="${esc(item.reason)}"` : ''}>${esc(item.label)}</span>`;
  const rows = tools.groups.map((group) => ({
    cells: [
      `<strong>${esc(group.label)}</strong>`,
      group.available.length ? group.available.map((item) => tag(item)).join(' ') : '<span class="meta">全都用不了</span>',
      group.unavailable.length ? group.unavailable.map((item) => tag(item, 'tag--warning')).join(' ') : '<span class="meta">—</span>',
    ],
  }));
  return collapseHtml({
    id: 'session-tools',
    title: `这个会话能用的工具（${tools.total}）`,
    body: `<p class="meta">${esc(tools.note || '')}</p>${dataTableHtml({
      columns: [{ label: '工具组', width: '120px' }, { label: '能用' }, { label: '用不了', width: '220px' }],
      rows,
      pageSize: 10,
      fit: true,
    })}`,
  });
}

function renderDetail(data) {
  const body = document.getElementById('sessionDetailBody');
  if (!body) return;
  // 渲染期间会派发 change 让下拉联动，监听器要忽略这些事件；渲染完成后再清一次脏标记。
  detailRendering = true;
  detailDirty = false;
  const wake = data.wake && typeof data.wake === 'object' ? data.wake : {};
  // 听什么由平台调度决定（scheduling.trigger.events）；这里只留睡眠租约的 mode。
  const triggerEvents = data.triggerEvents && typeof data.triggerEvents === 'object' ? data.triggerEvents : {};
  const triggerSummary = [
    triggerEvents.atMention ? '@' : '', triggerEvents.nameMention ? '叫名字' : '',
    triggerEvents.quote ? '引用' : '', triggerEvents.question ? '提问' : '',
    triggerEvents.poke ? '拍一拍' : '', triggerEvents.anyMessage ? '任意消息' : '',
    Array.isArray(triggerEvents.keywords) && triggerEvents.keywords.length ? '关键词' : '',
    triggerEvents.backlog ? '积压' : '', triggerEvents.silenceEnded ? '潜水结束' : '',
    triggerEvents.idle ? '冷场' : '',
  ].filter(Boolean).join(' / ') || '只回私聊与直接点名';
  const access = data.access || {};
  const persona = data.persona || {};
  const prompt = data.prompt || {};
  const personaPick = personaSelectOptions(persona.name);
  const maxPrompt = Number(prompt.maxChars) || 2000;
  const personaMode = persona.mode || 'inherit';
  const accessValue = ACCESS_AXES.filter(([axis]) => access[axis] === 'allow').map(([axis]) => axis);
  // 卡片单列排布；卡内的字段宿主交给 renderFields（两列），只读块与按钮行直接写 HTML。
  // 第三参是宿主数组：一张卡可以挂多个表单区（人格 + 提示、唤醒 + 准入）。
  // 外壳走卡片组件的 surface 变体：弹窗里标题在 h3 之下，卡内只能用 h4。
  const card = (title, meta, hosts = [], extra = '') => cardHtml({
    variant: 'surface',
    headLevel: 4,
    title,
    description: meta ? esc(meta) : '',
    body: hosts.map((host) => `<div data-detail-form="${esc(host)}"></div>`).join('') + extra,
  });

  body.innerHTML = `
    <div class="session-detail-head">
      <span class="session-detail-key" title="${esc(data.key)}">${esc(data.displayName || data.key)}</span>
      ${agentHealthTag(data.health, data.sessionId)}
      <span class="meta">${data.sessionId ? esc(data.sessionId) : '还没有执行体会话，下一条消息到达时会自动创建'}</span>
    </div>
    <div class="session-detail-grid">
      ${card('运行', '预设决定装哪份 Agent 预设；行为决定它怎么说话（平台默认 + 会话覆盖）；权限条目由执行体解释（沙箱与审批），桥接只负责把名字下发。预设与权限默认跟随全局。', ['run'],
        `${toolsCardHtml(data.tools)}`)}
      ${card('人格与提示', '人格决定它用谁的语气；初始提示词只在 AI 第一次进入这个会话时读一次。', ['persona', 'prompt'])}
      ${card('唤醒与准入', '上面是本会话的唤醒条件；下面是准入——勾选改的是全局名单，管理命令和审批不受这里影响。', ['wakeAccess'])}
      ${collapseHtml({
        id: 'session-links',
        title: '关联（记忆 · 定时任务）',
        body: '<p class="meta">还有什么挂在这个会话上；清空与跳转都在这里。</p>'
          + '<div class="detail-readonly" id="detailMemory"><span class="meta">读取中…</span></div>'
          + '<div class="detail-actions"><button class="btn small danger" type="button" data-detail-clear-memory>清空本会话记忆</button><button class="btn small" type="button" data-detail-nav="memory">去记忆页</button></div>'
          + '<div class="detail-readonly u-mt-12" id="detailTasks"><span class="meta">读取中…</span></div>'
          + '<div class="detail-actions"><button class="btn small" type="button" data-detail-nav="scheduler">去定时任务</button></div>',
      })}
      ${collapseHtml({
        id: 'session-danger',
        title: '危险操作',
        className: 'detail-danger',
        body: '<p class="meta">重建会归档当前会话并在执行体上新建一个（上下文清空，人格/提示词/准入保留）；重置会清掉唤醒、未读、队列和审批，下一条消息重新建会话；换过 Agent 平台后可以用「在新平台上重开」把会话迁到新平台的实例。</p>'
          + '<div class="detail-actions"><button class="btn small danger" type="button" data-detail-reset>重置会话状态</button><button class="btn small danger" type="button" data-detail-rebuild>重建会话</button>'
          + `<button class="btn small" type="button" data-detail-agent-reopen${canReopenOnNewAgent() ? '' : ' disabled title="当前会话就在运行中的 Agent 平台上，没有可切换的目标"'}>在新 Agent 平台上重开</button>`
          + '</div>'
          + (data.sessionId ? '' : '<div class="field-hint">还没有执行体会话：下一条消息到达时会自动创建；也可以现在重建一次。</div>'),
      })}
    </div>`;

  const formHost = (id) => body.querySelector(`[data-detail-form="${id}"]`);
  const accessHint = `当前：被动行为 ${accessModeLabel(access?.passiveMode === 'deny' ? 'deny' : 'allow')}`
    + ` · 主动行为 ${accessModeLabel(access?.proactiveMode === 'deny' ? 'deny' : 'allow')}`
    + '。白名单默认拒绝、名单内允许；黑名单默认允许、名单内拒绝；名单内容在「配置 › 准入」里改。';
  const personaHint = persona.resolved?.name && personaMode === 'inherit'
    ? `当前实际使用：${persona.resolved.name}` : '';

  // 预设轴的选项：`inherit` 表示「跟随全局默认」，提示里把当前默认写清。
  const preset = data.agentPreset || {};
  const presetName = (mode) => (mode === 'agent-default' ? '执行体默认预设（直通）' : '桥接预设');
  // 权限条目：选项、显示名与落位结论都以后端下发为准，页面不自带一份条目表。
  const permission = data.permission || {};
  const permissionOptions = [
    { value: 'inherit', label: `跟随全局默认（${permissionLabel(data, permission.catalogDefault || permission.effective)}）` },
    ...(permission.options || []).map((item) => ({ value: item.value, label: item.name || item.value })),
  ];
  const permissionHint = `当前生效：${permissionLabel(data, permission.effective)}${permission.pin ? `；已下发「${permissionLabel(data, permission.pin.preset)}」` : ''}。`;
  const permissionWarn = permission.fellBack
    ? `档案里的条目「${permissionLabel(data, permission.value)}」执行体已不提供，当前回落到「${permissionLabel(data, permission.effective)}」；重选一项就写回显式条目。`
    : '';
  // 工作区：三类型共用一张下拉；内置工作区由后端过滤掉，这里只照 options 铺。
  const workspace = data.workspace || {};
  const workspaceLabel = (id) => {
    const hit = (workspace.options || []).find((item) => item.id === id);
    return hit ? hit.title : id;
  };
  const workspaceOptions = [
    { value: 'inherit', label: `跟随默认（${workspace.effective ? workspaceLabel(workspace.effective.id) : '—'}）` },
    ...(workspace.options || []).map((item) => ({ value: item.id, label: item.title })),
  ];
  const workspaceWarn = workspace.effective?.fellBack
    ? `档案里的工作区「${workspace.id}」已不在清单里，当前回落到「${workspaceLabel(workspace.effective.id)}」。`
    : '';

  renderFields(formHost('run'), [
    {
      // 开关只表达「注入哪份预设」：关 = 桥接预设，开 = 直通执行体默认预设。
      name: 'detailAgentPreset', type: 'switch', span: 2, label: '使用 Agent 默认预设',
      checked: preset.mode === 'agent-default', onLabel: '开', offLabel: '关',
      hint: preset.value === 'inherit'
        ? `当前跟随全局默认（${presetName(preset.catalogDefault)}）；拨动开关就为这个会话写显式值。`
        : `显式指定：${presetName(preset.mode)}；全局默认是${presetName(preset.catalogDefault)}。`,
    },
    {
      name: 'detailPermission', type: 'select', label: '权限条目',
      value: permission.value || 'inherit',
      options: permissionOptions,
      hint: permissionHint,
      warn: permissionWarn,
    },
    {
      name: 'detailWorkspace', type: 'select', label: '工作区',
      value: workspace.id || 'inherit',
      options: workspaceOptions,
      hint: workspace.effective ? `当前目录：${workspace.effective.root}` : '执行体没有可用工作区。',
      warn: workspaceWarn,
    },
    {
      name: 'detailModelProvider', type: 'select', label: '模型', value: data.model?.provider || '',
      options: [
        { value: '', label: '跟随平台默认' },
        ...(detailCatalog || []).map((p) => ({ value: p.id, label: p.name || p.id })),
      ],
      hint: [
        `当前生效：${data.effectiveModel?.provider || '—'} / ${data.effectiveModel?.model || '—'}`,
        detailCatalogError ? `平台模型目录读取失败：${detailCatalogError}` : '',
      ].filter(Boolean).join('；'),
    },
    { name: 'detailModel', type: 'select', label: '具体模型', value: data.model?.model || '', options: [{ value: '', label: '跟随平台默认' }] },
    {
      name: 'detailModelReasoning', type: 'select', label: '思考强度', value: data.model?.reasoning || '',
      options: [{ value: '', label: '跟随平台默认' }],
      hint: '只作用于这个会话：平台默认模型在「平台 › 该 Agent 平台 › 配置」里改。',
    },
  ], { columns: 2 });

  renderFields(formHost('persona'), [
    {
      name: 'detailPersonaMode', type: 'select', label: '模式', value: personaMode,
      options: [['inherit', '继承全局'], ['card', '指定人格卡'], ['off', '不挂卡']]
        .map(([value, label]) => ({ value, label })),
    },
    {
      name: 'detailPersonaName', type: 'select', label: '人格卡', value: personaPick.uid,
      options: personaPick.options, placeholder: '选择人格卡',
      disabled: personaMode !== 'card', hint: personaHint,
    },
  ], { columns: 2 });

  renderFields(formHost('prompt'), [
    {
      name: 'detailPrompt', type: 'textarea', label: '提示词', span: 2, rows: 4,
      maxlength: maxPrompt, counter: true, value: prompt.text || '',
      placeholder: '例如：这是一个偏技术的闲聊群…',
      hint: '只在 AI 第一次进入这个会话时读一次；留空表示没有初始提示词。',
    },
  ], { columns: 2 });

  // 唤醒与准入共用一张表单栅格：两段字段同一条标签列、同一个行距，勾选组整行铺满，
  // 不再出现「半栏里换行」与「两块栅格无间距相接」的拥挤感。
  renderFields(formHost('wakeAccess'), [
    {
      name: 'detailWakeMode', type: 'select', label: '模式', value: wake.mode === 'active' ? 'active' : 'diving',
      options: [{ value: 'diving', label: '潜水' }, { value: 'active', label: '活跃' }],
      hint: `听什么由平台调度决定：${triggerSummary}。这里只管说完话之后是继续挂着（活跃）还是先睡一会儿（潜水）。`,
    },
    {
      name: 'detailAccess', type: 'checkboxGroup', label: '允许', span: 2, inline: true,
      value: accessValue, options: ACCESS_AXES.map(([value, label]) => ({ value, label })), hint: accessHint,
    },
    {
      // 额度是只读事实：两档剩余 token、暂存与未读溢出条数，值由 loadDetailScheduling 回填。
      name: 'detailScheduling', type: 'custom', label: '额度', span: 2,
      html: '<div class="detail-readonly" id="detailScheduling"><span class="meta">读取中…</span></div>',
    },
  ], { columns: 2 });

  bindCounters(body);
  // 开关是 <button role="switch">，状态在 aria-checked 上。详情宿主跨多次渲染复用，
  // 用标记保证只装一次委托：装两次的话点一下会被两个委托各翻一次，看起来像点不动。
  if (body.dataset.switchesBound !== '1') {
    body.dataset.switchesBound = '1';
    bindSwitches(body);
  }
  body.querySelectorAll('select').forEach((el) => el.dispatchEvent(new Event('change', { bubbles: true })));
  syncDetailModelSelects(data.model?.model || data.effectiveModel?.model || '', data.model?.reasoning || '');
  document.getElementById('detailModelProvider')?.addEventListener('change', () => syncDetailModelSelects('', ''));
  document.getElementById('detailModel')?.addEventListener('change', () => {
    const modelEl = document.getElementById('detailModel');
    syncDetailModelSelects(modelEl?.value || '', '');
  });
  // 人格卡下拉只在「指定人格卡」模式下可用；其它模式置灰但保留可见，避免整行跳变。
  const personaModeEl = document.getElementById('detailPersonaMode');
  const personaNameEl = document.getElementById('detailPersonaName');
  const syncPersonaSelect = () => {
    if (!personaNameEl) return;
    personaNameEl.disabled = personaModeEl?.value !== 'card';
  };
  personaModeEl?.addEventListener('change', syncPersonaSelect);
  syncPersonaSelect();
  void loadDetailMemory(data.key);
  void loadDetailTasks(data.key);
  void loadDetailScheduling(data.key);
  detailRendering = false;
  detailDirty = false;
  const saveBtn = document.getElementById('sessionDetailSave');
  if (saveBtn) saveBtn.disabled = false;
}

async function loadDetailTasks(key) {
  const box = document.getElementById('detailTasks');
  if (!box) return;
  try {
    const r = await api('/api/scheduler');
    const tasks = (r?.tasks || []).filter((t) => Array.isArray(t.targets) && t.targets.includes(key));
    if (!tasks.length) { box.innerHTML = '<span class="meta">没有指向这个会话的定时任务</span>'; return; }
    box.innerHTML = tasks.slice(0, 10).map((t) => `<div class="u-mt-2">`
      + `<span class="tag${t.enabled === false ? '' : ' tag--success'}">${t.enabled === false ? '暂停' : '启用'}</span> `
      + `<strong>${esc(t.name || t.id || '未命名')}</strong> `
      + `<span class="meta">${esc(t.scheduleText || '')}${t.nextRunText ? ' · 下次 ' + esc(t.nextRunText) : ''}</span>`
      + `</div>`).join('');
  } catch {
    box.innerHTML = '<span class="meta">定时任务读取失败</span>';
  }
}

async function loadDetailMemory(key) {
  const box = document.getElementById('detailMemory');
  if (!box) return;
  try {
    const r = await api('/api/memory/sessions');
    const row = (r.sessions || []).find((x) => x.key === key);
    if (!row) { box.innerHTML = '<span class="meta">这个会话还没有本机记忆</span>'; return; }
    box.innerHTML = [
      ['话题', row.topics], ['想法', row.thoughts], ['印象', row.impressions], ['规则', row.rules],
    ].map(([label, n]) => `<span><span class="meta">${label}</span> <strong>${Number(n) || 0}</strong></span>`).join('');
  } catch {
    box.innerHTML = '<span class="meta">记忆计数读取失败</span>';
  }
}

/**
 * 调度只读行：两档各剩几个 token、暂存与溢出条数。
 *
 * 桶靠投递自然回填，不能手动改；这里只是把「为什么这一枪被拦」变成看得见的事实。
 */
async function loadDetailScheduling(key) {
  const box = document.getElementById('detailScheduling');
  if (!box) return;
  try {
    const r = await api('/api/socialV2/states');
    const row = (r?.conversations || []).find((x) => x.key === key);
    if (!row) { box.innerHTML = '<span class="meta">这个会话还没有调度状态（没收到过消息）</span>'; return; }
    const tokens = (tier) => {
      const p = row.pacing?.[tier] || {};
      const capacity = Number(p.capacity) || 0;
      // capacity 为 0 是「不限额」，不是「没额度」——两者写同一个 0 会让人以为被锁死。
      return capacity ? `${(Number(p.tokens) || 0).toFixed(1)}/${capacity}` : '不限';
    };
    // 一行读完：两档剩余额度 + 暂存 + 溢出，标签与数字同一行、用「·」分隔。
    box.innerHTML = `<span>${[
      ['direct', tokens('direct')],
      ['ambient', tokens('ambient')],
      ['暂存', String(Number(row.pendingWakeCount) || 0)],
      ['未读溢出', String(Number(row.overflowCount) || 0)],
    ].map(([label, value]) => `${label} <strong>${esc(value)}</strong>`).join(' · ')}</span>`;
  } catch {
    box.innerHTML = '<span class="meta">调度状态读取失败</span>';
  }
}

async function openDetail(key) {
  const overlay = document.getElementById('sessionDetailOverlay');
  if (!overlay) return;
  detailKey = key;
  detailCache = null;
  const body = document.getElementById('sessionDetailBody');
  if (body) body.innerHTML = '<div class="meta">读取中…</div>';
  const msg = document.getElementById('sessionDetailMsg');
  if (msg) msg.textContent = '';
  const saveBtn = document.getElementById('sessionDetailSave');
  if (saveBtn) saveBtn.disabled = true;
  openModal(overlay);
  try {
    const [data, agent] = await Promise.all([
      api(`/api/sessions/${encodeURIComponent(key)}/profile`),
      // Agent 平台实例归属单独取：危险操作卡里的「在新 Agent 平台上重开」始终显示，只有它判定可切换时才可点。
      // 读不到只当「没有换过平台」，不能连带整个详情失败。
      api(`/api/sessions/${encodeURIComponent(key)}/agent`).catch(() => null),
      ensureDetailCatalog(),
      ensurePersonaCatalog(),
    ]);
    if (!data?.ok) throw new Error(data?.error || '读取失败');
    detailCache = data;
    detailAgent = agent?.ok === true ? agent : null;
    renderDetail(data);
  } catch (error) {
    if (body) body.innerHTML = `<div class="empty-state"><strong>读取会话失败</strong><p>${esc(String(error?.message ?? error))}</p></div>`;
  }
}

/** 把详情表单与最近一次读取的档案做 diff，只产出生效的字段。 */
function buildDetailPatch() {
  const data = detailCache || {};
  const patch = {};

  // 开关只回写显式的两种预设注入方式；档案值是什么由后端落位成 mode 后下发。
  const presetSwitch = document.getElementById('detailAgentPreset');
  if (presetSwitch) {
    const preset = getSwitch(presetSwitch) ? 'agent-default' : 'injected';
    if (preset !== (data.agentPreset?.mode || 'injected')) patch.agentPreset = preset;
  }

  const permission = document.getElementById('detailPermission')?.value || 'inherit';
  if (permission !== (data.permission?.value || 'inherit')) patch.permission = permission;

  const workspace = document.getElementById('detailWorkspace')?.value || 'inherit';
  if (workspace !== (data.workspace?.id || 'inherit')) patch.workspace = workspace === 'inherit' ? null : workspace;

  const provider = document.getElementById('detailModelProvider')?.value || '';
  const model = provider
    ? {
      provider,
      model: document.getElementById('detailModel')?.value || '',
      reasoning: document.getElementById('detailModelReasoning')?.value || '',
    }
    : null;
  const cachedModel = data.model?.provider
    ? {
      provider: data.model.provider,
      model: data.model.model || '',
      reasoning: data.model.reasoning || '',
    }
    : null;
  if (JSON.stringify(model) !== JSON.stringify(cachedModel)) patch.model = model;

  const personaMode = document.getElementById('detailPersonaMode')?.value || 'inherit';
  const personaUid = String(document.getElementById('detailPersonaName')?.value ?? '').trim();
  // 本地卡存名字，外部卡存 `provider:id`；后端两种情况都能解析。
  const personaName = personaUid.startsWith('local:') ? personaUid.slice('local:'.length) : personaUid;
  if (personaMode === 'card' && !personaName) throw new Error('指定人格卡时需要在「人格卡」里选一张');
  if (personaMode !== (data.persona?.mode || 'inherit') || personaName !== (data.persona?.name || '')) {
    // 服务端把「name 非空」视为切到 card；继承/关闭只发 mode，由服务端把 name 清空。
    patch.persona = personaMode === 'card'
      ? { mode: 'card', name: personaName }
      : { mode: personaMode };
  }

  const promptText = String(document.getElementById('detailPrompt')?.value ?? '');
  if (promptText !== String(data.prompt?.text || '')) patch.prompt = { text: promptText };

  const accessAllowed = new Set(
    [...document.querySelectorAll('input[name="detailAccess"]:checked')].map((el) => el.value),
  );
  const accessPatch = {};
  for (const [axis] of ACCESS_AXES) {
    const allowed = accessAllowed.has(axis);
    if (allowed !== (data.access?.[axis] === 'allow')) accessPatch[axis] = allowed ? 'allow' : 'deny';
  }
  if (Object.keys(accessPatch).length) patch.access = accessPatch;

  const wake = data.wake && typeof data.wake === 'object' ? data.wake : {};
  const nextMode = document.getElementById('detailWakeMode')?.value === 'active' ? 'active' : 'diving';
  const wakeChanged = nextMode !== (wake.mode === 'active' ? 'active' : 'diving');
  // 触发面由平台调度决定，会话详情只发睡眠租约的 mode。
  const wakeConfig = wakeChanged ? { mode: nextMode } : null;
  return { patch, wakeChanged, wakeConfig };
}

async function saveDetailAll() {
  if (!detailKey || !detailCache) return;
  const msg = document.getElementById('sessionDetailMsg');
  const btn = document.getElementById('sessionDetailSave');
  try {
    const { patch, wakeChanged, wakeConfig } = buildDetailPatch();
    const hasPatch = Object.keys(patch).length > 0;
    if (!hasPatch && !wakeChanged) {
      detailDirty = false;
      if (msg) msg.textContent = '没有改动';
      return;
    }
    if (btn) btn.disabled = true;
    let warnings = [];
    if (hasPatch) {
      const r = await api(`/api/sessions/${encodeURIComponent(detailKey)}/profile`, 'PATCH', patch);
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      // 目录不可用这类「存下来了但没校验」的提示不由服务端报错，得原样转给用户。
      if (Array.isArray(r.warnings)) warnings = r.warnings;
      if (r.sessionRetired) warnings = [...warnings, '工作区已切换：旧会话已退役，下一条消息在新目录重建'];
      // 换绑失败不算保存失败（档案已经落盘），但用户得知道模型这次拿到的还是旧卡。
      if (r.personaSync?.synced === 'failed') {
        warnings = [...warnings, `人格没有同步到人格服务（${r.personaSync.error}），这条会话仍会用旧卡`];
      }
    }
    if (wakeChanged) {
      const r = await api('/api/socialV2/wake-config', 'POST', { key: detailKey, config: wakeConfig });
      if (!r?.ok) throw new Error(r?.error || '保存唤醒失败');
    }
    detailDirty = false;
    await refreshSessions();
    await openDetail(detailKey);
    const note = warnings.length ? `已保存（${warnings.join('；')}）` : '已保存';
    if (msg) msg.textContent = warnings.length ? `⚠ ${note}` : note;
    showConsoleToast(warnings.length ? `⚠ ${note}` : note);
  } catch (error) {
    if (msg) msg.textContent = `失败：${String(error?.message ?? error)}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function detailRebuild() {
  if (!detailKey) return;
  const confirmed = await confirmBox({
    title: '重建会话',
    message: `重建会归档当前会话并在执行体上新建一个（${detailKey}），上下文清空，人格/提示词/准入保留。继续？`,
    confirmText: '重建',
  });
  if (!confirmed) return;
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(detailKey)}/rebuild`, 'POST');
    if (!r?.ok) throw new Error(r?.error || '重建失败');
    showConsoleToast('已重建会话');
    await refreshSessions();
    await openDetail(detailKey);
  } catch (error) {
    showConsoleToast(`重建失败：${String(error?.message ?? error)}`);
  }
}

async function detailReset() {
  if (!detailKey) return;
  const confirmed = await confirmBox({
    title: '重置会话状态',
    message: '重置会清掉这个会话的唤醒、未读、队列和待审批，下一条消息重新建会话（人格/提示词/准入保留）。继续？',
    confirmText: '重置',
  });
  if (!confirmed) return;
  try {
    const r = await api('/api/session/reset', 'POST', { key: detailKey });
    if (!r?.ok) throw new Error(r?.error || '重置失败');
    showConsoleToast('会话状态已重置');
    await refreshSessions();
    await openDetail(detailKey);
  } catch (error) {
    showConsoleToast(`重置失败：${String(error?.message ?? error)}`);
  }
}

/** 换过 Agent 平台后把会话在新实例上重开：归档旧会话并新建一个，历史不迁移。 */
async function detailAgentReopen() {
  if (!detailKey) return;
  const confirmed = await confirmBox({
    title: '在新平台上重开',
    message: `在新 Agent 平台上重开会归档当前会话并新建一个（${detailKey}）：历史消息不会迁移到新会话，人格/提示词/准入保留。继续？`,
    confirmText: '重开',
  });
  if (!confirmed) return;
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(detailKey)}/rebuild`, 'POST');
    if (!r?.ok) throw new Error(r?.error || '重开失败');
    showConsoleToast('已在新 Agent 平台上重开');
    await refreshSessions();
    await openDetail(detailKey);
  } catch (error) {
    showConsoleToast(`重开失败：${String(error?.message ?? error)}`);
  }
}

async function detailClearMemory() {
  if (!detailKey) return;
  const confirmed = await confirmBox({
    title: '清空本会话记忆',
    message: `清空 ${detailKey} 的本机轻量记忆（话题/想法/印象/规则）？`,
    confirmText: '清空',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const r = await api('/api/memory/entries/clear', 'POST', { key: detailKey });
    if (!r?.ok) throw new Error(r?.error || '清空失败');
    showConsoleToast('本会话记忆已清空');
    void loadDetailMemory(detailKey);
  } catch (error) {
    showConsoleToast(`清空失败：${String(error?.message ?? error)}`);
  }
}

function refreshActive() {
  refreshSessions();
  refreshPending();
  refreshWorkspaces();
}

/** 渲染全局准入到任意宿主；config 页复用，sessions 页仍挂自己的宿主。 */
export function mountGlobalAccess(host) {
  if (!host) return;
  if (!host.querySelector('#accessPassiveMode')) {
    const spec = SESSIONS_FIELDS.access;
    if (spec?.html) host.innerHTML = spec.html;
    else if (spec?.fields) renderFields(host, spec.fields, { columns: 1 });
  }
  if (!host.dataset.accessBound) {
    host.dataset.accessBound = '1';
    bindSwitches(host);
    host.addEventListener('click', (event) => {
      if (!event.target.closest('[role="switch"]')) return;
      queueMicrotask(() => { readAccessDraft(); renderAccessSummary(); });
    });
    host.addEventListener('input', (event) => {
      if (!event.target.matches('textarea')) return;
      readAccessDraft();
      renderAccessSummary();
    });
  }
  void refreshGlobalAccess();
}

// ── 卡片外壳 ────────────────────────────────────────────────────────────────
// 卡片外壳由 components/card 的 cardHtml 生成，page.html 只留 #sessionsCards 宿主；
// body 里是标签条与两个面板的 [data-sessions-fields] 挂载点，弹窗在宿主之外。
const SESSIONS_CARDS = [
  {
    title: '会话与审批',
    description: '「会话映射」是桥接当前握着的全部会话：只显示平台侧身份与状态，改名会写回执行体侧栏标题；单独指定人格、仿真模式等配置不在这一页改。「请求与审批」里审批可以直接通过或拒绝，提问既能在这一页作答，也能在会话里用「答 #N」回答。「工作区」登记会话可用的目录，换根只影响之后新建的会话。',
    body: '<div data-sessions-fields="tabs"></div>'
      + '<div data-sessions-panel="sessions">'
      + '<div data-sessions-fields="sessionsPanel"></div>'
      + '</div>'
      + '<div data-sessions-panel="pending" hidden>'
      + '<div data-sessions-fields="pendingPanel"></div>'
      + '</div>'
      + '<div data-sessions-panel="workspaces" hidden>'
      + '<div data-sessions-fields="workspacesPanel"></div>'
      + '</div>',
  },
];

function renderCards() {
  const host = document.getElementById('sessionsCards');
  if (!host) return;
  host.innerHTML = SESSIONS_CARDS.map((card) => cardHtml(card)).join('');
}

export function init() {
  // 先长出卡片外壳：下面的 [data-sessions-fields] 与弹窗节点都依赖这些节点。
  renderCards();
  // 再渲染字段规格（标签条 / 两个面板宿主 / 改名弹窗），下面取节点才不会拿到空。
  document.querySelectorAll('[data-sessions-fields]').forEach((host) => {
    const spec = SESSIONS_FIELDS[host.dataset.sessionsFields];
    if (spec?.html) host.innerHTML = spec.html;
    else if (spec?.fields) renderFields(host, spec.fields, { columns: 1 });
  });

  // 弹窗必须挂在 body 上：片段在 section.card 内，.card 的滤镜会给 position:fixed 造包含块。
  const overlay = document.getElementById('sessionRenameOverlay');
  if (overlay && overlay.parentElement !== document.body) document.body.appendChild(overlay);
  wireModal(overlay, { onClose: () => { renameTarget = null; } });
  document.getElementById('sessionRenameSave')?.addEventListener('click', () => { void saveRename(); });
  document.getElementById('sessionRenameCancel')?.addEventListener('click', () => closeModal(overlay));
  document.getElementById('sessionRenameInput')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void saveRename(); }
  });

  const workspaceOverlay = document.getElementById('workspaceEditOverlay');
  if (workspaceOverlay && workspaceOverlay.parentElement !== document.body) document.body.appendChild(workspaceOverlay);
  wireModal(workspaceOverlay, { onClose: () => { workspaceEditId = ''; } });
  document.getElementById('workspaceEditSave')?.addEventListener('click', () => { void saveWorkspace(); });

  const detailOverlay = document.getElementById('sessionDetailOverlay');
  if (detailOverlay && detailOverlay.parentElement !== document.body) document.body.appendChild(detailOverlay);
  wireModal(detailOverlay, {
    onBeforeClose: async () => !detailDirty || await confirmBox({
      title: '关闭会话详情',
      message: '详情里有未保存的改动，确定关闭？',
      confirmText: '放弃修改',
      danger: true,
    }),
    onClose: () => { detailKey = null; detailCache = null; detailAgent = null; detailDirty = false; },
  });

  document.getElementById('sessionDetailBody')?.addEventListener('input', () => { if (!detailRendering) detailDirty = true; });
  document.getElementById('sessionDetailBody')?.addEventListener('change', () => { if (!detailRendering) detailDirty = true; });
  document.getElementById('sessionDetailSave')?.addEventListener('click', () => { void saveDetailAll(); });

  document.getElementById('sessionDetailBody')?.addEventListener('click', (event) => {
    // 开关是自己画的 button[role=switch]：点它不会派发 change，脏标记在这里补。
    if (event.target.closest('[role="switch"][data-field]')) detailDirty = true;
    if (event.target.closest('[data-detail-rebuild]')) { void detailRebuild(); return; }
    if (event.target.closest('[data-detail-reset]')) { void detailReset(); return; }
    if (event.target.closest('[data-detail-agent-reopen]')) { void detailAgentReopen(); return; }
    if (event.target.closest('[data-detail-clear-memory]')) { void detailClearMemory(); return; }
    const nav = event.target.closest('[data-detail-nav]');
    if (nav) {
      closeModal(detailOverlay);
      window.location.hash = nav.dataset.detailNav || '';
    }
  });

  tabs = initTabs(document.querySelector('[data-sessions-fields="tabs"]'), {
    attr: 'data-sessions-tab',
    panelAttr: 'data-sessions-panel',
    onChange: showTab,
  });
  tabs.select(activeTab, { emit: false });
  if (activeTab === 'workspaces') void refreshWorkspaces();

  // 只在本页可见时轮询：离开页面就停，避免在别的页白白打接口。
  setInterval(() => {
    if (getCurrentPage() !== 'sessions') return;
    if (activeTab === 'pending') refreshPending();
    else if (activeTab === 'sessions') refreshSessions();
  }, 5000);

  onPageRefresh('sessions', () => setTimeout(refreshActive, 0));
  setTimeout(refreshActive, 0);
}
