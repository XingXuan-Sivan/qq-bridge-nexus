// 平台 ›「调度机制」：预设（social-v1 / social-v2）+ 调度字段。
//
// 权威存储：profiles/platforms/<平台>/platform.yml 的 scheduling 段——写 `preset`，
// 其余只落与预设不同的键。字段规格由后端下发（GET /api/platforms/<平台>/scheduling 的 spec），
// 页面不自带字段表；版式与控件全部复用现成组件。
// 「当前值等于哪个预设」由后端判定（effectivePreset）：等于哪个就显示哪个，都不等就是「自定义」。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { detailSectionHtml } from '../../components/detail-panel/detail-panel.js';
import { createForm, formActions, formCallout, renderFields, setSwitch } from '../../components/form/form.js';

function splitList(raw) {
  return String(raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 后端下发的字段规格：调度接口给的是**数组**（section 与字段平铺），行为接口给的是 `{ fields }`。
 * 两种都吃——只认一种的后果是整页一个字段都不出来。
 */
function specItemsOf(spec) {
  if (Array.isArray(spec)) return spec;
  return Array.isArray(spec?.fields) ? spec.fields : [];
}

/** 展示用：区间写「min ~ max」，布尔写「是 / 否」，数组用顿号连。 */
function formatValue(value) {
  if (value === true) return '是';
  if (value === false) return '否';
  if (Array.isArray(value)) return value.length ? value.join('、') : '（空）';
  if (value && typeof value === 'object') {
    if ('min' in value || 'max' in value) return `${value.min ?? 0} ~ ${value.max ?? 0}`;
    return JSON.stringify(value);
  }
  return String(value ?? '');
}

/** 扁平值 → 控件初始值（只补控件要的 checked / value）。 */
/** 区间的两格（`<key>.min` / `<key>.max`）从复合键里展开：值是 { min, max }。 */
function nestedValue(name, values) {
  const match = /^(.+)\.(min|max)$/.exec(String(name ?? ''));
  return match ? values?.[match[1]]?.[match[2]] : undefined;
}

function controlValue(field, values) {
  const raw = values?.[field.name] ?? nestedValue(field.name, values);
  if (field.type === 'switch') return { checked: raw === true };
  if (field.type === 'number') {
    const n = Number(raw);
    if (field.scale) return { value: Number.isFinite(n) ? n / field.scale : 0,
      min: field.min / field.scale, max: field.max / field.scale, step: 'any' };
    return { value: Number.isFinite(n) ? n : 0 };
  }
  if (field.type === 'select') return { value: String(raw ?? field.options?.[0]?.value ?? '') };
  if (field.type === 'textarea') return { value: Array.isArray(raw) ? raw.join('\n') : String(raw ?? '') };
  return { value: String(raw ?? '') };
}

/** 控件取值 → 扁平值（数组字段还原成数组，数字还原成数字）。 */
function flatValue(field, value) {
  if (field.type === 'switch') return value === true;
  if (field.type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, field.scale ? Math.round(n * field.scale) : n) : 0;
  }
  if (field.type === 'textarea') return splitList(value);
  if (field.type === 'select') return String(value ?? '');
  return String(value ?? '').trim();
}

/** 规格字段 → createForm 的取值规则。 */
function rulesOf(fields) {
  const rules = {};
  for (const field of fields) {
    if (!field?.name) continue;
    if (field.type === 'switch') rules[field.name] = { type: 'boolean' };
    else if (field.type === 'number') rules[field.name] = { type: 'number', min: 0 };
    else rules[field.name] = { type: 'string' };
  }
  return rules;
}

/**
 * 在 host 里挂载某个平台的调度面板。
 * @param {HTMLElement} host 分节容器（platform-detail 给的 `.detail-sections`）
 * @param {{platformId?: string}} [options]
 */
export function mountSchedulingPanel(host, { platformId: id } = {}) {
  if (!host) throw new Error('mountSchedulingPanel: 缺少容器');
  const platformId = String(id ?? '');
  const endpoint = `/api/platforms/${encodeURIComponent(platformId)}/scheduling`;
  let state = {
    preset: 'social-v2',
    effectivePreset: 'social-v2',
    presets: [],
    values: {},
    spec: [],
    capabilities: {},
    problems: [],
  };
  let form = null;
  let formEl = null;
  let barEl = null;
  let actionsEl = null;
  let notice = '';
  let dirty = false;

  const fields = () => specItemsOf(state.spec).filter((field) => field?.type !== 'section');
  const presetLabel = (value) => (state.presets ?? []).find((item) => item.value === value)?.label ?? value;

  function effectiveText() {
    if (dirty) return '有未保存的改动：保存后按新值生效。';
    if (state.effectivePreset === 'custom') return `当前生效：自定义（基于 ${presetLabel(state.preset)}）`;
    return `当前生效：${presetLabel(state.effectivePreset)}`;
  }

  function noticeHtml() {
    const problems = state.problems ?? [];
    if (problems.length) return formCallout({ tone: 'warn', title: '这份配置有问题', body: problems.join('；') });
    return notice;
  }

  function setNotice(html) {
    notice = html;
    renderNotice();
  }

  function renderNotice() {
    const box = host.querySelector('#schedNotice');
    if (box) box.innerHTML = noticeHtml();
  }

  /** 规格里的 section 变成卡片式分组（卡片的 surface 变体），其余交给 renderFields。 */
  function fieldItems() {
    const out = [];
    for (const field of specItemsOf(state.spec)) {
      if (field.type === 'section') {
        out.push({ type: 'section', card: true, collapsed: field.collapsed, label: field.label, hint: field.hint });
        continue;
      }
      out.push({ ...field, ...controlValue(field, state.values) });
    }
    return out;
  }

  /** 与预设不同的字段标一句「预设：…」，让人一眼看出这份档案改了什么。 */
  function decorateDiff() {
    for (const field of fields()) {
      if (!field.changed) continue;
      const wrap = formEl?.querySelector(`[data-field-wrap="${field.name}"]`);
      if (!wrap || wrap.querySelector('.sched-diff')) continue;
      const note = document.createElement('p');
      note.className = 'meta sched-diff';
      note.textContent = `预设：${formatValue(field.scale ? field.presetValue / field.scale : field.presetValue)}`;
      wrap.append(note);
    }
  }

  function andStatus() {
    const box = barEl?.querySelector('#schedEffective');
    if (box) box.textContent = effectiveText();
  }

  function renderPresetSelect() {
    const select = barEl?.querySelector('#schedPreset');
    if (!select) return;
    const choices = (state.presets ?? []).filter((item) => item.value !== 'custom');
    select.innerHTML = choices
      .map((item) => `<option value="${esc(item.value)}">${esc(item.label)}</option>`)
      .join('');
    select.value = state.preset;
  }

  function markup() {
    return `
      <div class="form form--inline" id="schedBar">
        <label class="field">
          <span class="field-label">预设</span>
          <select id="schedPreset" data-field="preset"></select>
        </label>
        <span class="meta" id="schedEffective"></span>
      </div>
      ${detailSectionHtml({
        title: '调度机制',
        note: `调整唤醒、回合时长和账号发送节奏。短时间发送密集时自动拉开间隔。保存至 <code>profiles/platforms/${esc(platformId)}/platform.yml</code> 的 <code>scheduling</code> 段，下一次调度或发送时生效。`,
        body: `<div id="schedNotice"></div>
          <form id="schedForm" class="form" novalidate></form>`,
      })}`;
  }

  /** 重画字段：动作行是固定的一个节点，重画前先摘下来，画完再接回去。 */
  function renderFieldsOnly() {
    actionsEl?.remove();
    renderFields(formEl, fieldItems(), { columns: 2 });
    decorateDiff();
    if (actionsEl) formEl.append(actionsEl);
  }

  function applyResponse(r) {
    state = {
      preset: String(r.preset ?? state.preset),
      effectivePreset: String(r.effectivePreset ?? r.preset ?? state.effectivePreset),
      presets: Array.isArray(r.presets) ? r.presets : state.presets,
      values: r.values && typeof r.values === 'object' ? r.values : state.values,
      spec: r.spec ?? [],
      capabilities: r.capabilities ?? state.capabilities,
      problems: Array.isArray(r.problems) ? r.problems : [],
    };
  }

  /** 控件取值 → 扁平值：区间字段的两格要还原成复合键 `<key>: { min, max }`。 */
  function valuesOf(controlValues) {
    const values = {};
    for (const field of fields()) {
      if (!field?.name) continue;
      values[field.name] = flatValue(field, controlValues?.[field.name]);
    }
    for (const key of Object.keys(values)) {
      if (!key.endsWith('.min')) continue;
      const base = key.slice(0, -'.min'.length);
      const maxKey = base + '.max';
      if (!(maxKey in values)) continue;
      values[base] = { min: values[key], max: values[maxKey] };
      delete values[key];
      delete values[maxKey];
    }
    return values;
  }

  async function save(controlValues) {
    try {
      const r = await api(endpoint, 'PUT', { preset: state.preset, values: valuesOf(controlValues ?? form?.getValues() ?? {}) });
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      applyResponse(r);
      dirty = false;
      renderPresetSelect();
      renderFieldsOnly();
      andStatus();
      notice = formCallout({ tone: 'success', title: '已保存', body: '下一次唤醒生效。' });
      renderNotice();
      showConsoleToast('平台调度已保存');
    } catch (error) {
      setNotice(formCallout({ tone: 'warn', title: '保存失败', body: String(error?.message ?? error) }));
      showConsoleToast(`保存失败：${error?.message ?? error}`, 'danger');
    }
  }

  /** 换预设：先把那个预设的值取回来铺满表单，用户确认后再保存。 */
  async function choosePreset(chosen) {
    if (!chosen) return;
    try {
      const r = await api(`${endpoint}?preset=${encodeURIComponent(chosen)}`);
      if (!r?.ok) throw new Error(r?.error || '读取预设失败');
      applyResponse(r);
      dirty = true;
      renderPresetSelect();
      renderFieldsOnly();
      andStatus();
      setNotice(formCallout({ tone: 'info', title: `已按 ${presetLabel(chosen)} 填表`, body: '还没写入档案：确认后点「保存调度」。' }));
    } catch (error) {
      setNotice(formCallout({ tone: 'warn', title: '切换预设失败', body: String(error?.message ?? error) }));
      showConsoleToast(`切换失败：${error?.message ?? error}`, 'danger');
    }
  }

  function fillPresetValues() {
    for (const field of fields()) {
      const el = host.querySelector(`[data-field="${field.name}"]`);
      if (!el) continue;
      const presetValue = field.presetValue;
      if (field.type === 'switch') {
        // 开关是 <button role="switch">：直接改 .checked 没有用，要走组件自己的 setSwitch。
        setSwitch(el, presetValue === true);
        continue;
      }
      el.value = Array.isArray(presetValue) ? presetValue.join('\n') : String(presetValue ?? '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (field.type === 'select') el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    setNotice(formCallout({ tone: 'info', title: '已填回当前预设的值', body: '记得保存，改动只在这一页有效。' }));
  }

  function build() {
    host.innerHTML = markup();
    formEl = host.querySelector('#schedForm');
    barEl = host.querySelector('#schedBar');
    const actions = document.createElement('div');
    actions.innerHTML = formActions({
      primary: '保存调度',
      secondary: [{ label: '填回当前预设', action: 'fill-preset' }],
      meta: '改动写入平台声明，下一次唤醒生效。',
    });
    actionsEl = actions.firstElementChild;
    actionsEl?.querySelector('[data-action="fill-preset"]')?.addEventListener('click', fillPresetValues);
    renderPresetSelect();
    andStatus();
    renderFieldsOnly();
    form = createForm(formEl, { rules: rulesOf(fields()), onSubmit: async (values) => save(values) });
    barEl.querySelector('#schedPreset')?.addEventListener('change', (event) => choosePreset(event.target.value));
    formEl.addEventListener('input', () => {
      dirty = true;
      andStatus();
    });
    formEl.addEventListener('change', () => {
      dirty = true;
      andStatus();
    });
    renderNotice();
  }

  const panel = {
    load: async () => {
      if (!host.querySelector('#schedForm')) host.innerHTML = '<p class="meta">读取平台调度…</p>';
      const r = await api(endpoint);
      if (!r?.ok) throw new Error(r?.error || '读取平台调度失败');
      applyResponse(r);
      dirty = false;
      if (!host.querySelector('#schedForm')) build();
      else {
        renderPresetSelect();
        renderFieldsOnly();
        andStatus();
        renderNotice();
      }
      return panel;
    },
    destroy: () => {
      form = null;
      formEl = null;
      barEl = null;
      host.innerHTML = '';
    },
  };
  return panel;
}
