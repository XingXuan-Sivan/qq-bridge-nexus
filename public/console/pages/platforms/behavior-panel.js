// 平台 ›「行为表现」：触发面 + 两组表达式字段 + 语感提示词。
//
// 权威存储：profiles/platforms/<平台>/platform.yml 的 scheduling 段（触发面与引用开关）
// 与 behavior 段（话术），以及同级 style.md。
// 字段规格由后端下发（GET /api/platforms/<平台>/behavior 的 spec / trigger.spec），页面不自带一份。
// 值与字段一一对应（`injectCount`、`slang`），嵌套形状只在后端，
// 页面只负责「控件值 ↔ 扁平值」这一步；版式与控件全部复用现成组件。
// 时间与节拍（回复前等待、冷却、冷场、试探）不在这一页，归「调度机制」页。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { detailSectionHtml } from '../../components/detail-panel/detail-panel.js';
import { createForm, formActions, formCallout, renderFields, setSwitch } from '../../components/form/form.js';
import { mountPromptCard } from '../../components/prompt-card/prompt-card.js';

/** 示例值：纯前端填充，不写盘，只在人点「填入示例值」时覆盖表单。 */
const SAMPLE = Object.freeze({
  ack: '',
  commands: true,
  slang: 'group',
  enabled: true,
  injectCount: 8,
  sendProbability: 0.5,
});

function splitList(raw) {
  return String(raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 扁平值 → 控件初始值（只补控件要的 checked / value）。 */
function controlValue(field, values) {
  const raw = values?.[field.name];
  if (field.type === 'switch') return { checked: raw === true };
  if (field.type === 'number') {
    const n = Number(raw);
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
    return Number.isFinite(n) ? Math.max(0, n) : 0;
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
 * 在 host 里挂载某个平台的行为面板。
 * @param {HTMLElement} host 分节容器（platform-detail 给的 `.detail-sections`）
 * @param {{platformId?: string}} [options]
 */
export function mountBehaviorPanel(host, { platformId: id } = {}) {
  if (!host) throw new Error('mountBehaviorPanel: 缺少容器');
  const platformId = String(id ?? '');
  const endpoint = `/api/platforms/${encodeURIComponent(platformId)}/behavior`;
  let state = { values: {}, prompt: '', factory: '', spec: { fields: [] }, trigger: { preset: '', values: {}, spec: { fields: [] } }, problems: [] };
  let promptCard = null;
  let form = null;
  let formEl = null;
  let actionsEl = null;
  let notice = '';

  /**
   * 后端下发的字段规格：行为字段给 `{ fields }`，触发面给**数组**（section 与字段平铺）。
   * 两种都吃——只认一种的后果是整张卡一个字段都不出来。
   */
  function specItemsOf(spec) {
    if (Array.isArray(spec)) return spec;
    return Array.isArray(spec?.fields) ? spec.fields : [];
  }

  const fields = () => specItemsOf(state.spec).filter((field) => field?.type !== 'section');
  // 触发面存在 scheduling 段，但和话术一起挂在同一张表单上：保存时按字段名拆成两包。
  const triggerFields = () => specItemsOf(state.trigger?.spec).filter((field) => field?.type !== 'section');

  function noticeHtml() {
    const problems = state.problems ?? [];
    if (problems.length) return formCallout({ tone: 'warn', title: '这份配置有问题', body: problems.join('；') });
    return notice;
  }

  function renderNotice() {
    const box = host.querySelector('#behaviorNotice');
    if (box) box.innerHTML = noticeHtml();
  }

  function setNotice(html) {
    notice = html;
    renderNotice();
  }

  /** 规格里的 section 变成卡片式分组（卡片的 surface 变体），其余交给 renderFields。 */
  function fieldItems() {
    const out = [];
    // 触发面先出：它决定「听什么」，排在话术之前读起来才顺。
    for (const field of specItemsOf(state.trigger?.spec)) {
      if (field.type === 'section') {
        out.push({ type: 'section', card: true, label: field.label, hint: field.hint });
        continue;
      }
      out.push({ ...field, ...controlValue(field, state.trigger.values) });
    }
    for (const field of specItemsOf(state.spec)) {
      if (field.type === 'section') {
        out.push({ type: 'section', card: true, label: field.label, hint: field.hint });
        continue;
      }
      out.push({ ...field, ...controlValue(field, state.values) });
    }
    return out;
  }

  function markup() {
    return `
      ${detailSectionHtml({
        title: '行为',
        note: `触发面与话术都写进 <code>profiles/platforms/${esc(platformId)}/platform.yml</code>：触发面在 <code>scheduling</code> 段、话术在 <code>behavior</code> 段。下一次唤醒生效。`,
        body: `<div id="behaviorNotice"></div>
          <form id="behaviorForm" class="form" novalidate></form>`,
      })}
      <div class="prompt-card" id="behaviorPromptCard"></div>
      <p class="meta" id="behaviorPromptNote" role="status"></p>`;
  }

  /** 重画字段：动作行是固定的一个节点，重画前先摘下来，画完再接回去。 */
  function renderFieldsOnly() {
    actionsEl?.remove();
    renderFields(formEl, fieldItems(), { columns: 2 });
    formEl.append(actionsEl);
  }

  /** 结构条：这份语感提示词承诺了哪几节、哪节被删掉、每轮投多少。数字与缺失项都由后端算。 */
  function promptNoteText() {
    const sections = state.promptSections;
    if (!sections) return '';
    const present = new Set([...(sections.tags?.resident ?? []), ...(sections.tags?.ondemand ?? [])]);
    const contract = sections.contract ?? {};
    const marks = [];
    for (const tag of contract.required ?? []) marks.push(`${present.has(tag) ? '✓' : '⚠ 缺'} <${tag}>`);
    for (const tag of contract.recommended ?? []) {
      if ((contract.required ?? []).includes(tag)) continue;
      marks.push(`${present.has(tag) ? '✓' : '⚠ 缺'} <${tag}>（可选）`);
    }
    const problems = sections.problems ?? [];
    const lead = problems.length
      ? `⚠️ 结构不合法：${problems.map((item) => item.message ?? item.code ?? item).join('；')}（改完保存即可恢复）`
      : marks.join('　');
    const chars = sections.sectionChars ?? {};
    return `${lead}　｜　每轮投递 ${Number(chars.resident ?? 0).toLocaleString('zh-CN')} 字；ondemand ${Number(chars.ondemand ?? 0).toLocaleString('zh-CN')} 字留在磁盘上。`;
  }

  function renderPromptNote() {
    const noteHost = host.querySelector('#behaviorPromptNote');
    if (noteHost) noteHost.textContent = promptNoteText();
  }

  function renderPrompt() {
    const cardHost = host.querySelector('#behaviorPromptCard');
    if (!cardHost) return;
    if (!promptCard) {
      promptCard = mountPromptCard(cardHost, {
        title: '语感提示词',
        hint: '这一层只写「在这个平台怎么说人话」。每节用语义标签围出（如 <pacing>、<stickers>），结构条列出这份平台承诺的节；空 = 这一层不投递。保存写入 <code>style.md</code>，下一次唤醒生效。',
        value: state.prompt,
        factory: state.factory,
        extraActions: [{ id: 'skeleton', label: '插入骨架' }],
        onAction: async (id) => {
          if (id !== 'skeleton') return undefined;
          const r = await api(`${endpoint}/skeleton`);
          if (!r?.ok) throw new Error(r?.error || '取骨架失败');
          return { text: r.text ?? '' };
        },
        onSave: (text) => savePrompt(text),
        onRestore: () => restorePrompt(),
      });
      renderPromptNote();
      return;
    }
    promptCard.setValue(state.prompt);
    promptCard.setFactory(state.factory);
    renderPromptNote();
  }

  function applyResponse(r) {
    state = {
      values: r.values && typeof r.values === 'object' ? r.values : state.values,
      prompt: String(r.prompt ?? state.prompt ?? ''),
      factory: String(r.factory ?? state.factory ?? ''),
      spec: r.spec ?? state.spec,
      trigger: r.trigger && typeof r.trigger === 'object' ? r.trigger : state.trigger,
      problems: Array.isArray(r.problems) ? r.problems : [],
      promptSections: r.promptSections && typeof r.promptSections === 'object' ? r.promptSections : state.promptSections,
    };
  }

  /** 提交体：话术一组 + 触发面一组（两包分开校验，一起保存）。 */
  function valuesOf(controlValues) {
    const all = controlValues ?? {};
    const values = {};
    for (const field of fields()) {
      if (!field?.name) continue;
      values[field.name] = flatValue(field, all[field.name]);
    }
    const scheduling = {};
    for (const field of triggerFields()) {
      if (!field?.name) continue;
      scheduling[field.name] = flatValue(field, all[field.name]);
    }
    return { values, scheduling };
  }

  async function put(body) {
    const r = await api(endpoint, 'PUT', body);
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    applyResponse(r);
    return r;
  }

  async function saveForm(controlValues) {
    try {
      await put(valuesOf(controlValues ?? form?.getValues() ?? {}));
      renderFieldsOnly();
      renderPrompt();
      notice = formCallout({ tone: 'success', title: '已保存', body: '下一次唤醒生效。' });
      renderNotice();
      showConsoleToast('平台行为已保存');
    } catch (error) {
      setNotice(formCallout({ tone: 'warn', title: '保存失败', body: String(error?.message ?? error) }));
      showConsoleToast(`保存失败：${error?.message ?? error}`, 'danger');
    }
  }

  async function savePrompt(text) {
    const r = await put({ prompt: String(text ?? '') });
    renderFieldsOnly();
    renderPrompt();
    notice = formCallout({ tone: 'success', title: '已保存', body: '下一次唤醒生效。' });
    renderNotice();
    const missing = r?.promptSections?.contractMissing ?? [];
    if (missing.length) promptCard?.setStatus(`已保存，但缺少：${missing.join(' / ')}`, { warn: true });
    showConsoleToast('语感提示词已保存');
  }

  async function restorePrompt() {
    const r = await api(`${endpoint}/restore`, 'POST', {});
    if (!r?.ok) throw new Error(r?.error || '还原失败');
    applyResponse(r);
    renderFieldsOnly();
    renderPrompt();
    notice = formCallout({ tone: 'success', title: '已还原', body: '语感提示词回到出厂那一份。' });
    renderNotice();
    showConsoleToast('已还原出厂提示词', 'success');
    return { text: String(r.prompt ?? ''), factory: String(r.factory ?? r.prompt ?? '') };
  }

  function fillSample() {
    for (const field of fields()) {
      if (!(field.name in SAMPLE)) continue;
      const el = host.querySelector(`[data-field="${field.name}"]`);
      if (!el) continue;
      if (field.type === 'switch') {
        setSwitch(el, SAMPLE[field.name] === true);
        continue;
      }
      const sample = SAMPLE[field.name];
      el.value = Array.isArray(sample) ? sample.join('\n') : String(sample);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    setNotice(formCallout({ tone: 'info', title: '已填入示例值', body: '记得保存，改动只在这一页有效。' }));
  }

  function build() {
    host.innerHTML = markup();
    promptCard = null;
    formEl = host.querySelector('#behaviorForm');
    actionsEl = document.createElement('div');
    actionsEl.innerHTML = formActions({
      primary: '保存行为',
      secondary: [{ label: '填入示例值', action: 'fill-sample' }],
      meta: '改动写入平台声明，下一次唤醒生效。',
    });
    actionsEl = actionsEl.firstElementChild;
    renderFieldsOnly();
    form = createForm(formEl, { rules: rulesOf([...triggerFields(), ...fields()]), onSubmit: async (values) => saveForm(values) });
    actionsEl.querySelector('[data-action="fill-sample"]')?.addEventListener('click', fillSample);
    renderNotice();
    renderPrompt();
  }

  const panel = {
    load: async () => {
      if (!host.querySelector('#behaviorForm')) host.innerHTML = '<p class="meta">读取平台行为…</p>';
      const r = await api(endpoint);
      if (!r?.ok) throw new Error(r?.error || '读取平台行为失败');
      applyResponse(r);
      if (!host.querySelector('#behaviorForm')) build();
      else {
        renderFieldsOnly();
        renderNotice();
        renderPrompt();
      }
      return panel;
    },
    destroy: () => {
      promptCard = null;
      form = null;
      formEl = null;
      actionsEl = null;
      host.innerHTML = '';
    },
  };
  return panel;
}
