// 全局配置 → 扩展功能：媒体处理（/api/config/media）。
// 这里只编辑「策略、预算、缓存」与查看已注册组件；真正的取数/投递组件由平台与执行体注册。
import { api } from '../../js/api.js';
import { renderFields } from '../../components/form/form.js';
import { showConsoleToast, esc } from '../../js/ui.js';

const STRATEGY_LABELS = {
  auto: '自动（按能力挑）',
  direct: '直接投递给模型',
  transcribe: '转写为文字',
  extract: '抽帧 / 提取内容',
  textify: '按文本读取',
  list: '只列条目',
  address: '给出地址（路径 / 链接）',
  hint: '只给提示，由模型自己取',
};

const KIND_LABELS = {
  image: '图片',
  sticker: '表情',
  face: '表情脸',
  video: '视频',
  audio: '语音',
  file: '文件',
  card: '卡片',
};

const BUDGET_BOUNDS = {
  maxItems: { min: 0, max: 20 },
  maxBytes: { min: 65536, max: 67108864 },
  maxPixels: { min: 10000, max: 200000000 },
};

const numberValue = (id) => Math.round(Number(document.getElementById(id)?.value) || 0);
const textValue = (id) => String(document.getElementById(id)?.value ?? '').trim();

/** 上次读到的完整配置：保存时据此保留没有在界面上暴露的键（变换器参数、未知模态）。 */
let current = null;
let strategies = {};
let components = null;

// renderFields 的字段描述符：name 同时当控件 id，读取时按 name 取。
function defaultsFields(media) {
  const budget = media?.defaults?.budget ?? {};
  return [
    {
      type: 'select',
      name: 'defaultStrategy',
      label: '默认策略',
      options: Object.entries(STRATEGY_LABELS).map(([value, label]) => ({ value, label })),
      value: media?.defaults?.strategy ?? 'auto',
      hint: '没有单独指定策略的模态都用这一条。',
    },
    {
      type: 'number',
      name: 'maxItems',
      label: '单条消息最多处理几项',
      value: budget.maxItems ?? 3,
      min: BUDGET_BOUNDS.maxItems.min,
      max: BUDGET_BOUNDS.maxItems.max,
      integer: true,
    },
    {
      type: 'number',
      name: 'maxBytes',
      label: '单项字节上限',
      value: budget.maxBytes ?? 8000000,
      min: BUDGET_BOUNDS.maxBytes.min,
      max: BUDGET_BOUNDS.maxBytes.max,
      integer: true,
      unit: 'B',
    },
    {
      type: 'number',
      name: 'maxPixels',
      label: '单图像素上限',
      value: budget.maxPixels ?? 4000000,
      min: BUDGET_BOUNDS.maxPixels.min,
      max: BUDGET_BOUNDS.maxPixels.max,
      integer: true,
      unit: 'px',
    },
    {
      type: 'number',
      name: 'storageDays',
      label: '工件保留天数',
      value: media?.storage?.days ?? 3,
      min: 1,
      max: 30,
      integer: true,
      unit: '天',
    },
    {
      type: 'number',
      name: 'storageMB',
      label: '工件总量上限',
      value: Math.round((media?.storage?.maxBytes ?? 536870912) / 1024 / 1024),
      min: 64,
      max: 8192,
      integer: true,
      unit: 'MB',
    },
    {
      type: 'number',
      name: 'outboundMB',
      label: '单次发出体积上限',
      value: Math.round((media?.outbound?.maxBytes ?? 26214400) / 1024 / 1024),
      min: 1,
      max: 64,
      integer: true,
      unit: 'MB',
    },
    {
      type: 'number',
      name: 'outboundItems',
      label: '单次最多发几段',
      value: media?.outbound?.maxItems ?? 4,
      min: 1,
      max: 10,
      integer: true,
      unit: '段',
    },
  ];
}

function kindField(kind, media) {
  const label = KIND_LABELS[kind] ?? kind;
  const available = strategies[kind] ?? ['auto', 'address', 'hint'];
  const options = available.map((value) => ({ value, label: STRATEGY_LABELS[value] ?? value }));
  const chosen = media?.kinds?.[kind]?.strategy ?? 'auto';
  return { type: 'select', name: `kind-${kind}`, label, options, value: chosen };
}

function componentLines() {
  if (!components) return '<p class="meta">还没有读到组件清单。</p>';
  const rows = [];
  for (const item of components.resolvers ?? []) {
    rows.push(`<li>取数 <code>${esc(item.id)}</code>：${item.available ? '可用' : '当前不可用'}（${esc((item.kinds ?? []).join(' / '))}）</li>`);
  }
  for (const item of components.transformers ?? []) {
    rows.push(`<li>处理 <code>${esc(item.id)}</code>（${esc(item.strategy)}）：${item.available ? '可用' : '当前不可用'}</li>`);
  }
  for (const item of components.renderers ?? []) {
    rows.push(`<li>投递 <code>${esc(item.agent)}</code>：${item.available ? '可用' : '当前不可用'}（${esc((item.kinds ?? []).join(' / '))}）</li>`);
  }
  return rows.length ? `<ul class="meta">${rows.join('')}</ul>` : '<p class="meta">平台与执行体都还没有注册取数或投递组件。</p>';
}

function renderAll() {
  const fields = document.getElementById('mediaFields');
  if (fields) renderFields(fields, defaultsFields(current), { columns: 2 });

  const kinds = document.getElementById('mediaKinds');
  if (kinds) {
    const known = new Set([...(components?.kinds ?? []).map((item) => item.id), ...Object.keys(current?.kinds ?? {})]);
    const fields = [...known].filter((kind) => kind !== 'face' && kind !== 'sticker').map((kind) => kindField(kind, current));
    if (fields.length) renderFields(kinds, fields, { columns: 2 });
    else kinds.innerHTML = '<p class="meta">还没有可配置的媒体类型。</p>';
  }

  const list = document.getElementById('mediaComponents');
  if (list) list.innerHTML = componentLines();

  const stats = document.getElementById('mediaStorageStats');
  if (stats) stats.textContent = '正在读取工件统计…';
}

async function loadMedia() {
  try {
    const result = await api('/api/config/media');
    if (result.ok === false) throw new Error(result.error || '读取失败');
    current = result.media ?? null;
    strategies = result.strategies ?? {};
    components = result.components ?? null;
    renderAll();
    const stats = document.getElementById('mediaStorageStats');
    if (stats) {
      const count = result.storage?.count ?? 0;
      const bytes = result.storage?.bytes ?? 0;
      const byKind = result.storage?.byKind ?? {};
      const detail = Object.entries(byKind)
        .filter(([, item]) => item?.count)
        .map(([kind, item]) => `${KIND_LABELS[kind] ?? kind} ${item.count}`)
        .join(' / ');
      stats.textContent = count
        ? `存储里现有 ${count} 项${detail ? `（${detail}）` : ''}，共 ${(bytes / 1024 / 1024).toFixed(1)} MB。`
        : '存储目前是空的。';
    }
  } catch (error) {
    const host = document.getElementById('mediaFields');
    if (host) host.innerHTML = `<p class="meta err">读取失败：${esc(error?.message ?? error)}</p>`;
  }
}

function readKinds() {
  const kinds = {};
  for (const kind of Object.keys(current?.kinds ?? {})) kinds[kind] = { ...current.kinds[kind] };
  for (const kind of Object.keys(strategies)) {
    const el = document.getElementById(`kind-${kind}`);
    if (!el) continue;
    kinds[kind] = { ...(kinds[kind] ?? {}), strategy: el.value };
  }
  return kinds;
}

export const mediaSection = {
  id: 'media',
  label: '媒体处理',
  read: () => ({
    defaults: {
      strategy: textValue('defaultStrategy') || 'auto',
      budget: {
        maxItems: numberValue('maxItems'),
        maxBytes: numberValue('maxBytes'),
        maxPixels: numberValue('maxPixels'),
      },
    },
    kinds: readKinds(),
    transformers: current?.transformers ?? {},
    resolvers: current?.resolvers ?? {},
    storage: {
      days: numberValue('storageDays'),
      maxBytes: numberValue('storageMB') * 1024 * 1024,
    },
    outbound: {
      maxBytes: numberValue('outboundMB') * 1024 * 1024,
      maxItems: numberValue('outboundItems'),
    },
  }),
  save: async (value) => {
    const result = await api('/api/config/media', 'POST', { media: value });
    if (result.ok === false) {
      const first = result.errors?.[0];
      return { ok: false, message: first ? `${first.path}：${first.message}` : (result.error || '保存失败') };
    }
    current = result.media ?? value;
    return { ok: true, message: '已保存' };
  },
};

export function initMediaSection() {
  const host = document.getElementById('mediaPanel');
  if (!host) return;
  host.innerHTML = `<section class="card span-all">
    <h2>媒体处理</h2>
    <p class="meta">图片、语音、视频这些模态要不要送进模型、怎么送，都由这张表决定。策略、预算与缓存只影响桥接侧的处理，模型本身能不能看图由执行体的模型决定。</p>
    <div id="mediaFields"></div>
    <h3>按类型指定策略</h3>
    <div id="mediaKinds"></div>
    <h3>已注册组件</h3>
    <div id="mediaComponents"></div>
    <h3>存储与出站</h3>
    <p class="meta" id="mediaStorageStats">正在读取工件统计…</p>
    <p><button type="button" class="btn small" id="mediaRefetch">重新探测组件</button>
      <button type="button" class="btn small danger" id="mediaClearCache">清空工件</button></p>
  </section>`;

  host.querySelector('#mediaRefetch')?.addEventListener('click', () => void loadMedia());
  host.querySelector('#mediaClearCache')?.addEventListener('click', async () => {
    try {
      const result = await api('/api/media/clear', 'POST', {});
      if (result.ok === false) throw new Error(result.error || '清除失败');
      showConsoleToast(`已清空 ${result.removed ?? 0} 项工件`, 'success');
      await loadMedia();
    } catch (error) {
      showConsoleToast(`清除失败：${error?.message ?? error}`, 'danger');
    }
  });
  void loadMedia();
}

export { loadMedia };
