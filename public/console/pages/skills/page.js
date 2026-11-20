// 技能页：内部技能（extensions/skills）与外部技能（DSH_HOME/skills、配置里的额外目录）的清单。
// 内容只读（正文在 SKILL.md 里，页面不编辑），页面负责：查看详情、启停、删除内部技能、
// 添加技能、从仓库安装、检查更新，以及「是否注入外部技能」的全局开关。
// 表格、弹窗、开关都复用 console 组件；技能正文保留完整 SKILL.md，不在前端重排 YAML。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { getCurrentPage, onPageRefresh } from '../../js/router.js';
import { inlineSwitch, renderFields, bindSwitches, getSwitch, setSwitch, formCallout } from '../../components/form/form.js';
import { confirmBox } from '../../components/message-box/message-box.js';
import { hydrateAlerts } from '../../components/alert/alert.js';
import { closeModal, modalHtml, openModal, wireModal } from '../../components/modal/modal.js';
import { SKILLS_FIELDS } from './fields.js';

const SOURCE_LABEL = {
  internal: '内部',
  dsh: 'DSH',
  external: '外部目录',
};

let skillsCache = [];
let injectsExternal = true;
let updatable = new Map();
let discovered = null;

function sourcePill(source) {
  const label = SOURCE_LABEL[source] ?? source ?? '外部';
  return `<span class="tag${source === 'internal' ? ' tag--primary' : ' tag--info'}">${esc(label)}</span>`;
}

function activePill(active) {
  return active
    ? '<span class="tag tag--success">启用</span>'
    : '<span class="tag tag--info">停用</span>';
}

function actionButtons(skill) {
  const id = esc(skill.id);
  const toggle = skill.active === false
    ? '<button class="btn small" type="button" data-skill-act="enable" data-skill-id="' + id + '">启用</button>'
    : '<button class="btn small" type="button" data-skill-act="disable" data-skill-id="' + id + '">停用</button>';
  const update = updatable.has(skill.id)
    ? '<button class="btn small primary" type="button" data-skill-act="update" data-skill-id="' + id + '">更新</button>'
    : '';
  const remove = skill.source === 'internal'
    ? '<button class="btn small danger" type="button" data-skill-act="delete" data-skill-id="' + id + '">删除</button>'
    : '';
  return '<div class="skill-row-actions">'
    + '<button class="btn small" type="button" data-skill-act="view" data-skill-id="' + id + '">查看</button>'
    + toggle
    + update
    + remove
    + '</div>';
}

function skillRow(skill) {
  const origin = skill.origin?.label
    ? `<div class="skill-origin" title="从仓库安装的来源">${esc(skill.origin.label)}</div>`
    : '';
  return {
    attrs: {
      'data-filter-source': skill.source ?? 'external',
      'data-filter-status': skill.active === false ? 'inactive' : 'active',
    },
    cells: [
      `<strong>${esc(skill.name || skill.id)}</strong><div class="meta">${esc(skill.id)}</div>`,
      sourcePill(skill.source),
      activePill(skill.active !== false),
      `<div class="skill-desc">${esc(skill.description || '—')}</div>`,
      `<code class="skill-path">${esc(skill.path || '')}</code>${origin}`,
      actionButtons(skill),
    ],
  };
}

function toolbarFilters() {
  const filters = [];
  if (injectsExternal) {
    filters.push({
      id: 'source',
      label: '来源',
      options: [
        { value: 'all', label: '全部来源' },
        { value: 'internal', label: '内部' },
        { value: 'dsh', label: 'DSH' },
        { value: 'external', label: '外部目录' },
      ],
    });
  }
  filters.push({
    id: 'status',
    label: '状态',
    options: [
      { value: 'all', label: '全部状态' },
      { value: 'active', label: '启用' },
      { value: 'inactive', label: '停用' },
    ],
  });
  return filters;
}

async function refreshSkills() {
  const list = document.getElementById('skillsList');
  if (!list) return;
  try {
    const data = await api('/api/extensions/skills');
    skillsCache = Array.isArray(data.skills) ? data.skills : [];
    injectsExternal = data.injectsExternal !== false;
    // 只有还存在的技能才需要更新提示；删掉的条目随之作废。
    const alive = new Set(skillsCache.map((skill) => skill.id));
    updatable = new Map([...updatable].filter(([id]) => alive.has(id)));
    const notice = injectsExternal ? '' : formCallout({
      id: 'skills-inject-off',
      tone: 'info',
      title: '只读内部技能',
      body: '外部技能没有注入：清单里不会出现 DSH_HOME/skills 与额外目录里的技能。',
      closable: true,
      persist: 'session',
    });
    const active = skillsCache.filter((skill) => skill.active !== false).length;
    list.innerHTML = notice + dataTableHtml({
      columns: [
        { label: '技能', width: '230px' },
        { label: '来源', width: '110px' },
        { label: '状态', width: '90px' },
        { label: '说明' },
        { label: '路径', width: '280px' },
        { label: '操作', width: '250px' },
      ],
      rows: skillsCache.map(skillRow),
      pageSize: 20,
      search: { placeholder: '搜索技能名、说明或路径…' },
      refresh: true,
      filters: toolbarFilters(),
      toolbarExtra: inlineSwitch({
        id: 'skillsInjectExternal',
        label: '注入外部技能',
        checked: injectsExternal,
        onLabel: '注入',
        offLabel: '不注入',
      }),
      empty: '还没有技能。点「添加技能」从仓库装一个回来。',
      meta: `${skillsCache.length} 个技能 · ${active} 个启用`,
      actions: '<button class="btn" type="button" data-skill-check>检查更新</button>'
        + '<button class="btn primary" type="button" data-skill-new>添加技能</button>',
    });
    hydrateAlerts(list);
    initDataTables(list, { onRefresh: () => refreshSkills().catch(() => {}) });
  } catch (error) {
    list.innerHTML = `<div class="meta">读取失败：${esc(error.message)}</div>`;
  }
}

function detailRows(skill, file) {
  const origin = skill.origin?.label
    ? ['来源', `<span class="skill-origin">${esc(skill.origin.label)}</span>`]
    : null;
  return [
    ['名称', esc(skill.name || '—')],
    ['ID', `<code>${esc(skill.id)}</code>`],
    ['来源', sourcePill(skill.source)],
    ...(origin ? [origin] : []),
    ['状态', activePill(skill.active !== false)],
    ['说明', esc(skill.description || '—')],
    ['路径', `<code class="skill-path">${esc(file?.path || skill.path || '')}</code>`],
    ['大小', file?.size ? `${(file.size / 1024).toFixed(1)} KB` : '—'],
    ['更新时间', file?.updatedAt ? new Date(file.updatedAt).toLocaleString() : '—'],
  ];
}

async function openViewer(id) {
  let data = null;
  try {
    data = await api(`/api/extensions/skills/${encodeURIComponent(id)}`);
  } catch (error) {
    showConsoleToast(`读取技能失败：${error.message}`);
    return;
  }
  const skill = data.entry ?? {};
  const content = String(data.content ?? '');
  const body = dataTableHtml({
    columns: [{ label: '项', width: '120px' }, { label: '值' }],
    rows: detailRows(skill, data.file).map(([label, value]) => [
      `<span class="meta">${label}</span>`,
      value,
    ]),
    fit: true,
    pager: false,
  }) + `<div class="skill-body-head">SKILL.md</div><pre class="skill-body">${esc(content)}</pre>`;
  const layer = document.createElement('div');
  layer.innerHTML = modalHtml({
    id: 'skillViewer',
    title: `技能 · ${skill.name || skill.id}`,
    wide: true,
    body,
    footer: '<button class="btn" type="button" data-modal-close>关闭</button>',
  });
  const el = layer.firstElementChild;
  document.body.appendChild(el);
  initDataTables(el);
  openModal(el);
  wireModal(el, { onClose: () => el.remove() });
}

/** 「添加技能」只有一条路：从仓库安装。 */
function installerOverlay() {
  const layer = document.createElement('div');
  layer.innerHTML = modalHtml({
    id: 'skillInstaller',
    title: '添加技能',
    wide: true,
    body: '<div data-skills-fields="install"></div>'
      + '<div id="skillInstallResult" class="skill-install-result"><div class="skill-install-empty">填好仓库地址后点「查看技能」。</div></div>',
    footer: '<button class="btn" type="button" data-modal-close>取消</button>'
      + '<button class="btn" type="button" id="skillDiscoverBtn">查看技能</button>'
      + '<button class="btn primary" type="button" id="skillInstallBtn" disabled>安装选中</button>',
  });
  const el = layer.firstElementChild;
  document.body.appendChild(el);
  renderFields(el.querySelector('[data-skills-fields="install"]'), SKILLS_FIELDS.install.fields, { columns: 2 });
  return el;
}

function renderDiscovered(layer, data) {
  discovered = { source: String(data?.source?.label ?? ''), skills: Array.isArray(data?.skills) ? data.skills : [] };
  const host = layer.querySelector('#skillInstallResult');
  const button = layer.querySelector('#skillInstallBtn');
  if (!host) return;
  if (!discovered.skills.length) {
    host.innerHTML = '<div class="skill-install-empty">这个仓库里没有找到 SKILL.md（支持根目录、skills/、dist/skills/）。</div>';
    if (button) button.disabled = true;
    return;
  }
  const sha = String(data?.sha ?? '').slice(0, 7);
  host.innerHTML = `<div class="skill-install-head">${esc(data?.source?.label ?? '')}`
    + `${data?.source?.ref ? ` · ${esc(data.source.ref)}` : ''}${sha ? ` · ${esc(sha)}` : ''}</div>`
    + dataTableHtml({
      columns: [{ label: '技能' }, { label: '说明' }, { label: '大小', width: '180px' }],
      rows: discovered.skills.map((skill) => ({
        cells: [
          `<label class="skill-pick"><input type="checkbox" data-install-id="${esc(skill.id)}" checked>`
            + `<span>${esc(skill.name || skill.id)}</span></label>`
            + `<div class="meta">${esc(skill.id)}${skill.dir ? ` · ${esc(skill.dir)}` : ''}</div>`,
          `<div class="skill-desc">${esc(skill.description || '—')}</div>`,
          `<span class="meta">${Number(skill.files) || 0} 个文件 · ${((Number(skill.bytes) || 0) / 1024).toFixed(1)} KB</span>`,
        ],
      })),
      fit: true,
      pager: false,
    });
  initDataTables(host);
  if (button) button.disabled = false;
}

async function discoverRepo(layer) {
  const source = String(layer.querySelector('#skillInstallSource')?.value ?? '').trim();
  if (!source) { showConsoleToast('请填写仓库地址'); return; }
  const host = layer.querySelector('#skillInstallResult');
  if (host) host.innerHTML = '<div class="skill-install-empty">正在读取仓库…</div>';
  const button = layer.querySelector('#skillInstallBtn');
  if (button) button.disabled = true;
  try {
    const data = await api('/api/extensions/skills/discover', 'POST', { source });
    renderDiscovered(layer, data);
  } catch (error) {
    if (host) host.innerHTML = `<div class="skill-install-empty">读取失败：${esc(error.message)}</div>`;
  }
}

async function installSelected(layer) {
  const ids = [...layer.querySelectorAll('[data-install-id]:checked')].map((el) => el.dataset.installId);
  if (!ids.length) { showConsoleToast('请先选择要安装的技能'); return; }
  const source = String(layer.querySelector('#skillInstallSource')?.value ?? '').trim();
  const button = layer.querySelector('#skillInstallBtn');
  if (button) button.disabled = true;
  try {
    const data = await api('/api/extensions/skills/install', 'POST', { source, skills: ids });
    const names = (data.installed ?? []).map((skill) => skill.name || skill.id).join('、');
    showConsoleToast(names ? `已安装：${names}` : '安装完成');
    closeModal(layer);
    layer.remove();
    await refreshSkills();
  } catch (error) {
    showConsoleToast(`安装失败：${error.message}`);
    if (button) button.disabled = false;
  }
}

function openInstall() {
  const layer = installerOverlay();
  openModal(layer);
  wireModal(layer, { onClose: () => layer.remove() });
  layer.querySelector('#skillDiscoverBtn').addEventListener('click', () => { discoverRepo(layer).catch(() => {}); });
  layer.querySelector('#skillInstallBtn').addEventListener('click', () => { installSelected(layer).catch(() => {}); });
  layer.querySelector('#skillInstallSource')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); discoverRepo(layer).catch(() => {}); }
  });
}

async function checkUpdates() {
  try {
    const data = await api('/api/extensions/skills/check-updates', 'POST', {});
    const updates = Array.isArray(data.updates) ? data.updates : [];
    updatable = new Map(updates.map((item) => [item.id, item]));
    showConsoleToast(updates.length ? `${updates.length} 个技能有更新` : '所有技能都是最新的');
    await refreshSkills();
  } catch (error) {
    showConsoleToast(`检查更新失败：${error.message}`);
  }
}

async function updateSkill(id) {
  try {
    await api(`/api/extensions/skills/${encodeURIComponent(id)}/update`, 'POST', {});
    showConsoleToast(`技能 ${id} 已更新`);
    updatable.delete(id);
    await refreshSkills();
  } catch (error) {
    showConsoleToast(`更新失败：${error.message}`);
  }
}

async function handleAction(action, id) {
  if (action === 'view') { await openViewer(id); return; }
  if (action === 'update') { await updateSkill(id); return; }
  if (action === 'delete') {
    if (!(await confirmBox({ message: `删除技能 ${id}？此操作不可撤销。`, danger: true, confirmText: '删除' }))) return;
    try {
      await api(`/api/extensions/skills/${encodeURIComponent(id)}`, 'DELETE');
      showConsoleToast('技能已删除');
      await refreshSkills();
    } catch (error) {
      showConsoleToast(`删除失败：${error.message}`);
    }
    return;
  }
  if (action === 'enable' || action === 'disable') {
    try {
      await api(`/api/extensions/skills/${encodeURIComponent(id)}`, 'PATCH', { active: action === 'enable' });
      showConsoleToast(action === 'enable' ? '技能已启用' : '技能已停用');
      await refreshSkills();
    } catch (error) {
      showConsoleToast(`操作失败：${error.message}`);
    }
  }
}

/**
 * 注入开关：写全局配置（config.skills.injectExternal）。
 * 关掉时桥接根本不读外部技能目录，所以清单也随之少掉这些技能；读不到时按「注入」显示。
 */
async function saveInjectSwitch(on) {
  await api('/api/config/skills', 'POST', { injectExternal: on });
  showConsoleToast(on ? '已注入外部技能' : '只读取内部技能');
  await refreshSkills();
}

export function init() {
  document.querySelectorAll('[data-skills-fields]').forEach((host) => {
    const spec = SKILLS_FIELDS[host.dataset.skillsFields];
    if (spec) renderFields(host, spec.fields, { columns: 2 });
  });
  // 列表内容每次刷新都重建，但容器不变：开关的点击委托只绑一次，避免重复绑定后一次点击翻两次。
  const listHost = document.getElementById('skillsList');
  if (listHost && listHost.dataset.switchesBound !== 'true') {
    bindSwitches(listHost);
    listHost.dataset.switchesBound = 'true';
  }
  document.addEventListener('click', (event) => {
    const injectSwitch = event.target.closest('#skillsInjectExternal');
    if (injectSwitch) {
      // 开关的视觉翻转由 bindSwitches 的委托完成，这里只读它翻过之后的值。
      const next = getSwitch(injectSwitch);
      saveInjectSwitch(next).catch((error) => {
        setSwitch(injectSwitch, !next);
        showConsoleToast(`保存失败：${error.message}`);
      });
      return;
    }
    if (event.target.closest('[data-skill-new]')) { openInstall(); return; }
    if (event.target.closest('[data-skill-check]')) { checkUpdates().catch(() => {}); return; }
    const act = event.target.closest('[data-skill-act]');
    if (act) {
      handleAction(act.dataset.skillAct, act.dataset.skillId).catch(() => {});
    }
  });
  onPageRefresh('skills', () => { refreshSkills().catch(() => {}); });
  setInterval(() => { if (getCurrentPage() === 'skills' && !document.hidden) refreshSkills().catch(() => {}); }, 30_000);
  refreshSkills().catch(() => {});
}
