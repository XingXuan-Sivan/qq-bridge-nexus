// 平台 ›「话术与行为」：四组行为字段 + 语感提示词。
//
// 权威存储：profiles/platforms/<平台>/platform.yml 的 behavior 段，以及同级 behavior.md。
// 字段规格由后端下发（GET /api/platforms/<平台>/behavior 的 spec），页面不自带一份。
// 值与字段一一对应（`replyDelayMs_min`、`skipProbability`），嵌套形状只在后端，
// 页面只负责「控件值 ↔ 扁平值」这一步；版式与控件全部复用现成组件。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { detailSectionHtml } from '../../components/detail-panel/detail-panel.js';
import { createForm, formActions, formCallout, renderFields, setSwitch } from '../../components/form/form.js';
import { mountPromptCard } from '../../components/prompt-card/prompt-card.js';

/** 示例值：纯前端填充，不写盘，只在人点「填入示例值」时覆盖表单。 */
const SAMPLE = Object.freeze({
  private: true,
  at: true,
  quote: true,
  name: false,
  question: false,
  keyword: '在吗\n帮忙看看',
  speakerIds: '',
  poke: true,
  anyMessage: false,
  backlog: true,
  silenceEnded: true,
  probability: 0,
  idle: false,
  replyDelayMs_min: 2000,
  replyDelayMs_max: 8000,
  presenceWindowMs_min: 900000,
  presenceWindowMs_max: 1800000,
  probeAfterMs: 360000,
  idleAfterMs: 1800000,
  idleEveryMs_min: 2700000,
  idleEveryMs_max: 5400000,
  skipProbability: 0.15,
  idleSkipProbability: 0.8,
  cooldownMs: 60000,
  ack: false,
  commands: true,
  slang: 'group',
  merge: false,
  forwardFinal: false,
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
  let state = { values: {}, prompt: '', factory: '', spec: { fields: [] }, problems: [] };
  let promptCard = null;
  let form = null;
  let formEl = null;
  let actionsEl = null;
  let notice = '';

  const fields = () => (Array.isArray(state.spec?.fields) ? state.spec.fields : []).filter((field) => field?.type !== 'section');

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
    for (const field of state.spec?.fields ?? []) {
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
        note: `决定它什么时候开口、回多快、在场多久。写入 <code>profiles/platforms/${esc(platformId)}/platform.yml</code> 的 <code>behavior</code> 段，下一次唤醒生效。`,
        body: `<div id="behaviorNotice"></div>
          <form id="behaviorForm" class="form" novalidate></form>`,
      })}
      <div class="prompt-card" id="behaviorPromptCard"></div>`;
  }

  /** 重画字段：动作行是固定的一个节点，重画前先摘下来，画完再接回去。 */
  function renderFieldsOnly() {
    actionsEl?.remove();
    renderFields(formEl, fieldItems(), { columns: 2 });
    formEl.append(actionsEl);
  }

  function renderPrompt() {
    const cardHost = host.querySelector('#behaviorPromptCard');
    if (!cardHost) return;
    if (!promptCard) {
      promptCard = mountPromptCard(cardHost, {
        title: '语感提示词',
        hint: '这一层只写「在这个平台怎么说人话」。空 = 这一层不投递；保存写入 <code>behavior.md</code>，下一次唤醒生效。',
        value: state.prompt,
        factory: state.factory,
        onSave: (text) => savePrompt(text),
        onRestore: () => restorePrompt(),
      });
      return;
    }
    promptCard.setValue(state.prompt);
    promptCard.setFactory(state.factory);
  }

  function applyResponse(r) {
    state = {
      values: r.values && typeof r.values === 'object' ? r.values : state.values,
      prompt: String(r.prompt ?? state.prompt ?? ''),
      factory: String(r.factory ?? state.factory ?? ''),
      spec: r.spec ?? state.spec,
      problems: Array.isArray(r.problems) ? r.problems : [],
    };
  }

  /** 提交体只有两种：值（保存行为）或提示词（保存语感），互不携带。 */
  function valuesOf(controlValues) {
    const values = {};
    for (const field of fields()) {
      if (!field?.name) continue;
      values[field.name] = flatValue(field, controlValues?.[field.name]);
    }
    return values;
  }

  async function put(body) {
    const r = await api(endpoint, 'PUT', body);
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    applyResponse(r);
    return r;
  }

  async function saveForm(controlValues) {
    try {
      await put({ values: valuesOf(controlValues ?? form?.getValues() ?? {}) });
      renderFieldsOnly();
      renderPrompt();
      notice = formCallout({ tone: 'success', title: '已保存', body: '下一次唤醒生效。' });
      renderNotice();
      showConsoleToast('平台行为已保存');
    } catch (error) {
      setNotice(formCallout({ tone: 'warn', title: '保存失败', body: String(error?.message ?? error) }));
      showConsoleToast(`保存失败：${error?.message ?? error}`, 'err');
    }
  }

  async function savePrompt(text) {
    await put({ prompt: String(text ?? '') });
    renderFieldsOnly();
    renderPrompt();
    notice = formCallout({ tone: 'success', title: '已保存', body: '下一次唤醒生效。' });
    renderNotice();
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
    showConsoleToast('已还原出厂提示词');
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
    form = createForm(formEl, { rules: rulesOf(fields()), onSubmit: async (values) => saveForm(values) });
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
