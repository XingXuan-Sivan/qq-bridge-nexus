// 运行总览：六块里的交互与首次加载都归本页；摘要指标、活动日志、模式按钮的
// 「当前状态」仍由 app.js 的全局 refresh() 写入（见 docs/PLUGIN_ROADMAP.md §8.7）。
// 页面只在进入 / 写操作成功后用 console:refresh-status 请 app 立刻补一次，
// 不自己重复实现状态读取，避免两套轮询互相覆盖。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { getCurrentPage, onPageRefresh, onPageRoute, setConsolePage, setPageLeaveGuard } from '../../js/router.js';
import { tzOptionsHtml, tzSet } from '../../js/timezone.js';
import { setMsg } from '../../components/message/message.js';
import { getSwitch, renderFields, setSelectOptions, setSwitch } from '../../components/form/form.js';
import { initTimeFields, timeFieldHtml } from '../../components/time/time.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { initTabs, tabsHtml } from '../../components/tabs/tabs.js';
import { askLeaveWithUnsaved, createSaveDock } from '../../components/action-dock/save-dock.js';
import { DOCK_ICONS } from '../../components/action-dock/action-dock.js';
import { CONFIG_FIELDS } from './fields.js';
import { loadPlatforms, registryMeta } from '../../js/registry.js';
import { init as initAccessPage, loadSecurity, securitySection, tokenSection } from './access-section.js';
import { globalAccessSection, mountGlobalAccess, refreshGlobalAccess, saveGlobalAccess } from '../sessions/page.js';
import { initVoiceSection } from './voice-section.js';
import { initMessageInjectSection, loadMessageInject, messageInjectSection } from './inject-section.js';
import { initMediaSection, loadMedia, mediaSection } from './media-section.js';
import { mountCompact, compactSection } from './compact.js';
import { cardHtml } from '../../components/card/card.js';
import { confirmBox } from '../../components/message-box/message-box.js';
import { mountAgentModel } from '../../components/agent-model/agent-model.js';
import { mountPricingPanel } from '../../components/pricing-panel/pricing-panel.js';

const $ = (id) => document.getElementById(id);
const requestStatusRefresh = () => document.dispatchEvent(new Event('console:refresh-status'));
// 页面级保存条：init() 里创建；模块级只是为了 refreshOverviewPage 也能看到它。
let saveBar = null;
let compactPanel = null;
let pricingPanel = null;

// 丢弃未保存的修改后，必须把控件恢复成服务端的值——只重置基线的话，用户切回来仍会看到刚才丢弃的编辑。
// 重读完成后 saveBar.adoptIfPristine() 会用服务端值重拍基线（reset() 已清掉 touched 标记）。
async function reloadConfigSections() {
  await Promise.allSettled([loadSecurity(), loadRoleDefault(), loadPersonaSettings(), loadAgentSection(), loadPermission(), loadMessageInject(), loadMedia(), refreshGlobalAccess()]);
  compactPanel?.load();
  void pricingPanel?.load();
  requestStatusRefresh();
  if (saveBar) saveBar.adoptIfPristine();
}

// ── 页面级保存分区 ──────────────────────────────────────────────────────────
// 只有「改完该整页一起保存」的表单才注册到这里；表格型数据（管理员、定时静默、
// 工具开关、平台行为）单独保存，不跟页面级保存绑在一起——否则一项失败就得全部重来。
/**
 * 权限条目下拉：条目名与显示名都来自 `/api/config/permission`（执行体提供的目录），
 * 与「会话详情 › 权限条目」读的是同一份目录。`blankLabel` 给「不指定」留一个空值选项。
 */
function fillPermissionOptions(id, options, labels, current, blankLabel) {
  const select = document.getElementById(id);
  if (!select) return;
  const mapped = (Array.isArray(options) ? options : []).map((item) => ({
    value: item.value,
    label: labels?.[item.value] || item.name || item.value,
  }));
  if (blankLabel) mapped.unshift({ value: '', label: blankLabel });
  setSelectOptions(select, mapped, current ?? select.value);
}

const PERMISSION_BLANK_DEFAULT = '不指定（跟随执行体默认）';
const PERMISSION_BLANK_PANIC = '不指定（按默认条目）';

async function loadPermission() {
  try {
    const r = await api('/api/config/permission');
    if (r.ok === false) throw new Error(r.error || '读取失败');
    const p = r.permission ?? {};
    fillPermissionOptions('permissionDefault', r.options, r.labels, p.default ?? '', PERMISSION_BLANK_DEFAULT);
    fillPermissionOptions('permissionPanic', r.options, r.labels, p.panic ?? '', PERMISSION_BLANK_PANIC);
    setMsg('permissionMsg', '');
    if (saveBar) saveBar.adoptIfPristine();
  } catch (error) {
    setMsg('permissionMsg', `读取权限配置失败：${error?.message ?? error}`, 'err');
  }
}

const permissionSection = {
  id: 'permission',
  label: '权限条目',
  read: () => ({
    default: document.getElementById('permissionDefault')?.value || '',
    panic: document.getElementById('permissionPanic')?.value || '',
  }),
  save: async (value) => {
    const r = await api('/api/config/permission', 'POST', value);
    if (r.ok === false) return { ok: false, message: r.error || '保存失败' };
    // 执行体可能刚换过目录：按响应把选项与选中项重铺一次，避免界面停在旧目录上。
    fillPermissionOptions('permissionDefault', r.options, r.labels, r.permission?.default ?? value.default, PERMISSION_BLANK_DEFAULT);
    fillPermissionOptions('permissionPanic', r.options, r.labels, r.permission?.panic ?? value.panic, PERMISSION_BLANK_PANIC);
    requestStatusRefresh();
    return { ok: true, message: '已保存，立即生效' };
  },
};

const personaSettingsSection = {
  id: 'personaSettings',
  label: '人格提示词',
  // 注入上限已经归「注入块」页管（core-persona 块），这里只剩「保存人格卡后怎么生效」。
  read: () => ({
    saveApply: document.querySelector('input[name="personaSaveApply"]:checked')?.value || 'nextWake',
  }),
  save: async (value) => {
    const r = await api('/api/roles/limit', 'POST', value);
    if (r.ok === false) return { ok: false, message: r.error || '保存失败' };
    const applyText = r.saveApply === 'immediate' ? '立即生效' : '下次唤醒时生效';
    return { ok: true, message: `已保存：人格卡保存后${applyText}` };
  },
};

// 静态块按字段规格渲染：页面只留卡片与宿主，控件不再手写。
// bare 块（摘要指标）自带卡片外观，直接灌 HTML，不套字段外壳。
function renderOverviewFieldGroups() {
  document.querySelectorAll('[data-overview-fields]').forEach((host) => {
    const spec = CONFIG_FIELDS[host.dataset.overviewFields];
    if (!spec) return;
    if (spec.bare) { host.innerHTML = spec.html; return; }
    renderFields(host, spec.fields, { columns: 1 });
  });
}

// ── 定时静默（运行总览 → 静默开关） ─────────────────────────────────────────
// 判断、执行都在桥接（src/silence-schedule.js）；这里只负责编辑和展示。
const SILENCE_W = ['', '一', '二', '三', '四', '五', '六', '日'];
let silenceState = null;
let silenceDraft = [];

// 时段行的三个小图标/开关片段：时间用项目自带的时间组件（文本框 + 时钟按钮 + 隐藏原生输入），
// 启用与「跳过法定节假日」都用 role=switch（点击委托由 init() 里对 #section-overview 的 bindSwitches 负责）。
const SILENCE_TRASH = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.6h10M6.3 4.6V3.1h3.4v1.5M4.9 4.6l.6 8.3h5l.6-8.3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function silenceSwitch(field, silKey, on, onLabel, offLabel) {
  return `<button type="button" class="field-switch" role="switch" data-field="${field}" data-sil="${silKey}"`
    + ` data-on-label="${esc(onLabel)}" data-off-label="${esc(offLabel)}" aria-checked="${on ? 'true' : 'false'}">`
    + `<span class="field-switch-track" aria-hidden="true"></span><span>${esc(on ? onLabel : offLabel)}</span></button>`;
}

function silenceTime(id, silKey, value, label) {
  return timeFieldHtml({ id, value, label, attrs: { 'data-sil': silKey } });
}

function readSilenceRows() {
  return [...document.querySelectorAll('#silenceRanges [data-sil-row]')].map((row) => {
    const q = (sel) => row.querySelector(sel);
    const days = q('[data-sil="days"]').value;
    return {
      id: row.dataset.silRow,
      enabled: getSwitch(q('[data-sil="enabled"]')),
      name: q('[data-sil="name"]').value.trim(),
      start: q('[data-sil="start"]').value,
      end: q('[data-sil="end"]').value,
      days,
      weekdays: [...row.querySelectorAll('[data-sil-wd]')].filter((c) => c.checked).map((c) => Number(c.dataset.silWd)),
      skipHolidays: getSwitch(q('[data-sil="skipHolidays"]')),
    };
  });
}

function silenceRowHtml(r, index) {
  return {
    attrs: { 'data-sil-row': r.id || '', 'data-sil-index': String(index), class: r.enabled ? '' : 'off' },
    cells: [
      silenceSwitch('silEnabled', 'enabled', !!r.enabled, '开', '关'),
      `<input type="text" data-sil="name" value="${esc(r.name || '')}" placeholder="上午高峰" aria-label="时段名称">`,
      silenceTime(`silStart_${r.id || index}`, 'start', r.start, '开始时间'),
      silenceTime(`silEnd_${r.id || index}`, 'end', r.end, '结束时间'),
      `<div class="silence-days">
        <select data-sil="days" aria-label="哪些天">${[['every', '每天'], ['workdays', '工作日'], ['weekend', '周末'], ['custom', '自选']].map(([v, l]) => `<option value="${v}" ${r.days === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <span data-sil-custom ${r.days === 'custom' ? '' : 'hidden'}>${[1, 2, 3, 4, 5, 6, 7].map((d) => `<label class="sched-chip ${(r.weekdays || []).includes(d) ? 'on' : ''} tight"><input type="checkbox" data-sil-wd="${d}" ${(r.weekdays || []).includes(d) ? 'checked' : ''}> ${SILENCE_W[d]}</label>`).join('')}</span>
      </div>`,
      silenceSwitch('silSkipHolidays', 'skipHolidays', !!r.skipHolidays, '跳过节假日', '不跳过'),
      `<button type="button" class="btn-icon" data-sil-del aria-label="删除这个时间段" title="删除这个时间段">${SILENCE_TRASH}</button>`,
    ],
  };
}

function renderSilenceRanges() {
  const box = $('silenceRanges');
  if (!box) return;
  // 与其他页一致：统一 data-table（工具栏、搜索、分页、表头样式）。
  // 行内是时间/开关/下拉等活控件，重绘后重新 initDataTables 与时间组件。
  box.innerHTML = dataTableHtml({
    columns: [
      { label: '启用', width: '84' },
      { label: '名称', width: '150' },
      { label: '开始', width: '132' },
      { label: '结束', width: '132' },
      { label: '哪些天' },
      { label: '跳过节假日', width: '124' },
      { label: '操作', width: '64' },
    ],
    rows: silenceDraft.map(silenceRowHtml),
    pageSize: 10,
    search: { placeholder: '搜索时段名称' },
    meta: `共 ${silenceDraft.length} 个时段`,
    actions: '<button type="button" class="btn small" id="silenceAdd">＋ 添加时间段</button>'
      + '<button type="button" class="btn small" id="silencePeak">一键填入高峰时段</button>'
      + '<button type="button" class="btn small primary" id="silenceSave">保存定时静默</button>',
    empty: '还没有时间段。点「＋ 添加时间段」，或者「一键填入高峰时段」。',
  });
  initDataTables(box);
  initTimeFields(box);
}

function renderSilence() {
  const r = silenceState;
  if (!r) return;
  setSwitch($('silenceEnabled'), !!r.config.enabled);
  tzSet($('silenceTz'), r.config.timezone);
  renderSilenceRanges();
  renderManualSilence(r.manualSilence);
  const pill = $('silenceStatePill');
  if (r.manual) { pill.textContent = '静默中 · 手动'; pill.className = 'tag tag--danger'; }
  else if (r.active) { pill.textContent = `静默中 · 定时（${r.active.name}），到 ${r.active.untilText}`; pill.className = 'tag tag--danger'; }
  else if (r.override) { pill.textContent = `正常 · 本段已临时恢复，到 ${r.override.untilText}`; pill.className = 'tag tag--primary'; }
  else { pill.textContent = '正常'; pill.className = 'tag tag--success'; }
  const up = (r.upcoming || []).slice(0, 4).map((x) => `${x.name} ${x.startText.replace(/（.*）/, '')}–${x.endText.slice(11)}`);
  $('silenceUpcoming').textContent = r.config.enabled
    ? (up.length ? `接下来：${up.join('；')}` : '接下来 14 天没有静默时段')
    : '定时静默未开启';
}

const MANUAL_SILENCE_DEFAULT = { mode: 'full', stages: { passive: true, proactive: true, scheduledAi: true, scheduledText: true, pluginTasks: true }, adminApplies: false, recordMessages: true, catchUp: true };

function manualDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '刚刚';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分钟` : `${hours} 小时`;
}

function readManualSilencePolicy() {
  const mode = document.querySelector('input[name="manualSilenceMode"]:checked')?.value === 'sendOnly' ? 'sendOnly' : 'full';
  const stages = {};
  document.querySelectorAll('#manualSilenceStages input[type="checkbox"]').forEach((c) => { stages[c.value] = c.checked; });
  return {
    mode,
    stages,
    adminApplies: !!getSwitch($('manualAdminApplies')),
    recordMessages: !!getSwitch($('manualRecordMessages')),
    catchUp: !!getSwitch($('manualCatchUp')),
  };
}

function renderManualSilence(silent) {
  const p = silent || MANUAL_SILENCE_DEFAULT;
  document.querySelectorAll('input[name="manualSilenceMode"]').forEach((c) => { c.checked = c.value === (p.mode || 'full'); });
  document.querySelectorAll('#manualSilenceStages input[type="checkbox"]').forEach((c) => { c.checked = (p.stages || MANUAL_SILENCE_DEFAULT.stages)[c.value] !== false; });
  setSwitch($('manualAdminApplies'), p.adminApplies === true);
  setSwitch($('manualRecordMessages'), p.recordMessages !== false);
  setSwitch($('manualCatchUp'), p.catchUp !== false);
  const active = !!silent;
  const toggle = $('silentToggle');
  toggle.textContent = active ? '关闭手动静默' : '开启手动静默';
  toggle.disabled = false;
  $('silentApply').disabled = !active;
  $('manualSilenceNote').textContent = active
    ? '手动静默已锁定：只有 owner 能在控制台关闭；管理员不能开启或关闭。'
    : '开启后 AI 按下面的策略停手，直到你关闭手动静默；owner 私聊始终例外。';
  $('manualSilenceElapsed').textContent = active
    ? `已静默 ${manualDuration(silent.elapsedMs)} · 直到关闭手动静默${silent.locked ? ' · 已锁定' : ''}`
    : '未开启手动静默。';
}


async function refreshSilence() {
  try {
    const r = await api('/api/silence');
    if (!r.ok) return;
    silenceState = r;
    silenceDraft = r.config.ranges.map((x) => ({ ...x }));
    renderSilence();
  } catch {}
}

// ── 发言上限已归平台调度段（平台详情 › 调度机制 › 预算），这里只留只读的拦截计数 ──

// ── 人格卡保存后的生效方式（注入上限已移到「注入块」页的 core-persona 块）──────
async function loadPersonaSettings() {
  const r = await api('/api/roles/limit');
  const apply = r?.persona?.saveApply === 'immediate' ? 'immediate' : 'nextWake';
  document.querySelectorAll('input[name="personaSaveApply"]').forEach((el) => {
    el.checked = el.value === apply;
  });
}

// ── 默认人格（config.json 的 role.default）────────────────────────────────────
async function loadRoleDefault() {
  const select = $('roleDefaultSelect');
  if (!select) return;
  const [cfg, catalog] = await Promise.all([
    api('/api/config/role-default'),
    api('/api/personas').catch(() => null),
  ]);
  const current = cfg?.value ?? '';
  const items = Array.isArray(catalog?.items) ? catalog.items : [];
  // 统一目录里本地卡的 uid 是 local:<名字>，写回 role.default 只写名字；
  // 外部卡写 provider:id，注入时读缓存。这样默认人格可以直接选外部卡。
  const valueOf = (item) => (item.source === 'local' ? item.id : item.uid);
  const locals = items.filter((item) => item.source === 'local');
  const providers = items.filter((item) => item.source !== 'local');
  const options = locals.length
    ? locals.map((item) => ({ value: valueOf(item), label: item.name }))
    : (cfg?.options ?? []).map((name) => ({ value: name, label: name }));
  const externals = providers.length
    ? providers.map((item) => ({ value: valueOf(item), label: `${item.name}（外部 · ${item.provider}）` }))
    : (cfg?.external ?? []).map((name) => ({ value: name, label: `${name}（外部）` }));
  select.innerHTML = '<option value="">不挂人格卡</option>'
    + options.map((item) => `<option value="${esc(item.value)}">${esc(item.label)}</option>`).join('')
    + (externals.length
      ? '<optgroup label="外部人格">'
        + externals.map((item) => `<option value="${esc(item.value)}">${esc(item.label)}</option>`).join('')
        + '</optgroup>'
      : '');
  if (current && ![...options, ...externals].some((item) => item.value === current)) {
    select.insertAdjacentHTML('beforeend', `<option value="${esc(current)}">${esc(current)}</option>`);
  }
  select.value = current;
}

const roleDefaultSection = {
  id: 'roleDefault',
  label: '默认人格',
  read: () => ({ value: $('roleDefaultSelect')?.value ?? '' }),
  save: async (value) => {
    const next = String(value?.value ?? '').trim();
    // 外部卡走统一目录接口（带 provider:id），本地卡仍走原来的 role-default。
    const r = next.includes(':')
      ? await api('/api/personas/default', 'POST', { uid: next })
      : await api('/api/config/role-default', 'POST', { value: next });
    if (!r?.ok) return { ok: false, message: r?.error || '保存失败' };
    await loadRoleDefault();
    return { ok: true, message: r.message || '已保存，下一条消息生效' };
  },
};

// ── Agent 平台（默认平台 / 探活 / 模型与思考强度）────────────────────────────
// 配置面（`runtime.defaultAgent`）与运行期（`/api/status` 的 `agent`）是两个事实：
// 换默认只落盘，本进程装配的 Agent 平台在重启前不变 —— 这一点写在选择框的提示里；
// 当下的连通结论由动作条里的「探活」现场问一次。
// 模型控件与默认平台同住一张卡：下拉选哪个平台，下面就摆哪个平台的模型目录。
let agentState = { runtime: null, status: null };
let agentModel = null; // 当前挂着的模型控件句柄（换平台时先解绑再重挂）

function agentEntries() {
  return (registryMeta().platforms ?? []).filter((item) => item.side === 'agent');
}

/** 本进程正在装配的 Agent 平台：配置面没选时，模型控件退回到它。 */
function runningAgentOf() {
  return agentState.status?.agent ?? { id: '', label: '', mode: '', ready: false };
}

/**
 * 模型与思考强度：跟着这张卡里选中的平台走。
 *
 * 不写死平台：平台由注册表条目决定；没声明 `models` 能力位时只少这段控件，
 * 卡片本身（平台选择 / 探活）照常可用。
 * 控件 id 用 agentModel* 前缀，与平台详情里的 platformModel* 同名不撞。
 */
function syncAgentModelCard(agentId) {
  const host = $('agentModelMount');
  if (!host) return;
  // 换平台等于换一份控件：先解绑上一份的委托，否则同一个宿主会多次触发保存。
  agentModel?.destroy();
  agentModel = null;
  host.innerHTML = '';
  const target = agentEntries().find((item) => item.id === agentId) ?? null;
  if (!target || !(target.capabilities ?? []).includes('models')) return;
  agentModel = mountAgentModel(host, {
    agentId: target.id,
    config: target.config ?? {},
    prefix: 'agent',
    // 卡片只有「刷新 / 探活 / 保存」三个按钮，动作条由字段表统一出，组件不再自带一套。
    actions: false,
    toast: false,
    // 提示条提到整张卡最上面（在「默认平台」之前）：目录状态、看图降级要先读到。
    noticesHost: $('agentNoticeMount'),
    onStatus: (text, kind) => setMsg('agentMsg', text, kind),
    // 默认模型一换，价目表的匹配结论就变了（有价 / 待补价），所以当场重读一次。
    onSaved: () => void pricingPanel?.load({ force: true }),
  });
}

/** 重读这张卡：注册表条目、运行期事实与模型目录一起刷新；失败时返回 false（状态位已写好）。 */
async function loadAgentSection() {
  const select = $('agentDefaultSelect');
  if (!select) return false;
  try {
    const [runtime, status] = await Promise.all([
      api('/api/config/runtime'),
      api('/api/status').catch(() => null),
    ]);
    agentState = { runtime, status };
    await loadPlatforms({ force: true });
    const entries = agentEntries();
    const current = runtime?.runtime?.defaultAgent ?? '';
    select.innerHTML = entries
      .map((item) => `<option value="${esc(item.id)}">${esc(item.label || item.id)}${item.active ? '（当前运行）' : ''}</option>`)
      .join('');
    // 配置面选的 Agent 平台已经不在注册表里（拆了目录 / 没装）/ 或注册表还没回来：把原值补进下拉，不默认成别人。
    if (current && !entries.some((item) => item.id === current)) {
      select.insertAdjacentHTML('beforeend', `<option value="${esc(current)}">${esc(current)}（未注册）</option>`);
    }
    if (current) select.value = current;
    select.disabled = !entries.length;
    for (const id of ['agentSave', 'agentRefresh', 'agentProbe']) {
      const button = $(id);
      if (button) button.disabled = !entries.length;
    }
    // 模型控件跟着这里选中的平台：配置面没选就退回当前在跑的那个。
    syncAgentModelCard(select.value || runningAgentOf().id);
    setMsg('agentMsg', '');
    return true;
  } catch (error) {
    setMsg('agentMsg', `读取 Agent 平台失败：${error?.message ?? error}`, 'err');
    return false;
  }
}

/** 刷新这张卡：平台清单、运行期事实与模型目录一起重读（没保存的选择会被服务端值覆盖）。 */
async function refreshAgentCard() {
  const button = $('agentRefresh');
  if (button) button.disabled = true;
  setMsg('agentMsg', '刷新中…');
  try {
    if (!(await loadAgentSection())) return;
    // 目录读口有 30 秒缓存：点「刷新」就是要拿这一次的结论，所以强制重读一遍。
    await agentModel?.refresh({ announce: true });
    setMsg('agentMsg', '已刷新');
  } finally {
    if (button) button.disabled = !agentEntries().length;
  }
}

/**
 * 探活选中的平台：结论只写进状态位，不改任何配置。
 * 写口与平台详情页同一个（`agentProbes` 记在服务端），所以两边点出来的结论一致。
 */
async function probeAgent() {
  const wanted = $('agentDefaultSelect')?.value ?? '';
  if (!wanted) {
    setMsg('agentMsg', '先选一个 Agent 平台', 'err');
    return;
  }
  const button = $('agentProbe');
  if (button) button.disabled = true;
  setMsg('agentMsg', '探活中…');
  try {
    const r = await api(`/api/platforms/registry/agent/${encodeURIComponent(wanted)}/probe`, 'POST', {});
    if (!r?.ok) throw new Error(r?.error || '未知错误');
    const ok = r.probe?.ok === true;
    setMsg('agentMsg', ok ? `${wanted} 探活通过` : `${wanted} 探活未通过：${r.probe?.error || '未响应'}`, ok ? '' : 'err');
    showConsoleToast(ok ? `${wanted} 探活通过` : `${wanted} 探活未通过`);
  } catch (error) {
    setMsg('agentMsg', `探活失败：${error?.message ?? error}`, 'err');
  } finally {
    if (button) button.disabled = !agentEntries().length;
  }
}

/**
 * 保存这张卡：默认 Agent 平台与模型设置各走各的写口。
 *
 * 默认平台只落盘（服务端先预检探活），本进程不换装配；默认平台没变就不碰那个写口，
 * 平台没声明 models 能力位时只保存默认平台。两个写口都失败 / 都取消时才回到未保存状态。
 */
async function saveAgent() {
  const wanted = $('agentDefaultSelect')?.value ?? '';
  if (!wanted) {
    setMsg('agentMsg', '先选一个 Agent 平台', 'err');
    return;
  }
  const buttons = ['agentSave', 'agentRefresh', 'agentProbe'].map((id) => $(id)).filter(Boolean);
  buttons.forEach((button) => { button.disabled = true; });
  setMsg('agentMsg', '保存中…');
  try {
    const current = agentState.runtime?.runtime?.defaultAgent ?? '';
    const label = agentEntries().find((item) => item.id === wanted)?.label || wanted;
    let restart = false;
    if (wanted !== current) {
      const r = await api('/api/config/runtime', 'POST', { defaultAgent: wanted });
      if (!r?.ok) throw new Error(r?.error || '默认 Agent 平台未保存');
      restart = r.requiresRestart === true;
    }
    const saved = agentModel ? await agentModel.save() : { ok: true };
    // 重读放在写状态位之前：loadAgentSection 会把上一次的状态文字清掉。
    await loadAgentSection();
    if (!saved.ok) {
      // 平台那一半已经落盘了：分开说，不把两个写口的结果混成一句。
      const head = restart ? `默认 Agent 平台已改为 ${label}，重启桥接后生效；` : '';
      setMsg('agentMsg', `${head}${saved.message || '模型设置未保存'}`, saved.canceled ? '' : 'err');
      return;
    }
    const modelNote = saved.message ? `；${saved.message}` : '';
    setMsg('agentMsg', restart
      ? `已把默认 Agent 平台改为 ${label}，重启桥接后生效${modelNote}`
      : `已保存${modelNote}`);
    if (restart) showConsoleToast(`已设为默认 Agent 平台 ${label}，重启桥接后生效`, 'success');
  } catch (error) {
    // 失败保留用户选的那个值（他要的就是这个），只把原因写出来。
    setMsg('agentMsg', `保存失败：${error?.message ?? error}`, 'err');
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

// 五个水平分区：标签条由 components/tabs 生成，面板在 page.html 里用 [data-config-panel] 声明。
const CONFIG_TABS = [
  { id: 'runtime', label: '行为与模型' },
  { id: 'access', label: '准入' },
  { id: 'security', label: '安全' },
  { id: 'voice', label: '扩展功能' },
];
const CONFIG_TAB_KEY = 'qq-console:tab:config';
let configTabs = null;

function onConfigTab(name) {
  // 权限卡的数据原本没人读：切到「安全」时补一次，避免卡片一会儿空一会儿有值。
  if (name === 'security') void loadPermission();
}

function selectConfigTab(name) {
  configTabs?.select(name);
}

// ── 卡片外壳 ────────────────────────────────────────────────────────────────
// 卡片一律由 components/card 的 cardHtml 生成：page.html 只留每个标签面板的宿主，
// 标题、副标题（data-note）、说明段与卡头按钮都在这里声明。
// body 里只放挂载点（[data-overview-fields] / [data-access-fields] / [data-config-compact]），
// 控件仍由 fields 规格渲染，页面不手写。
const CONFIG_CARDS = {
  configRuntimeCards: [
    {
      id: 'section-agent',
      title: 'Agent 平台',
      note: '默认平台重启生效 · 模型下一条消息生效',
      description: '桥接装配的 Agent 平台（<code>config.json</code> 的 <code>platforms.active.agent</code>）与它的模型设置。'
        + '改<b>默认 Agent 平台</b>只落盘，本进程仍装配原来那个，重启桥接后才换过去；'
        + '「探活」现场问一次选中的平台，只写结论、不改配置；'
        + '模型选项跟着这里选中的平台走，平台没声明模型能力时只少这一段控件。',
      // agentNoticeMount 是模型控件的提示条空位（目录状态 / 第三方 / 看图降级）：
      // 放在「默认平台」之前，提示条就停在整张卡的最上面，不会被下拉挤到下面。
      body: '<div id="agentNoticeMount"></div><div data-overview-fields="agent"></div>'
        + '<div id="agentModelMount"></div><div data-overview-fields="agentActions"></div>',
    },
    {
      id: 'section-personabehavior',
      title: '人格与行为',
      note: '下一条消息生效',
      body: '<div data-overview-fields="roleDefault"></div>'
        + '<div data-overview-fields="personaSettings"></div>',
    },
    {
      id: 'section-sendlimit',
      title: '发言上限',
      note: '按平台设置',
      description: '账号级上限已经归到平台详情 ›「调度机制」页的「预算」里：每个平台一套，填 0 表示不限。'
        + '这里只显示最近 24 小时有没有被拦。',
      body: '<div class="meta" id="sendLimitHits">最近 24 小时没有被拦过</div>',
    },
    {
      id: 'section-compact-config',
      title: '上下文压缩',
      note: '保存后下一轮结束时生效',
      body: '<div data-config-compact></div>',
    },
    {
      id: 'section-pricing',
      title: '价目表',
      note: '内置官方价 → 平台申报 → 本机覆盖',
      description: '跟随全局配置里的默认模型：模型换了价目表就跟着换，不在这里选平台或模型。'
        + '表里是空闲时段单价；高峰时段、星期与倍数按行走「操作 › 编辑高峰」改，'
        + '写进本机覆盖层，不动平台申报。',
      body: '<div data-config-pricing></div>',
    },
    {
      id: 'section-update',
      title: '版本与更新',
      note: '更新只换代码，不动 state/',
      description: '系统版本只有一个来源：仓库根目录 <code>package.json</code>。'
        + '「检查更新」看远端跟踪分支 tip 的版本，「更新」只做一次安全快进——'
        + '有未提交的已跟踪改动、或本地有提交时会被直接拒绝；不装依赖、不碰 <code>state/</code>。'
        + '更新完需要重启桥接，正在跑的那个进程不会自己换代码。',
      body: '<div id="systemUpdateBox"><div class="meta" id="systemUpdateMsg">还没检查过。</div></div>'
        + '<div class="row row-actions"><button class="btn small" type="button" id="systemUpdateCheck">检查更新</button>'
        + '<button class="btn small primary" type="button" id="systemUpdateApply" disabled>更新</button></div>',
    },
  ],
  configSecurityCards: [
    {
      title: '所有者与管理员',
      description: '按会话的准入（被动 / 主动、黑名单）已迁到「会话与审批」页，每行点「管理」直接改；这里保留所有者与管理员列表。'
        + '<strong>所有者</strong>（owner）按地址识别（平台 + 账号 + id），全局唯一、拥有最高权限，可在自己的私聊里审批；'
        + '<strong>管理员</strong>是另一组按人配置的权限，只在各自私聊生效。',
      body: '<div data-access-fields="whitelist"></div>',
    },
    {
      id: 'section-permission',
      title: '权限条目',
      note: '保存后立即生效',
      description: '这里只选新建会话默认用哪一条权限条目：条目由执行体提供（名字与解释都在执行体那一侧），'
        + '控制台只负责把名字下发；某个会话要单设就在「会话详情 › 权限条目」里改。',
      body: '<div data-overview-fields="permission"></div>',
    },
    {
      title: '访问令牌',
      note: '保存后立即生效',
      body: '<div data-access-fields="token"></div>',
    },
    {
      title: '安全提示',
      body: '<div data-access-fields="security"></div>',
    },
  ],
  configAccessCards: [
    {
      title: '全局准入',
      description: '这份名单是全局总闸门，会话内勾选改的也是它。',
      // 卡头右侧：保存状态与保存按钮；id 与原来一致，init() 里的监听按 id 取节点。
      // 仍用 .row-actions 包一层（原结构如此）：cardHtml 的 actions 落在 .row 里，
      // 而窄屏下 .row>.meta 会被强制换行，包一层能保持状态文字与按钮同一行。
      actions: '<div class="row-actions">'
        + '<span class="meta" id="globalAccessSaveMsg" role="status"></span>'
        + '<button class="btn primary" type="button" id="globalAccessSave">保存准入</button>'
        + '</div>',
      body: '<div data-sessions-access></div>',
    },
    {
      id: 'section-silent',
      title: '静默与发言限制',
      body: '<div data-overview-fields="silence"></div>',
    },
  ],
};

// ── 版本与更新 ──────────────────────────────────────────────────────────────
// 只用一个接口：GET 读状态、POST 做一次安全快进；结果都写回卡片里那一行提示。
let systemUpdateInfo = null;

async function checkSystemUpdate() {
  const msg = $('systemUpdateMsg');
  const apply = $('systemUpdateApply');
  if (msg) msg.textContent = '正在检查…';
  if (apply) apply.disabled = true;
  try {
    const data = await api('/api/system/update');
    systemUpdateInfo = data;
    if (msg) {
      if (data.canUpdate) msg.innerHTML = `当前 <b>${esc(data.current)}</b>，远端 <b>${esc(data.latest)}</b>；更新后要重启桥接。`;
      else if (data.reason) msg.textContent = data.reasonText || '暂时不能更新';
      else msg.textContent = `当前 ${data.current}，已经是最新版本。`;
    }
    if (apply) apply.disabled = data.canUpdate !== true;
  } catch (error) {
    if (msg) msg.textContent = `检查失败：${error?.message || '未知错误'}`;
  }
}

async function applySystemUpdate() {
  const msg = $('systemUpdateMsg');
  const apply = $('systemUpdateApply');
  if (!systemUpdateInfo?.canUpdate) {
    if (msg) msg.textContent = '先检查更新，确认有远端新版本再更新。';
    return;
  }
  const go = await confirmBox({
    message: `更新到 ${systemUpdateInfo.latest}？会做一次 git 快进，完成后需要重启桥接。`,
    confirmText: '更新',
  });
  if (!go) return;
  if (apply) apply.disabled = true;
  if (msg) msg.textContent = '正在更新…';
  try {
    const data = await api('/api/system/update', 'POST', {});
    if (!data?.ok) throw new Error(data?.error || '更新失败');
    const text = data.updated ? `已从 ${data.from} 更新到 ${data.to}，重启桥接后生效。` : '已经是最新版本，不需要更新。';
    if (msg) msg.textContent = text;
    showConsoleToast(data.updated ? `已更新到 ${data.to}` : '已是最新版本', 'success');
  } catch (error) {
    const text = `更新失败：${error?.message || '未知错误'}`;
    if (msg) msg.textContent = text;
    showConsoleToast(text, 'danger');
  } finally {
    await checkSystemUpdate();
  }
}

function renderCards() {
  for (const [hostId, cards] of Object.entries(CONFIG_CARDS)) {
    const host = $(hostId);
    if (!host) continue;
    host.innerHTML = cards.map((card) => cardHtml(card)).join('');
  }
}

// ── 初始化 ──────────────────────────────────────────────────────────────────
export function init() {
  // 卡片外壳先长出来：下面所有 $(id) / [data-*] 查询（含 access-section 与 compact）都依赖这些节点。
  renderCards();
  // 再把字段规格渲染成 DOM，后面所有 $(id) 才取得到节点。
  renderOverviewFieldGroups();
  // 五个水平分区：标签条由 components/tabs 生成，切到哪一段记在 localStorage 里。
  const tabsHost = document.getElementById('configTabs');
  if (tabsHost) {
    tabsHost.innerHTML = tabsHtml({ attr: 'data-config-section', label: '全局配置分区', items: CONFIG_TABS });
    configTabs = initTabs(tabsHost, {
      attr: 'data-config-section',
      panelAttr: 'data-config-panel',
      persist: CONFIG_TAB_KEY,
      onChange: onConfigTab,
    });
    configTabs.restore();
  }
  // 安全与静默：白名单 / 令牌 / 安全拦截由 access-section 统一渲染并绑定开关
  initAccessPage();
  // 准入：复用会话页的全局名单组件；必须先挂载，保存条才能读到它的控件。
  mountGlobalAccess(document.querySelector('[data-sessions-access]'));
  // 卡片自己的保存入口：改完名单不用去页脚浮层找保存，这里直接落盘。
  document.getElementById('globalAccessSave')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const msg = document.getElementById('globalAccessSaveMsg');
    if (msg) msg.textContent = '保存中…';
    button.disabled = true;
    try {
      const result = await saveGlobalAccess('globalAccessSaveMsg');
      if (result?.ok) saveBar?.reset('access');
    } finally {
      button.disabled = false;
    }
  });
  // 刷新后回到上次停留的标签页（默认「行为与模型」），上面 restore() 已经处理。
  // 页面级保存：安全、全局准入、默认人格、发言上限、令牌。令牌放最后——它换的是后续请求的凭据。
  saveBar = createSaveDock({
    page: 'config',
    sections: [securitySection, globalAccessSection, roleDefaultSection, personaSettingsSection, compactSection, permissionSection, messageInjectSection, mediaSection, tokenSection],
    actions: [{
      id: 'discard',
      label: '撤销未保存的修改',
      icon: DOCK_ICONS.undo,
      primary: true,
      disabled: true,
      onClick: () => { void saveBar?.discard(reloadConfigSections); },
    }],
  });
  setPageLeaveGuard((from, to) => {
    if (from !== 'config' || !saveBar?.isDirty()) return true;
    // 只有用户真的改过才拦：首次进入时字段值是异步回填的，这期间快照可能暂时有差异，
    // 那不是「未保存的修改」，不该弹窗也不该把假脏值当真。
    if (!saveBar.isTouched()) { saveBar.refresh(); return true; }
    void askLeaveWithUnsaved({ bar: saveBar }).then((answer) => {
      if (answer === 'cancel') return;
      // 丢弃要重读服务端数据，不能等它跑完再切页（那期间守卫会再拦一次）；先放行，
      // 重读完成后 discard() 自己会把基线校准干净。
      if (answer === 'discard') void saveBar.discard(reloadConfigSections);
      // skipGuard：确认已经做过，直接切；否则会再次弹窗。
      setConsolePage(to, { skipGuard: true });
    });
    return false;
  });
  // 准入：复用会话页的全局名单组件（上面已挂载）；拓展功能：语音库调试 + 消息注入
  initVoiceSection();
  initMessageInjectSection();
  initMediaSection();
  // 上下文压缩：从运行总览搬来，跟运行与模型放同一分区。
  compactPanel = mountCompact(document.querySelector('[data-config-compact]'));
  // 价目表：跟随默认模型，没有平台 / 模型切换控件；改完单价账本按新表重算，所以顺手请页面重读用量。
  pricingPanel = mountPricingPanel(document.querySelector('[data-config-pricing]'), {
    onSaved: () => requestStatusRefresh(),
  });
  // 页内分段也是路由的一部分：总览的「价目表」按钮带 tab=runtime 跳过来，这里负责切到对应标签。
  onPageRoute('config', ({ tab }) => { if (tab) selectConfigTab(tab); });
  // 时区下拉必须在 refreshSilence / tzSet 之前填好，否则 select.value 设不进去。
  $('silenceTz').innerHTML = tzOptionsHtml(false);

  // Agent 平台：一张卡三个动作——「刷新」重读注册表 / 运行期 / 模型目录，
  // 「探活」现场问一次选中的平台，「保存」落盘默认平台与模型。
  $('agentRefresh')?.addEventListener('click', () => void refreshAgentCard());
  $('agentProbe')?.addEventListener('click', () => void probeAgent());
  $('agentSave')?.addEventListener('click', () => void saveAgent());
  // 模型控件要跟着下拉走：换平台不用等保存就能先看到那家的模型设置。
  $('agentDefaultSelect')?.addEventListener('change', () => syncAgentModelCard($('agentDefaultSelect')?.value ?? ''));

  // 手动静默：同一个按钮按当前状态开启或关闭
  $('silentToggle').addEventListener('click', async () => {
    const toggle = $('silentToggle');
    const turningOff = !!silenceState?.manual;
    toggle.disabled = true;
    try {
      if (turningOff) {
        const r = await api('/api/role-mode', 'POST', { mode: 'active' });
        if (!r.ok) { $('manualSilenceNote').textContent = '❌ ' + (r.error || '关闭失败'); return; }
        if (r.resumedScheduled) showConsoleToast(`定时静默「${r.resumedScheduled.name}」这一段临时恢复，到 ${r.resumedScheduled.untilText}；下一段照常静默`);
      } else {
        const r = await api('/api/role-mode', 'POST', { mode: 'silent', silent: readManualSilencePolicy() });
        if (!r.ok) { $('manualSilenceNote').textContent = '❌ ' + (r.error || '开启失败'); return; }
      }
      await refreshSilence();
      requestStatusRefresh();
    } catch (error) {
      console.error(`${turningOff ? '关闭' : '开启'}手动静默失败`, error?.stack || error);
      $('manualSilenceNote').textContent = `❌ 网络错误，未${turningOff ? '关闭' : '开启'}`;
    } finally {
      toggle.disabled = false;
    }
  });
  $('silentApply').addEventListener('click', async () => {
    const r = await api('/api/role-mode', 'POST', { mode: 'silent', silent: readManualSilencePolicy() });
    $('manualSilenceNote').textContent = r.ok ? '✅ 静默策略已保存' : ('❌ ' + (r.error || '保存失败'));
    if (r.ok) { await refreshSilence(); requestStatusRefresh(); }
  });

  // 定时静默排期：表格每次增删都整块重绘，按钮与行内控件一律委托到宿主上。
  const silenceHost = $('silenceRanges');
  silenceHost?.addEventListener('click', async (event) => {
    if (event.target.closest('#silenceAdd')) {
      silenceDraft = readSilenceRows();
      silenceDraft.push({ id: '', name: '', enabled: true, start: '12:00', end: '14:00', days: 'every', weekdays: [], skipHolidays: false });
      renderSilenceRanges();
      return;
    }
    if (event.target.closest('#silencePeak')) {
      const preset = silenceState?.peakPreset || [];
      // 已经有同一时间、同样「哪些天」的时间段就不再重复添加（保存后 id 会变，不能只按 id 判断）
      const keep = readSilenceRows();
      const same = (a, b) => a.start === b.start && a.end === b.end && a.days === b.days;
      const added = preset.filter((p) => !keep.some((x) => same(x, p)));
      silenceDraft = [...keep, ...added.map((p) => ({ ...p }))];
      if ($('silenceTz').value !== 'Asia/Shanghai') tzSet($('silenceTz'), 'Asia/Shanghai');
      renderSilenceRanges();
      $('silenceMsg').textContent = added.length ? `已填入 ${added.length} 个高峰时段（北京时间），确认后点「保存定时静默」` : '高峰时段已经都在列表里了';
      $('silenceMsg').className = 'meta';
      return;
    }
    if (event.target.closest('#silenceSave')) {
      const r = await api('/api/silence', 'POST', { enabled: getSwitch($('silenceEnabled')), timezone: $('silenceTz').value, ranges: readSilenceRows() });
      $('silenceMsg').textContent = r.ok ? '✅ 已保存' : '❌ ' + (r.error || '保存失败');
      $('silenceMsg').className = r.ok ? 'meta ok' : 'meta err';
      if (r.ok) { silenceState = r; silenceDraft = r.config.ranges.map((x) => ({ ...x })); renderSilence(); }
      return;
    }
    const remove = event.target.closest('[data-sil-del]');
    if (remove) {
      const row = remove.closest('[data-sil-row]');
      const index = Number(row?.dataset.silIndex);
      silenceDraft = readSilenceRows().filter((_, i) => i !== index);
      renderSilenceRanges();
      return;
    }
    // 开关的 aria-checked 由 bindSwitches 在父容器上切换；等它切完再按新值决定整行是否变灰。
    const toggle = event.target.closest('[data-sil="enabled"]');
    if (toggle) {
      const row = toggle.closest('tr');
      requestAnimationFrame(() => row?.classList.toggle('off', !getSwitch(toggle)));
    }
  });
  silenceHost?.addEventListener('change', (event) => {
    const days = event.target.closest('[data-sil="days"]');
    if (days) { days.closest('tr').querySelector('[data-sil-custom]').hidden = days.value !== 'custom'; return; }
    const weekday = event.target.closest('[data-sil-wd]');
    if (weekday) weekday.parentElement.classList.toggle('on', weekday.checked);
  });

  // 发言上限：保存入口在页面级保存条（见 init 里的 saveBar）；这里只留数据读取。

  // 进入本页 / 切回来：重读本页负责的配置型数据；摘要与活动日志仍由 app.js 写。
  const refreshOverviewPage = () => setTimeout(async () => {
    refreshSilence();
    await reloadConfigSections();
  }, 0);
  onPageRefresh('config', refreshOverviewPage);
  refreshOverviewPage();
  // 版本与更新：进页面先查一次，按钮各自绑一次（卡片每次 renderCards 才重建，这里只跑一遍）。
  $('systemUpdateCheck')?.addEventListener('click', () => { checkSystemUpdate().catch(() => {}); });
  $('systemUpdateApply')?.addEventListener('click', () => { applySystemUpdate().catch(() => {}); });
  void checkSystemUpdate();

  // 静默状态每分钟对一次表；只在本页可见时发请求（与 sessions 页的约定一致）。
  setInterval(() => { if (getCurrentPage() === 'config') refreshSilence(); }, 60_000);
}
