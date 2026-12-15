// 黑话词库页：候选（待研究/已研究）、已确认、已拒绝四栏与批量操作。
// 表格统一走 dataTableHtml（工具栏 + 搜索 + 分页），参数区走字段规格，新增/编辑走弹窗。
import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
// 插件页没有路由层：页名固定，刷新回调不注册（页面自己在 init 里拉一次）。
const getCurrentPage = () => 'slang';
const onPageRefresh = () => {};
import { closeModal, openModal, wireModal, modalHtml } from '/console/components/modal/modal.js';
import { dataTableHtml, initDataTables, selectCellHtml } from '/console/components/table/table.js';
import { bindSwitches, getSwitch, renderFields, setSwitch } from '/console/components/form/form.js';
import { SLANG_FIELDS } from './fields.js';
import { alertBox, confirmBox } from '/console/components/message-box/message-box.js';
import { cardHtml } from '/console/components/card/card.js';
import { initTabs } from '/console/components/tabs/tabs.js';

let slangEntriesCache = [];
let slangSignature = '';
const slangPageStore = {};
const slangPageSizeStore = {};
let slangSelected = new Set();
let slangActiveTab = 'candidate';
let slangTabs = null;
let slangModalId = null;
let slangModalMode = 'confirm'; // confirm | edit

/** 弹窗节点缓存：打开时遮罩会被搬到父文档（见 components/modal 的说明），搬走后本文件用
 *  document.getElementById 就查不到了，所以初始化时抓住引用，之后一律走缓存。 */
const slangModalNodes = Object.create(null);
function slangModalOverlayNode() {
  if (!slangModalNodes.overlay) slangModalNodes.overlay = document.getElementById('slang' + 'ModalOverlay');
  return slangModalNodes.overlay;
}
function slangModalNode(id) {
  if (id === 'slangModalOverlay') return slangModalOverlayNode();
  if (!slangModalNodes[id]) {
    slangModalNodes[id] = slangModalOverlayNode()?.querySelector(`#${id}`) ?? document.getElementById(id);
  }
  return slangModalNodes[id];
}


// 「候选词-待研究 / 已研究」只是页面上的分栏：数据里都还是 status=candidate（确认、拒绝、研究接口都不变）。
function slangIsResearched(e) {
  return !!(String(e?.meaning ?? '').trim() || String(e?.usage ?? '').trim() || String(e?.example ?? '').trim());
}
function slangTabStatus(tab) { return tab === 'researched' ? 'candidate' : tab; }
function slangInTab(e, tab) {
  if (e.status !== slangTabStatus(tab)) return false;
  if (tab === 'candidate') return !slangIsResearched(e);
  if (tab === 'researched') return slangIsResearched(e);
  return true;
}
function slangStatusLabel(status) {
  return { candidate: '候选', confirmed: '已确认', rejected: '已拒绝' }[status] || esc(status);
}
function slangStatusClass(status) {
  return { candidate: 'tag tag--primary', confirmed: 'tag tag--success', rejected: 'tag tag--danger' }[status] || 'tag';
}
function slangSourceLabel(e) {
  if (e.source === 'manual') return '手动';
  if (Array.isArray(e.evidence) && e.evidence.some((ev) => ev.sender === 'AI提交')) return 'AI提交';
  return '自动提取';
}
function slangEvidenceHtml(e) {
  return Array.isArray(e.evidence) && e.evidence.length
    ? e.evidence.slice(-2).map((ev) => `<span class="meta">${esc(String(ev.sender || '未知'))}：${esc(String(ev.text || '').slice(0, 30))}</span>`).join('<br>')
    : '<span class="meta">—</span>';
}
function slangSourceHost(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}
function slangSourcesHtml(e) {
  if (!Array.isArray(e.sources) || !e.sources.length) return '<span class="meta">—</span>';
  return e.sources.slice(0, 5)
    .map((s) => `<div class="slang-source-row"><a href="${esc(s)}" target="_blank" rel="noreferrer" title="${esc(s)}">🔗 ${esc(slangSourceHost(s))}</a></div>`)
    .join('');
}
// 研究「未确认」时 AI 给的推测（lastGuess）：只作参考，不是含义，不能凭它确认。
function slangGuessHtml(e) {
  const g = e?.lastGuess;
  if (!g || !(g.meaning || g.usage || g.example)) return '';
  const when = g.at ? new Date(g.at).toLocaleString('zh-CN', { hour12: false }) : '';
  return `<span class="meta slang-guess">AI 推测（未确认${when ? '，' + esc(when) : ''}）：${esc(g.meaning || '—')}`
    + (g.usage ? '；用法：' + esc(g.usage) : '') + (g.example ? '；例：' + esc(g.example) : '') + '</span>';
}
function slangHostId(status) {
  return status === 'candidate' ? 'slangCandidateList' : status === 'confirmed' ? 'slangConfirmedList' : 'slangRejectedList';
}
function selectedIdsForStatus(status) {
  return [...slangSelected].filter((id) => slangEntriesCache.some((e) => e.id === id && e.status === status && (status !== 'candidate' || slangInTab(e, slangActiveTab))));
}
function setSlangMsg(text, ok = true) {
  const msg = document.getElementById('slangMsg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = ok ? 'form-actions-status ok' : 'form-actions-status err';
}
function setSlangTab(tab) {
  slangActiveTab = tab;
  // 两个候选分栏共用一套批量按钮：切换时丢掉另一栏里看不见的勾选，批量操作只作用于当前栏
  for (const id of [...slangSelected]) {
    const e = slangEntriesCache.find((x) => x.id === id);
    if (e && e.status === 'candidate' && !slangInTab(e, tab)) slangSelected.delete(id);
  }
  slangTabs?.select(tab, { emit: false });
  renderSlangPanel();
}

/** 表格里只放摘要：超长内容截断并塞进 title，完整内容去「编辑」里看。 */
function clampCell(text, max = 120) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const short = raw.length > max ? `${raw.slice(0, max)}…` : raw;
  return `<div class="cell-clamp" title="${esc(raw)}">${esc(short)}</div>`;
}

  + '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

/** 还差几次才会自动研究：门槛取自配置，命中最近的一档就写出来。 */
function slangResearchHint(e) {
  const thresholds = Array.isArray(slangConfigCache.inferenceThresholds) && slangConfigCache.inferenceThresholds.length
    ? slangConfigCache.inferenceThresholds
    : [2, 4, 8];
  const count = Number(e.count ?? 1) || 1;
  const next = thresholds.filter((n) => n > count).sort((a, b) => a - b)[0];
  return next ? `再出现 ${next - count} 次自动研究` : '已达最高门槛';
}

/** 一行 = 一个单元格数组；表格组件负责 thead/tbody 与分页、搜索。 */
function slangRowCells(e, status) {
  const guessHtml = status === 'candidate' && !e.meaning ? slangGuessHtml(e) : '';
  const meaning = e.meaning ? clampCell(e.meaning, 120) : (status === 'candidate'
    ? `<span class="meta">待研究</span><div class="meta">${esc(slangResearchHint(e))}</div>`
      + (guessHtml ? `<div class="cell-clamp" title="${esc(e.lastGuess?.meaning || '')}">${guessHtml}</div>`
        + `<button class="btn small" type="button" data-slang-adopt="${esc(e.id)}" title="把推测填进编辑框，改好后再保存">采用为含义</button>` : '')
    : '<span class="meta">无</span>');
  const actions = [];
  if (status === 'candidate') {
    actions.push(`<button class="btn small" type="button" data-slang-confirm="${esc(e.id)}">确认</button>`);
    actions.push(`<button class="btn small" type="button" data-slang-edit="${esc(e.id)}">编辑</button>`);
    actions.push(`<button class="btn small" type="button" data-slang-reject="${esc(e.id)}">拒绝</button>`);
  } else if (status === 'confirmed') {
    actions.push(`<button class="btn small" type="button" data-slang-edit="${esc(e.id)}">编辑</button>`);
  } else {
    actions.push(`<button class="btn small" type="button" data-slang-restore="${esc(e.id)}">恢复候选</button>`);
  }
  actions.push(`<button class="btn small danger" type="button" data-slang-del="${esc(e.id)}" aria-label="删除 ${esc(e.content)}">删除</button>`);
  const sourceLinks = slangSourcesHtml(e);
  const evidence = Array.isArray(e.evidence) ? e.evidence : [];
  const evidenceLine = evidence[0]?.text
    ? `<div class="cell-clamp" title="${esc(evidence.map((x) => x.text).filter(Boolean).join('\n'))}">`
      + `<span class="meta">${esc(evidence[0].text)}</span></div>`
    : '';
  return [
    selectCellHtml({ value: e.id, checked: slangSelected.has(e.id), label: `选择 ${e.content}` }),
    `<b>${esc(e.content)}</b><br><span class="${slangStatusClass(status)}">${slangStatusLabel(status)}</span>${evidenceLine}`,
    esc(e.count),
    esc(slangSourceLabel(e)),
    meaning,
    clampCell(e.usage, 80) || '<span class="meta">—</span>',
    sourceLinks ? `<div class="cell-clamp">${sourceLinks}</div>` : '<span class="meta">—</span>',
    `<div class="row-actions">${actions.join('')}</div>`,
  ];
}

function slangEmptyText(tab, status) {
  return tab === 'researched'
    ? '暂无已研究的候选：送 DSH 深度研究、或在「编辑」里填写含义后会出现在这里'
    : status === 'candidate'
      ? '暂无待研究的候选，等 DSH 自动提取、AI 提交或手动添加'
      : status === 'confirmed' ? '暂无已确认黑话' : '暂无已拒绝词条';
}

function renderSlangPanel() {
  const tab = slangActiveTab;
  const status = slangTabStatus(tab);
  // 四个分栏都带数量：空栏也显示 (0)，一眼能看出这一栏确实没有内容。
  const tabCount = (id) => slangEntriesCache.filter((e) => slangInTab(e, id)).length;
  for (const id of ['candidate', 'researched', 'confirmed', 'rejected']) {
    slangTabs?.setCount(id, `(${tabCount(id)})`);
  }
  const keepPage = slangPageStore[status] ?? 1;
  const keepSize = slangPageSizeStore[status] ?? 20;
  const host = document.getElementById(slangHostId(status));
  if (!host) return;
  const list = slangEntriesCache.filter((e) => slangInTab(e, tab));
  host.innerHTML = dataTableHtml({
    columns: [
      { label: '词条', width: 140 },
      { label: '次数', width: 70 },
      { label: '来源', width: 80 },
      { label: '含义', width: 200 },
      { label: '用法', width: 150 },
      { label: '参考来源', width: 110 },
      { label: '操作', width: 260 },
    ],
    rows: list.map((e) => slangRowCells(e, status)),
    pageSize: 20,
    sizes: [20, 50, 100],
    select: { label: '选择', width: 60 },
    search: { placeholder: tab === 'rejected' ? '搜索词条 / 拒绝原因' : '搜索词条 / 含义 / 用法 / 示例 / 来源' },
    refresh: true,
    actions: '<button class="btn" data-slang-config type="button">黑话配置</button><button class="btn" data-slang-add type="button">手动添加</button>',
    empty: slangEmptyText(tab, status),
  });
  initDataTables(host, { onRefresh: () => { void refreshSlang(); } });
  restorePager(host, status, keepPage, keepSize);
  bindSlangRowEvents(host, status);
}

/** 分页状态按分栏记：表格每次都是新 DOM，翻页后要能回到原位。 */
function currentPager(host) {
  const now = host.querySelector('.pager [aria-current="page"]') || host.querySelector('.pager .pager-btn.is-current');
  const size = host.querySelector('[data-table-size]');
  return { page: Number(now?.dataset.pagerPage || 1) || 1, size: Number(size?.value || 0) || 0 };
}

function restorePager(host, status, page, size) {
  if (size > 1) {
    const select = host.querySelector('[data-table-size]');
    if (select && Number(select.value) !== size) {
      select.value = String(size);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  if (page <= 1) return;
  const button = host.querySelector(`.pager [data-pager-page="${page}"]`);
  if (button && !button.disabled) button.click();
}

function bindSlangRowEvents(host, status) {
  // 多选列由表格组件生成（表头全选 + 行 data-select-row）；这里只把勾选状态同步进集合。
  host.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pager-page]');
    if (!button) return;
    const state = currentPager(host);
    slangPageStore[status] = state.page;
    if (state.size) slangPageSizeStore[status] = state.size;
  });

  host.addEventListener('change', (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== 'checkbox') return;
    if (box.matches('[data-select-all]')) {
      for (const row of host.querySelectorAll('tbody input[data-select-row]')) {
        if (row.checked) slangSelected.add(row.value); else slangSelected.delete(row.value);
      }
      return;
    }
    if (box.matches('input[data-select-row]')) {
      if (box.checked) slangSelected.add(box.value); else slangSelected.delete(box.value);
    }
  });
  host.querySelectorAll('[data-slang-confirm]').forEach((btn) => btn.addEventListener('click', () => openSlangModal(btn.dataset.slangConfirm, 'confirm')));
  host.querySelectorAll('[data-slang-edit]').forEach((btn) => btn.addEventListener('click', () => openSlangModal(btn.dataset.slangEdit, 'edit')));
  host.querySelectorAll('[data-slang-adopt]').forEach((btn) => btn.addEventListener('click', () => openSlangModal(btn.dataset.slangAdopt, 'edit', { adoptGuess: true })));
  host.querySelectorAll('[data-slang-reject]').forEach((btn) => btn.addEventListener('click', async () => {
    const r2 = await api('/plugin-api/slang/entries/batch', 'POST', { action: 'reject', ids: [btn.dataset.slangReject] });
    if (!r2.ok) await alertBox({ message: r2.error || '拒绝失败', type: 'danger' });
    setSlangMsg(r2.ok ? '✅ 已拒绝' : ('❌ ' + (r2.error || '失败')), r2.ok);
    refreshSlang();
  }));
  host.querySelectorAll('[data-slang-restore]').forEach((btn) => btn.addEventListener('click', async () => {
    const e = slangEntriesCache.find((x) => x.id === btn.dataset.slangRestore);
    if (!e) return;
    const r2 = await api('/plugin-api/slang/entries/update', 'POST', { id: e.id, status: 'candidate' });
    if (!r2.ok) await alertBox({ message: r2.error || '恢复失败', type: 'danger' });
    setSlangMsg(r2.ok ? '✅ 已恢复为候选' : ('❌ ' + (r2.error || '失败')), r2.ok);
    refreshSlang();
  }));
  host.querySelectorAll('[data-slang-del]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!(await confirmBox({ title: '删除黑话', message: '确定删除该黑话？', confirmText: '删除', danger: true }))) return;
    const r2 = await api('/plugin-api/slang/entries/delete', 'POST', { id: btn.dataset.slangDel });
    if (!r2.ok) await alertBox({ message: r2.error || '删除失败', type: 'danger' });
    setSlangMsg(r2.ok ? '✅ 已删除' : ('❌ ' + (r2.error || '失败')), r2.ok);
    slangSelected.delete(btn.dataset.slangDel);
    refreshSlang();
  }));
}

async function refreshSlang() {
  try {
    // 服务端按 200 条一页给：667 条一次全取会撞内核 256KB 的响应上限。
    const next = [];
    let offset = 0;
    let total = 0;
    for (let guard = 0; guard < 50; guard += 1) {
      const r = await api(`/plugin-api/slang/state?offset=${offset}`);
      if (!offset && r.config) slangConfigCache = r.config;
      total = Number(r.total ?? 0);
      const chunk = r.entries || [];
      if (!chunk.length) break;
      next.push(...chunk);
      offset += chunk.length;
      if (offset >= total) break;
    }
    // 数据没变就不重画：表格的分页与搜索状态活在 DOM 上，重画会把用户翻到的页打回第一页。
    const signature = slangSnapshot(next);
    if (signature === slangSignature) return;
    slangSignature = signature;
    slangEntriesCache = next;
    renderSlangPanel();
  } catch (e) {
    const box = document.getElementById(slangHostId(slangTabStatus(slangActiveTab)));
    if (box) box.innerHTML = '<div class="meta u-p-8">加载失败</div>';
  }
}

/** 只用来判断「数据变没变」：字段取到能让表格观感变化的粒度，不动排序与分页。 */
function slangSnapshot(entries) {
  return JSON.stringify(entries.map((e) => [e.id, e.status, e.meaning, e.usage, e.count, e.updatedAt]));
}

async function openSlangModal(id, mode, { adoptGuess = false } = {}) {
  // 列表接口只带能渲染表格的字段，编辑要的 usage/example/risk/sources 按 id 单独取。
  const cached = slangEntriesCache.find((x) => x.id === id);
  if (!cached) return;
  let e = cached;
  try {
    const detail = await api(`/plugin-api/slang/entries?id=${encodeURIComponent(id)}`);
    if (detail?.entry) e = { ...cached, ...detail.entry };
  } catch (error) {
    // 取不到详情就退回列表里的字段：至少能让用户看到词条本身。
  }
  slangModalId = id;
  slangModalMode = mode;
  slangModalNode('slangModalTitle').textContent = mode === 'confirm' ? `确认黑话：${e.content}` : `编辑黑话：${e.content}`;
  slangModalNode('slangModalContent').textContent = mode === 'confirm'
    ? '可以直接填写含义/用法并转正，也可以先送 DSH 深度联网研究，研究结果回来后在此处删改再确认。'
    : '修改后保存；候选不会转正，已确认仍保持已确认。';
  slangModalNode('slangModalMeaning').value = e.meaning || '';
  slangModalNode('slangModalUsage').value = e.usage || '';
  slangModalNode('slangModalExample').value = e.example || '';
  slangModalNode('slangModalRisk').value = e.risk || '';
  slangModalNode('slangModalSources').value = Array.isArray(e.sources) ? e.sources.join('\n') : '';
  const guessBox = slangModalNode('slangModalGuess');
  const guessHtml = !e.meaning ? slangGuessHtml(e) : '';
  guessBox.innerHTML = guessHtml ? guessHtml + '<br>' + (adoptGuess ? '已把推测填进空着的栏位：请核对、修改后再保存（推测不一定对）。' : '可以参考它填写含义。') : '';
  guessBox.hidden = !guessHtml;
  if (adoptGuess && guessHtml) {
    for (const [field, inputId] of [['meaning', 'slangModalMeaning'], ['usage', 'slangModalUsage'], ['example', 'slangModalExample']]) {
      const input = slangModalNode(inputId);
      if (!input.value.trim() && e.lastGuess[field]) input.value = e.lastGuess[field];
    }
  }
  slangModalNode('slangModalDirectConfirm').textContent = mode === 'confirm' ? '直接确认（转正）' : '保存修改';
  slangModalNode('slangModalSendResearch').hidden = !(mode === 'confirm' && e.status === 'candidate');
  openModal(slangModalNode('slangModalOverlay'));
}
function closeSlangModal() {
  closeModal(slangModalNode('slangModalOverlay'));
  slangModalId = null;
}
function readSlangModalPayload() {
  return {
    meaning: slangModalNode('slangModalMeaning').value.trim(),
    usage: slangModalNode('slangModalUsage').value.trim(),
    example: slangModalNode('slangModalExample').value.trim(),
    risk: slangModalNode('slangModalRisk').value.trim(),
    sources: slangModalNode('slangModalSources').value.split(/\n/).map((s) => s.trim()).filter(Boolean),
  };
}

let slangConfigCache = {};

let configDialog;
const setting = id => configDialog.querySelector('#' + id);
function loadSlangConfig() {
  return api('/plugin-api/slang/state').then((r) => {
    if (!r.config) throw new Error('无法读取黑话配置');
    const c = slangConfigCache = r.config;
    setSwitch(setting('slangEnabled'), c.enabled !== false);
    setting('slangExtractMin').value = c.extractMinMessages ?? 10;
    setting('slangCooldown').value = c.extractCooldownMs ?? 300000;
    setting('slangThresholds').value = (c.inferenceThresholds || [2, 4, 8]).join(', ');
    setting('slangInjectMax').value = c.injectMax ?? 8;
    setSwitch(setting('slangAutoResearch'), c.autoResearch !== false);
  });
}

// ── 卡片外壳 ────────────────────────────────────────────────────────────────
// 词库使用卡片，配置弹窗与新增、编辑共用系统弹窗组件。
// 卡的 body 里保留原来的分栏挂载点：[data-slang-fields] 由 init() 填规格，
// #slangPanel* 与 #slang*List 是表格的挂载点，setSlangTab/refreshSlang 按 id 取。
// 页面标题与说明由控制台标题区给（插件名 + 清单 description），页面里不再重复一张介绍卡。
const SLANG_LIBRARY_CARD = {
  title: '词库',
  // 状态位跟着词库卡走：它是这个页面里唯一会被保存 / 批量操作改状态的地方。
  actions: '<span class="form-actions-status" id="slangMsg"></span>',
  body: '<div data-slang-fields="tabs"></div>'
    + '<div data-slang-panel="candidate" hidden>'
    + '<div data-slang-fields="barCandidate"></div>'
    + '<div id="slangCandidateList" class="slang-list"></div>'
    + '</div>'
    + '<div data-slang-panel="confirmed" hidden>'
    + '<div data-slang-fields="barConfirmed"></div>'
    + '<div id="slangConfirmedList" class="slang-list"></div>'
    + '</div>'
    + '<div data-slang-panel="rejected" hidden>'
    + '<div data-slang-fields="barRejected"></div>'
    + '<div id="slangRejectedList" class="slang-list"></div>'
    + '</div>',
};

function renderCards() {
  document.body.insertAdjacentHTML('beforeend', modalHtml({
    id:'slangConfigPanel', title:'黑话配置', wide:true,
    body:'<div id="slangConfigFields"></div>',
    footer:'<span class="modal-status" id="slangConfigMsg"></span><button class="btn" data-modal-close>取消</button><button class="btn primary" id="slangConfigSave">保存</button>',
  }));
  configDialog = document.getElementById('slangConfigPanel');
  renderFields(setting('slangConfigFields'), SLANG_FIELDS.config.fields, { columns: 2 });
  bindSwitches(configDialog);
  wireModal(configDialog, { onBeforeClose: () => !setting('slangConfigSave').disabled });
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-slang-config]');
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
      await loadSlangConfig();
      setting('slangConfigMsg').textContent = '';
      openModal(configDialog);
    } catch { setSlangMsg('读取黑话配置失败，请重试。', false); }
    finally { button.disabled = false; }
  });
  const library = document.getElementById('slangLibraryCards');
  if (library) library.innerHTML = cardHtml(SLANG_LIBRARY_CARD);
}

export function init() {
  // 卡片外壳先长出来：下面 root.querySelectorAll('[data-slang-fields]') 与所有 getElementById 都依赖它。
  renderCards();
  // 先把弹窗节点抓进缓存：它一旦被搬到父文档就再也查不到了。
  slangModalOverlayNode();
  const root = document.querySelector('.page');
  // 字段规格先渲染，后面所有 getElementById 才取得到节点。
  root.querySelectorAll('[data-slang-fields]').forEach((host) => {
    const spec = SLANG_FIELDS[host.dataset.slangFields];
    if (!spec) return;
    // 分栏切换与批量操作条不是字段：规格里给 html，整段注入（控件仍写在 fields.js，页面不手写）。
    if (spec.html) { host.innerHTML = spec.html; return; }
    renderFields(host, spec.fields, { columns: 2 });
  });
  const addHost = document.getElementById('slangAddFields');
  if (addHost) renderFields(addHost, SLANG_FIELDS.add.fields, { columns: 1 });
  // 开关是 <button role="switch">，点击委托必须显式绑。
  bindSwitches(root);
  bindSwitches(document.getElementById('slangAddOverlay'));

  const tabsHost = root.querySelector('[data-slang-tab]')?.closest('.tabs');
  if (tabsHost) {
    slangTabs = initTabs(tabsHost, {
      attr: 'data-slang-tab',
      panelAttr: 'data-slang-panel',
      // 两个候选分栏共用一块列表：面板标识只有 candidate / confirmed / rejected 三种。
      panelOf: (tab) => (tab === 'researched' ? 'candidate' : tab),
      onChange: (tab) => setSlangTab(tab),
    });
    slangTabs.select(slangActiveTab, { emit: false });
  }

  document.getElementById('slangBatchResearch').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('candidate');
    if (!ids.length) { await alertBox({ message: '请先勾选要研究的候选词', type: 'warning' }); return; }
    const r = await api('/plugin-api/slang/learn/research', 'POST', { ids });
    setSlangMsg(r.ok ? `✅ 已送 ${r.count} 条候选到 DSH 深度联网研究，完成后刷新查看结果` : ('❌ ' + (r.error || '失败')), r.ok);
    if (r.ok) refreshSlang();
  });
  document.getElementById('slangBatchConfirm').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('candidate');
    if (!ids.length) { await alertBox({ message: '请先勾选要确认的候选词', type: 'warning' }); return; }
    if (!(await confirmBox({ message: `确定批量确认 ${ids.length} 条候选？缺少含义的会被跳过。`, confirmText: '批量确认' }))) return;
    const r = await api('/plugin-api/slang/entries/batch', 'POST', { action: 'confirm', ids });
    setSlangMsg(r.ok ? `✅ 已确认 ${r.confirmedCount} 条，跳过 ${r.skippedCount} 条` : ('❌ ' + (r.error || '失败')), r.ok);
    if (r.ok) { slangSelected.clear(); refreshSlang(); }
  });
  document.getElementById('slangBatchReject').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('candidate');
    if (!ids.length) { await alertBox({ message: '请先勾选要拒绝的候选词', type: 'warning' }); return; }
    if (!(await confirmBox({
      title: '批量拒绝候选',
      message: `确定拒绝 ${ids.length} 条候选？`,
      confirmText: '拒绝',
      danger: true,
    }))) return;
    const r = await api('/plugin-api/slang/entries/batch', 'POST', { action: 'reject', ids });
    setSlangMsg(r.ok ? `✅ 已拒绝 ${r.rejectedCount} 条` : ('❌ ' + (r.error || '失败')), r.ok);
    if (r.ok) { slangSelected.clear(); refreshSlang(); }
  });
  document.getElementById('slangBatchDeleteCand').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('candidate');
    if (!ids.length) { await alertBox({ message: '请先勾选要删除的候选词', type: 'warning' }); return; }
    if (!(await confirmBox({
      title: '批量删除候选',
      message: `确定删除 ${ids.length} 条候选？此操作不可恢复！`,
      confirmText: '删除',
      danger: true,
    }))) return;
    const r = await api('/plugin-api/slang/entries/batch', 'POST', { action: 'delete', ids });
    setSlangMsg(r.ok ? `✅ 已删除 ${r.removedCount} 条候选` : ('❌ ' + (r.error || '失败')), r.ok);
    if (r.ok) { slangSelected.clear(); refreshSlang(); }
  });
  document.getElementById('slangBatchDeleteConfirmed').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('confirmed');
    if (!ids.length) { await alertBox({ message: '请先勾选要删除的已确认词条', type: 'warning' }); return; }
    if (!(await confirmBox({
      title: '批量删除已确认黑话',
      message: `确定删除 ${ids.length} 条已确认黑话？此操作不可恢复！`,
      confirmText: '删除',
      danger: true,
    }))) return;
    const r = await api('/plugin-api/slang/entries/batch', 'POST', { action: 'delete', ids });
    setSlangMsg(r.ok ? `✅ 已删除 ${r.removedCount} 条已确认` : ('❌ ' + (r.error || '失败')), r.ok);
    if (r.ok) { slangSelected.clear(); refreshSlang(); }
  });
  document.getElementById('slangBatchDeleteRejected').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('rejected');
    if (!ids.length) { await alertBox({ message: '请先勾选要删除的已拒绝词条', type: 'warning' }); return; }
    if (!(await confirmBox({
      title: '批量删除已拒绝词条',
      message: `确定删除 ${ids.length} 条已拒绝词条？此操作不可恢复！`,
      confirmText: '删除',
      danger: true,
    }))) return;
    const r = await api('/plugin-api/slang/entries/batch', 'POST', { action: 'delete', ids });
    setSlangMsg(r.ok ? `✅ 已删除 ${r.removedCount} 条已拒绝` : ('❌ ' + (r.error || '失败')), r.ok);
    if (r.ok) { slangSelected.clear(); refreshSlang(); }
  });
  document.getElementById('slangBatchRestore').addEventListener('click', async () => {
    const ids = selectedIdsForStatus('rejected');
    if (!ids.length) { await alertBox({ message: '请先勾选要恢复的已拒绝词条', type: 'warning' }); return; }
    let okCount = 0;
    for (const id of ids) {
      const r = await api('/plugin-api/slang/entries/update', 'POST', { id, status: 'candidate' });
      if (r.ok) okCount++;
    }
    setSlangMsg(`✅ 已恢复 ${okCount}/${ids.length} 条为候选`);
    if (okCount) { slangSelected.clear(); refreshSlang(); }
  });

  // 手动添加：弹窗打开 → 填词条/含义 → 保存（旧的「添加入库」按钮改为弹窗里的提交）。
  // 按钮在表格自带工具栏里，每次刷新都会重建，所以用 document 级委托。
  const addOverlay = document.getElementById('slangAddOverlay');
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest('[data-slang-add]')) return;
    for (const id of ['slangContent', 'slangMeaning', 'slangUsage', 'slangExample']) document.getElementById(id).value = '';
    openModal(addOverlay);
    document.getElementById('slangContent').focus();
  });
  document.getElementById('slangAddCancel').addEventListener('click', () => closeModal(addOverlay));
  wireModal(addOverlay, { onClose: () => {} });
  document.getElementById('slangAdd').addEventListener('click', async () => {
    const content = document.getElementById('slangContent').value.trim();
    const meaning = document.getElementById('slangMeaning').value.trim();
    const usage = document.getElementById('slangUsage').value.trim();
    const example = document.getElementById('slangExample').value.trim();
    const msg = document.getElementById('slangAddMsg');
    if (!content) { msg.textContent = '词条不能为空'; msg.className = 'modal-status err'; return; }
    const r = await api('/plugin-api/slang/entries', 'POST', { content, meaning, usage, example });
    if (!r.ok) { msg.textContent = '❌ ' + (r.error || '失败'); msg.className = 'modal-status err'; return; }
    msg.textContent = '';
    closeModal(addOverlay);
    setSlangMsg(`✅ 已添加「${content}」`, true);
    refreshSlang();
  });

  document.getElementById('slangExtract').addEventListener('click', async () => {
    const r = await api('/plugin-api/slang/learn/extract', 'POST', {});
    setSlangMsg(r.ok ? '✅ 已触发提取' : ('❌ ' + (r.error || '失败')), r.ok);
  });
  document.getElementById('slangResearch').addEventListener('click', async () => {
    const r = await api('/plugin-api/slang/learn/research', 'POST', {});
    setSlangMsg(r.ok ? ('✅ 已触发研究 ' + r.count + ' 条') : ('❌ ' + (r.error || '失败')), r.ok);
  });
  setting('slangConfigSave').addEventListener('click', async () => {
    const save = setting('slangConfigSave');
    save.disabled = true;
    const r = await api('/api/plugins/slang/config', 'PATCH', {
      config: {
      enabled: getSwitch(setting('slangEnabled')),
      extractMinMessages: Number(setting('slangExtractMin').value) || 10,
      extractCooldownMs: Number(setting('slangCooldown').value) || 300000,
      inferenceThresholds: setting('slangThresholds').value.split(/[,，\s]+/).map(Number).filter(Boolean),
      injectMax: Number(setting('slangInjectMax').value) || 8,
      autoResearch: getSwitch(setting('slangAutoResearch')),
      maxEntries: slangConfigCache.maxEntries ?? 2000,
      },
    }).catch(error => ({ok:false, error:error.message})).finally(() => { save.disabled = false; });
    const msg = setting('slangConfigMsg');
    msg.textContent = r.ok ? '✅ 已保存' : ('❌ ' + (r.error || '失败'));
    msg.className = r.ok ? 'form-actions-status ok' : 'form-actions-status err';
    if (r.ok) {
      closeModal(configDialog);
      setSlangMsg('黑话配置已保存', true);
      void refreshSlang();
    }
  });

  // 编辑/确认弹窗：DOM 在 index.html，启动即存在；init 只跑一次。
  slangModalNode('slangModalDirectConfirm').addEventListener('click', async () => {
    if (!slangModalId) return;
    const payload = readSlangModalPayload();
    if (!payload.meaning) { await alertBox({ message: '请先填写含义，确认后才会注入 AI 上下文', type: 'warning' }); return; }
    const e = slangEntriesCache.find((x) => x.id === slangModalId);
    if (!e) return;
    // 确认与编辑都走 entries：确认用 batch 动作（带含义校验），编辑走 update。
    const r2 = slangModalMode === 'confirm'
      ? await api('/plugin-api/slang/entries/batch', 'POST', { action: 'confirm', ids: [e.id], patch: payload })
      : await api('/plugin-api/slang/entries/update', 'POST', { id: e.id, ...payload });
    if (!r2.ok) await alertBox({ message: r2.error || '保存失败', type: 'danger' });
    setSlangMsg(r2.ok ? (slangModalMode === 'confirm' ? '✅ 已确认转正' : '✅ 已保存') : ('❌ ' + (r2.error || '失败')), r2.ok);
    closeSlangModal();
    refreshSlang();
  });
  slangModalNode('slangModalSendResearch').addEventListener('click', async () => {
    if (!slangModalId) return;
    const r = await api('/plugin-api/slang/learn/research', 'POST', { ids: [slangModalId] });
    setSlangMsg(r.ok ? `✅ 已送「${slangEntriesCache.find((x) => x.id === slangModalId)?.content || ''}」到 DSH 深度联网研究，稍后刷新查看结果` : ('❌ ' + (r.error || '失败')), r.ok);
    closeSlangModal();
    refreshSlang();
  });
  slangModalNode('slangModalCancel').addEventListener('click', closeSlangModal);
  // 右上角的 × 与「取消」走同一条路：遮罩打开时会被搬到父文档，这条监听挂在遮罩本身上才稳。
  slangModalNode('slangModalOverlay').addEventListener('click', (event) => {
    const hit = event.target instanceof Element ? event.target.closest('[data-modal-close]') : null;
    if (hit) closeSlangModal();
  });
  wireModal(slangModalNode('slangModalOverlay'), { closeOnEscape: false });

  onPageRefresh('slang', () => { refreshSlang(); });
  // 不在后台定时重画表格：分页与搜索状态活在 DOM 上，定时重建会把用户翻到的页打回第一页。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshSlang();
  });
  refreshSlang();
}

// 插件页就是这一张页面：模块加载即初始化（系统页面由路由器调 init，这里没有路由器）。
init();

