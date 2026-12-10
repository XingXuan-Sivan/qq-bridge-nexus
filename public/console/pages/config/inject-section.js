// 全局配置 → 扩展功能：唤醒提示词里注入多少消息（/api/config/message-inject）。
// 只管唤醒时随提示词带进去的规模；要更多历史仍走 read_messages 工具。
import { api } from '../../js/api.js';
import { bindSwitches, getSwitch, renderFields } from '../../components/form/form.js';
import { esc } from '../../js/ui.js';

// 上下界与 src/bridge.js 的 WAKE_INJECT_BOUNDS 同一份口径，越界由服务端返回 400。
const FIELDS = [
  {
    type: 'number',
    name: 'wakeMessageLimit',
    label: '内联的未读条数',
    min: 0,
    max: 100,
    hint: '0 表示不内联正文，只告诉模型未读条数与读取水位。取的是**最新**这些条。',
  },
  {
    type: 'number',
    name: 'unreadLimit',
    label: '未读缓冲上限',
    min: 1,
    max: 100,
    hint: '本地最多留多少条未读；超过丢最旧。内联条数不能大于它。',
  },
  {
    type: 'number',
    name: 'fullTextMessages',
    label: '其中末尾给全文的条数',
    min: 0,
    max: 20,
    hint: '越靠近现在的消息越该看全：这一段给完整正文，更早的只给一行开头。',
  },
  {
    type: 'number',
    name: 'wakeRecentLimit',
    label: '顺带的近期条数',
    min: 0,
    max: 20,
    hint: '近期已读消息用于理解上下文；0 表示不带。',
  },
  {
    type: 'number',
    name: 'wakeMaxChars',
    label: '内联总字数上限',
    min: 500,
    max: 20000,
    hint: '超出后先保最新：更早的只留一行摘要，再放不下的折成折叠摘要。',
  },
  {
    type: 'number',
    name: 'staleChatMinutes',
    label: '多久算不实时（分钟）',
    min: 1,
    max: 600,
    hint: '最新一条超过这个时长，提示词会要求别用「刚」这类实时语气。',
  },
  {
    type: 'number',
    name: 'staleSilentMinutes',
    label: '多久算旧账（分钟）',
    min: 5,
    max: 2880,
    hint: '超过这个时长按旧账处理：默认不回、只收尾。不得小于上一项。',
  },
  {
    type: 'switch',
    name: 'inlineWakeMessages',
    label: '唤醒时内联消息正文',
    onLabel: '开',
    offLabel: '关',
    hint: '关掉后提示词里只报「有 N 条未读」，正文由模型自己调用 read_messages 取。',
  },
];

const numberValue = (id) => Math.round(Number(document.getElementById(id)?.value) || 0);

function fieldsWithValues(inject) {
  return FIELDS.map((field) => {
    if (field.type === 'switch') return { ...field, checked: inject[field.name] !== false };
    return { ...field, value: inject[field.name] ?? '' };
  });
}

async function loadMessageInject() {
  const host = document.getElementById('injectFields');
  if (!host) return;
  try {
    const result = await api('/api/config/message-inject');
    if (result.ok === false) throw new Error(result.error || '读取失败');
    renderFields(host, fieldsWithValues(result.inject ?? {}), { columns: 2 });
    // 没有走 createForm，开关要自己接点击委托（状态在 aria-checked 上）。
    bindSwitches(host);
  } catch (error) {
    host.innerHTML = `<p class="meta err">读取失败：${esc(error?.message ?? error)}</p>`;
  }
}

export const messageInjectSection = {
  id: 'messageInject',
  label: '消息注入',
  read: () => ({
    wakeMessageLimit: numberValue('wakeMessageLimit'),
    wakeRecentLimit: numberValue('wakeRecentLimit'),
    fullTextMessages: numberValue('fullTextMessages'),
    wakeMaxChars: numberValue('wakeMaxChars'),
    unreadLimit: numberValue('unreadLimit'),
    staleChatMinutes: numberValue('staleChatMinutes'),
    staleSilentMinutes: numberValue('staleSilentMinutes'),
    inlineWakeMessages: getSwitch(document.getElementById('inlineWakeMessages')) === true,
  }),
  save: async (value) => {
    const result = await api('/api/config/message-inject', 'POST', value);
    if (result.ok === false) return { ok: false, message: result.error || '保存失败' };
    return { ok: true, message: '已保存，下次唤醒生效' };
  },
};

export function initMessageInjectSection() {
  const host = document.getElementById('injectPanel');
  if (!host) return;
  host.innerHTML = `<section class="card">
    <h2>消息注入</h2>
    <p class="meta">唤醒时随提示词一起送进去的历史消息规模。把它调小能省 token，代价是模型需要自己调用 <code>read_messages</code> 翻记录。</p>
    <div id="injectFields"></div>
  </section>`;
  void loadMessageInject();
}

export { loadMessageInject };
