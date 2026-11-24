/**
 * 投递策略：把「这一轮有哪些媒体」排成「哪些直投、哪些转写、哪些只给提示」。
 *
 * 纯函数：不做 I/O、不碰注册表实体，只吃参数。取数与编码在 `materialize.mjs`，
 * 变成执行体原生 part 在 renderer 里，转写/抽帧在 transformer 里；这里只决定去向与预算裁剪。
 */

import { budgetOf, strategyOf } from './config.mjs';

const DIRECT = 'direct';
const AUTO = 'auto';
const PASSIVE = new Set(['path', 'hint']);

/** 模态的人话名（用于提示文案；未知模态用它自己的 id）。 */
const KIND_NAMES = {
  image: '图片',
  sticker: '表情',
  face: '表情',
  audio: '语音',
  video: '视频',
  file: '文件',
};

export function kindName(kind) {
  return KIND_NAMES[kind] ?? String(kind ?? '媒体');
}

/** 提示原因的人话描述。 */
const REASON_TEXT = {
  group: '本条是群聊消息',
  unsupported: '本平台不能直接收这类内容',
  strategy: '配置要求只给提示',
  unavailable: '配置的处理组件当前不可用',
  items: '超过单条消息的条数上限',
  bytes: '超过单条消息的字节上限',
  pixels: '超过像素上限',
  failed: '取数失败',
};

/**
 * 现有能力：由注册表里该执行体的 renderer 与 transformer 声明，不写死在桥接。
 *
 * `strategies` 按「越直接越优先」给出每个模态此刻可用的策略（可用性已过滤）；
 * 某模态连 `path`/`hint` 之外的策略都没有时，仍可投递提示，所以 `kinds` 覆盖全部已知模态。
 *
 * 返回 `{ kinds: Set<string>, strategies: Map<kind, string[]>, limits: { maxItems, maxBytes, maxPixels } }`。
 */
export function capabilityOf(registry, agent = 'dsh') {
  const kinds = new Set();
  const strategies = new Map();
  const modalities = new Set();
  const limits = { maxItems: Infinity, maxBytes: Infinity, maxPixels: Infinity };
  for (const kind of registry.kinds()) {
    kinds.add(kind);
    strategies.set(kind, registry.strategiesFor(kind, agent));
    const renderer = registry.rendererFor(kind, agent);
    if (renderer) {
      const modality = registry.modalityOf ? registry.modalityOf(kind) : kind;
      modalities.add(modality);
    }
    if (!renderer?.limits) continue;
    for (const key of ['maxItems', 'maxBytes', 'maxPixels']) {
      const value = Number(renderer.limits[key]);
      if (value > 0) limits[key] = Math.min(limits[key], value);
    }
  }
  return { kinds, strategies, modalities, limits };
}

/** 学到的「执行体不收这个模态」：把该模态的 `direct` 从能力里摘掉，其余档位保留。 */
export function withoutModality(capability, modality, modalityOf = (kind) => kind) {
  if (!capability || !modality) return capability;
  const strategies = new Map();
  for (const [kind, list] of capability.strategies ?? []) {
    strategies.set(kind, modalityOf(kind) === modality ? list.filter((name) => name !== 'direct') : list);
  }
  const modalities = new Set([...(capability.modalities ?? [])].filter((name) => name !== modality));
  return { ...capability, strategies, modalities };
}

/** 阶梯顺序：越靠前越不损失信息。 */
export const DELIVERY_LADDER = ['direct', 'transcribe', 'extract', 'path', 'hint'];

/**
 * 挑一档：配置点名且可用就直接用；点名的组件不在可用列表时，沿阶梯继续往下找。
 * 返回 `{ strategy, fellBack }`。
 */
export function chooseStrategy(configured, available) {
  const list = Array.isArray(available) && available.length ? available : ['hint'];
  if (!configured || configured === AUTO) {
    return { strategy: list.find((name) => DELIVERY_LADDER.includes(name)) ?? 'hint', fellBack: false };
  }
  if (list.includes(configured)) return { strategy: configured, fellBack: false };
  const from = Math.max(0, DELIVERY_LADDER.indexOf(configured)) + 1;
  const next = DELIVERY_LADDER.slice(from).find((name) => list.includes(name));
  return { strategy: next ?? 'hint', fellBack: true };
}

/**
 * @param {object} input
 * @param {'direct'|'group'} input.chatKind  会话类型
 * @param {boolean} input.directed  这一轮是不是冲着我来的（私聊、@、引用）
 * @param {object[]} input.refs  MediaRef 数组，顺序即展示序号
 * @param {object} input.config  `config.media`
 * @param {object} input.capability  见 `capabilityOf`
 * @param {object} [input.budget]  覆盖预算（不传则取 `config.media.defaults.budget`）
 * @returns {{ inline: object[], transforms: object[], paths: object[], hints: object[], dropped: object[] }}
 */
export function mediaInjectionPolicy({ chatKind = 'direct', directed = true, refs = [], config, capability, budget } = {}) {
  const bound = budget ?? budgetOf(config);
  const caps = capability?.limits ?? {};
  const maxItems = Math.max(0, Math.min(bound.maxItems, caps.maxItems ?? Infinity));
  const maxBytes = Math.max(0, Math.min(bound.maxBytes, caps.maxBytes ?? Infinity));
  const maxPixels = Math.max(0, Math.min(bound.maxPixels, caps.maxPixels ?? Infinity));

  const inline = [];
  const transforms = [];
  const paths = [];
  const hints = [];
  const dropped = [];
  let bytes = 0;
  let kept = 0;

  let index = 0;
  for (const ref of Array.isArray(refs) ? refs : []) {
    index += 1;
    if (!ref || typeof ref !== 'object') continue;
    const kind = String(ref.kind ?? '');
    const hint = (reason) => hints.push({ index, kind, reason });
    if (capability && !capability.kinds?.has(kind)) {
      hint('unsupported');
      continue;
    }
    const configured = strategyOf(config, kind);
    if (configured === 'hint') {
      hint('strategy');
      continue;
    }
    if (chatKind === 'group' && !directed) {
      hint('group');
      continue;
    }
    const available = capability?.strategies?.get(kind) ?? [DIRECT];
    // `path` 只有在引用本身带本地路径时才成立；只有 URL 的媒体给不出可读文件。
    const inner = ref?.ref ?? {};
    const hasLocalPath = Boolean(inner.path || inner.file);
    const usable = hasLocalPath ? available : available.filter((name) => name !== 'path');
    if (configured !== AUTO && configured !== 'hint' && !PASSIVE.has(configured) && !usable.includes(configured)) {
      // 用户点名了处理器，但它没装/不可用：说清原因，不悄悄换一条路径糊过去。
      hint('unavailable');
      continue;
    }
    const picked = chooseStrategy(configured, usable);
    const strategy = picked.strategy;
    if (strategy === 'hint') {
      // 配置显式要提示，或此刻没有任何能处理它的组件
      hint(configured === 'hint' ? 'strategy' : 'unsupported');
      continue;
    }
    if (!available.includes(strategy) && !PASSIVE.has(strategy)) {
      // 配置指定了组件但组件没装/不可用：说清原因，别把消息静默吞掉
      hint('unavailable');
      continue;
    }
    if (kept + 1 > maxItems) {
      dropped.push({ index, kind, reason: 'items' });
      continue;
    }
    const itemBytes = Number(ref.bytes);
    if (itemBytes > 0 && bytes + itemBytes > maxBytes) {
      dropped.push({ index, kind, reason: 'bytes' });
      continue;
    }
    const pixels = Number(ref.width) * Number(ref.height);
    if (Number.isFinite(pixels) && pixels > maxPixels) {
      dropped.push({ index, kind, reason: 'pixels' });
      continue;
    }
    if (itemBytes > 0) bytes += itemBytes;
    kept += 1;
    if (strategy === DIRECT) inline.push({ index, kind, ref });
    else if (strategy === 'path') paths.push({ index, kind, ref });
    else transforms.push({ index, kind, ref, strategy });
  }
  return { inline, transforms, paths, hints, dropped };
}

/** 媒体提示统一指向工件工具：图片按消息 id 回查原图，其余类型要拿字节就走同一套工具。 */
const IMAGE_LIKE = new Set(['image', 'sticker', 'face']);

/** 把策略产出的提示拼成一段文字（空则不返回空行）。 */
export function renderMediaHints(hints) {
  const lines = [];
  for (const hint of Array.isArray(hints) ? hints : []) {
    const name = kindName(hint.kind);
    const why = REASON_TEXT[hint.reason] ?? '未直投';
    const tail = IMAGE_LIKE.has(hint.kind)
      ? '，需要时可用 inbox_snapshot（op=snapshot）找到这条消息，再用 media_inspect 按 ref 取回原图'
      : '，需要时可用 inbox_snapshot（op=snapshot）找到这条消息，再用 media_inspect / media_read 取回内容';
    lines.push(`[${name} ${hint.index}：${why}${tail}]`);
  }
  return lines.join('\n');
}

/** 执行体明确说不收图时，把这一轮的图片换成一行说明。 */
export function renderMediaUnsupported(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map((item) => `[${kindName(item.kind)} ${item.index}：当前模型不收图，已省略]`)
    .join('\n');
}

/** 物化失败时的占位：必须说清「本来有什么」与「为什么没给」。 */
export function renderMediaFailure(item, reason) {
  const name = kindName(item?.kind);
  return `[${name} ${item?.index ?? ''}：${reason || REASON_TEXT.failed}]`.replace('  ', ' ');
}

/** 转写/抽帧成功后的文字形态（transformer 的 `text` 结果走这里，保留「谁说的」序号）。 */
export function renderMediaText(item, text) {
  const name = kindName(item?.kind);
  return `[${name} ${item?.index ?? ''}：${String(text ?? '').trim()}]`.replace('  ', ' ');
}

/** 图片派生（抽帧/封面）：说明多出了几张图，避免模型以为凭空多了几张图。 */
export function renderMediaArtifact(item, count = 0) {
  const name = kindName(item?.kind);
  const head = `[${name} ${item?.index ?? ''}：`.replace('  ', ' ');
  if (Number(count) > 0) return `${head}已抽 ${Number(count)} 张图，见下方图片]`;
  return `${head}已派生，见下方内容]`;
}

/** `path` 策略：取不到字节时给本地路径；连路径都没有就按失败说明。 */
export function renderMediaPath(item, path) {
  const name = kindName(item?.kind);
  if (path) return `[${name} ${item?.index ?? ''}：本地路径 ${path}]`.replace('  ', ' ');
  return renderMediaFailure(item, '这条消息只留了引用，没有可取回的字节');
}
