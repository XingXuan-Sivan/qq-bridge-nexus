import { api } from '../../js/api.js';
import { confirmBox } from '../../components/message-box/message-box.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { getSwitch, renderFields } from '../../components/form/form.js';
import { showConsoleToast, esc } from '../../js/ui.js';

const STRATEGY_LABELS = {
  auto: '自动（按能力挑）',
  direct: '直接投递给模型',
  transcribe: '转写为文字',
  extract: '抽帧 / 提取内容',
  textify: '按文本读取',
  list: '只列条目',
  address: '仅引用原件',
  hint: '仅提示',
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
      label: '单轮最多处理几项',
      value: budget.maxItems ?? 3,
      min: BUDGET_BOUNDS.maxItems.min,
      max: BUDGET_BOUNDS.maxItems.max,
      integer: true,
    },
    {
      type: 'number',
      name: 'maxBytes',
      label: '单轮投递字节上限',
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
  const options = [{ value: '', label: '跟随默认' }, ...available.map((value) => ({ value, label: STRATEGY_LABELS[value] ?? value }))];
  const chosen = media?.kinds?.[kind]?.strategy ?? '';
  const fields = [{ type: 'select', name: `kind-${kind}`, label, options, value: chosen }];
  const processors = (components?.transformers ?? []).filter(t => t.kinds.includes(kind) || t.kinds.includes('*'));
  const preferred = media?.kinds?.[kind]?.transformers?.[0];
  if (processors.length > 1 || preferred) {
    fields.push({ type: 'select', name: 'processor-' + kind, label: label + '首选处理器', value: preferred ?? '',
      options: [{ value: '', label: '按组件优先级' }, ...processors.map(t => ({ value: t.id, label: t.id + ' · ' + (STRATEGY_LABELS[t.strategy] ?? t.strategy) }))] });
  }
  return fields;
}

function displayTable(id, columns, rows, empty, refresh) {
  const host = document.getElementById(id);
  host.innerHTML = dataTableHtml({
    columns: columns.map(label => ({ label })), rows: rows.map(cells => ({ cells })), fit: true,
    refresh: Boolean(refresh), empty, meta: '共 ' + rows.length + ' 项',
  });
  initDataTables(host, { onRefresh: refresh });
}

function diagnostics(result) {
  const rows = [];
  for (const [key, label] of Object.entries({ locators: '定位', resolvers: '取件', transformers: '处理', renderers: '投递', generators: '生成' })) {
    for (const item of result.components?.[key] ?? []) {
      const kinds = (item.kinds ?? []).map(k => KIND_LABELS[k] ?? (k === '*' ? '全部' : k)).join('、');
      const enabled = item.available ? '<span class="tag tag--success">可用</span>' : '<span class="tag">不可用</span>';
      rows.push([label, esc(item.id ?? result.agent ?? item.agent), esc(kinds), enabled]);
    }
  }
  displayTable('mediaComponents', ['环节', '组件', '媒体类型', '状态'], rows, '未注册媒体组件', () => loadMedia(true));
  const labels = { rejected: '模型拒收画面', direct: '直投', processed: '处理完成', reference: '仅引用', source_failed: '取件失败', failed: '处理失败',
    timeout: '超时或取消', items: '超出项数', pixels: '超出像素', bytes: '超出体积', group: '未点名', strategy: '仅提示', unavailable: '组件不可用' };
  displayTable('mediaTrace', ['时间', '来源', '类型', '方式', '结果', '耗时'], (result.trace ?? []).map(row => [
    esc(new Date(row.at).toLocaleString()), esc(row.platform), esc(KIND_LABELS[row.kind] ?? row.kind),
    esc(STRATEGY_LABELS[row.strategy] ?? row.strategy), esc(labels[row.status] ?? row.status), esc(row.ms + ' ms'),
  ]), '暂无处理记录', () => loadMedia(true));
}

async function loadLibrary() {
  try {
    const result = await api('/api/config/media/library');
    if (!result.ok) throw new Error(result.error);
    displayTable('mediaLibrary', ['素材名', '大小', '操作'], result.items.map(item => [
      esc(item.name), (item.bytes / 1024).toFixed(1) + ' KB',
      `<button type="button" class="btn small" data-play-media="${esc(item.id)}">试听</button>`,
    ]), '素材目录中没有可用音频', loadLibrary);
  } catch (error) { showConsoleToast(error.message, 'danger'); }
}

function processorFields() {
  const audio = current.audio ?? {};
  const speech = current.transformers?.whisper ?? {};
  const num = (name, label, value, min, max, unit) => ({ name, type: 'number', label, value, min, max, unit, integer: true });
  return [
    num('sourceBytes', '单个原件读取上限', current.source?.maxBytes ?? 67108864, 65536, 268435456, 'B'),
    num('mediaTimeout', '单轮处理时限', current.source?.timeoutMs ?? 30000, 1000, 120000, '毫秒'),
    { type: 'section', label: '视频与语音' },
    { name: 'mediaFfmpeg', type: 'text', label: 'FFmpeg 路径', value: current.derive?.ffmpegPath ?? '', span: 2,
      hint: '留空使用系统路径。FFprobe 需和 FFmpeg 位于同一目录。' },
    num('frameCount', '抽帧数量', current.derive?.frames?.count ?? 6, 1, 12, '帧'),
    num('frameWidth', '画面最长边', current.derive?.frames?.width ?? 1280, 480, 2560, 'px'),
    { name: 'speechUrl', type: 'text', label: '转写服务地址', value: speech.endpoint ?? '', span: 2,
      hint: '留空关闭。启用后会把语音和视频音轨交给此服务，可能产生费用。' },
    { name: 'speechModel', type: 'text', label: '转写模型', value: speech.model ?? '', placeholder: 'whisper-1' },
    { name: 'speechKey', type: 'password', label: '转写密钥', hint: '留空沿用同一地址的密钥。更换地址需重新填写。' },
    { type: 'section', label: '发送与生成' },
    { type: 'switch', name: 'audioEnabled', label: '允许发送语音', checked: audio.enabled === true, hint: '还需开启目标平台的发语音权限。' },
    { type: 'text', name: 'audioDir', label: '只读素材目录', value: audio.dir ?? 'audio' },
    num('audioSeconds', '单条语音时长', audio.maxSeconds ?? 300, 1, 3600, '秒'),
    num('audioVolume', '音量', Math.round((audio.defaultVolume ?? 1) * 100), 10, 400, '%'),
    num('audioMinute', '每分钟语音上限', audio.maxPerMinute ?? 2, 0, 100, '条'),
    num('audioHour', '每小时语音上限', audio.maxPerHour ?? 10, 0, 1000, '条'),
    ...(components?.generators ?? []).map(g => ({ type: 'switch', name: 'generator-' + g.id,
      label: '允许生成 · ' + g.id, checked: current.generators?.includes(g.id) })),
  ];
}

function renderAll() {
  renderFields(document.getElementById('mediaProcessing'), processorFields(), { columns: 2 });
  const fields = document.getElementById('mediaFields');
  if (fields) renderFields(fields, defaultsFields(current), { columns: 2 });

  const kinds = document.getElementById('mediaKinds');
  if (kinds) {
    const known = new Set([...(components?.kinds ?? []).map((item) => item.id), ...Object.keys(current?.kinds ?? {})]);
    const fields = [...known].flatMap((kind) => kindField(kind, current));
    if (fields.length) renderFields(kinds, fields, { columns: 2 });
    else kinds.innerHTML = '<p class="meta">还没有可配置的媒体类型。</p>';
  }

  const stats = document.getElementById('mediaStorageStats');
  if (stats) stats.textContent = '正在读取工件统计…';
}

async function loadMedia(refresh = false, forceProbe = refresh) {
  try {
    const result = await api('/api/config/media' + (forceProbe ? '?refresh=1' : ''));
    if (result.ok === false) throw new Error(result.error || '读取失败');
    if (!refresh || !current) {
      current = result.media ?? null;
      strategies = result.strategies ?? {};
      components = result.components ?? null;
      renderAll();
    }
    diagnostics(result);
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
    if (current) return showConsoleToast(error.message, 'danger');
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
    const item = { ...kinds[kind] };
    if (el.value) item.strategy = el.value;
    else delete item.strategy;
    const processor = document.getElementById('processor-' + kind);
    if (processor && processor.value !== item.transformers?.[0]) {
      if (processor.value) item.transformers = [processor.value];
      else delete item.transformers;
    }
    if (Object.keys(item).length) kinds[kind] = item;
    else delete kinds[kind];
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
    source: { maxBytes: numberValue('sourceBytes'), timeoutMs: numberValue('mediaTimeout') },
    derive: { ffmpegPath: textValue('mediaFfmpeg'), frames: { count: numberValue('frameCount'), width: numberValue('frameWidth') } },
    audio: { ...current?.audio, enabled: getSwitch(document.getElementById('audioEnabled')), dir: textValue('audioDir'),
      maxSeconds: numberValue('audioSeconds'), maxPerMinute: numberValue('audioMinute'), maxPerHour: numberValue('audioHour'),
      defaultVolume: numberValue('audioVolume') / 100 },
    generators: [
      ...(current?.generators ?? []).filter(id => !components?.generators?.some(g => g.id === id)),
      ...(components?.generators ?? []).filter(g => getSwitch(document.getElementById('generator-' + g.id))).map(g => g.id),
    ],
    transformers: { ...current?.transformers, whisper: { ...current?.transformers?.whisper, endpoint: textValue('speechUrl'),
      model: textValue('speechModel'), ...(textValue('speechKey') ? { apiKey: textValue('speechKey') } : {}) } },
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
    document.getElementById('speechKey').value = '';
    void loadMedia(true, false);
    return { ok: true, message: '已保存' };
  },
};

export function initMediaSection() {
  const host = document.getElementById('mediaPanel');
  if (!host) return;
  host.innerHTML = `<section class="card">
    <h2>接收与投递</h2>
    <p class="meta">所有附件都保留原件引用。自动处理会根据模型能力选择直投、抽帧或转写。选择「仅引用」可关闭自动取件。</p>
    <div id="mediaFields"></div>
    <h3>按类型指定策略</h3><div id="mediaKinds"></div>
  </section>
  <section class="card"><h2>原件与处理器</h2><div id="mediaProcessing"></div></section>
  <section class="card"><h2>媒体组件</h2><div id="mediaComponents"></div></section>
  <section class="card"><h2>最近处理</h2><div id="mediaTrace"></div></section>
  <section class="card"><h2>音频素材</h2>
    <button type="button" class="btn" id="mediaLoadLibrary">查看素材</button>
    <audio controls hidden id="mediaPlayer"></audio><div id="mediaLibrary"></div>
  </section>
  <section class="card"><h2>本地存储</h2>
    <p class="meta" id="mediaStorageStats">正在读取存储用量…</p>
    <button type="button" class="btn danger" id="mediaClearCache">清空工件</button>
  </section>`;
  host.querySelector('#mediaLoadLibrary').addEventListener('click', loadLibrary);
  host.querySelector('#mediaLibrary').addEventListener('click', async event => {
    const id = event.target.closest('[data-play-media]')?.dataset.playMedia;
    if (!id) return;
    try {
      const result = await api('/api/config/media/library?id=' + encodeURIComponent(id));
      if (!result.data) throw new Error(result.error || '音频不可用');
      const audio = host.querySelector('#mediaPlayer');
      audio.src = 'data:' + result.mime + ';base64,' + result.data;
      audio.hidden = false;
      await audio.play();
    } catch (error) { showConsoleToast(error.message, 'danger'); }
  });
  host.querySelector('#mediaClearCache')?.addEventListener('click', async () => {
    try {
      if (!await confirmBox({ message: '清空所有已生成的媒体工件及派生文件？原平台文件、素材库和工作区文件会保留。', danger: true, confirmText: '清空' })) return;
      const result = await api('/api/media/clear', 'POST', {});
      if (result.ok === false) throw new Error(result.error || '清除失败');
      showConsoleToast(`已清空 ${result.removed ?? 0} 项工件`, 'success');
      await loadMedia(true, false);
    } catch (error) {
      showConsoleToast(`清除失败：${error?.message ?? error}`, 'danger');
    }
  });
}

export { loadMedia };
