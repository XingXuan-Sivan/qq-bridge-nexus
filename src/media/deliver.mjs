/**
 * 投递：把策略结果真正变成提示行与执行体内容块。
 *
 * 一条媒体先算地址（`address.mjs`），再决定要不要花字节：
 *   `direct`    → 读字节/下载 → renderer 变原生 part
 *   `transform` → 读字节 → transformer 变文字或派生图片
 *   `address`   → 只给地址行（默认档）
 *
 * 失败一律留下说得清的一行，不允许静默吞掉。
 */

import { artifactAddress, resolveAddress } from './address.mjs';
import { deriveMedia } from './derive.mjs';
import { materialize } from './materialize.mjs';
import {
  mediaInjectionPolicy,
  renderMediaAddress,
  renderMediaArtifact,
  renderMediaFailure,
  renderMediaHints,
  renderMediaText,
} from './policy.mjs';

/**
 * @param {object} input
 * @param {object[]} input.refs
 * @param {'direct'|'group'} input.chatKind
 * @param {boolean} input.directed
 * @param {object} input.config              `config.media`
 * @param {object} input.capability
 * @param {object} input.registry
 * @param {object} input.store
 * @param {string} [input.agent]            执行体 id，默认 `dsh`
 * @param {object} [input.origin]
 * @param {(filePath: string) => Promise<Buffer>} [input.readFile]
 * @param {(filePath: string) => Promise<boolean>|boolean} [input.exists]
 * @param {(kind: string) => string[]} [input.preferredOf]  某 kind 的 transformer 优先清单
 * @param {object} [input.deriveConfig]     抽帧/转写参数
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<{ parts: object[], lines: string[], hintText: string, stats: object }>}
 */
export async function deliverMedia({
  refs = [],
  chatKind = 'direct',
  directed = true,
  config,
  capability,
  registry,
  store,
  agent = 'dsh',
  origin = {},
  readFile = null,
  exists = null,
  preferredOf = () => [],
  deriveConfig = {},
  signal,
} = {}) {
  const empty = { parts: [], lines: [], hintText: '', inlineItems: [], stats: { items: 0, direct: 0, transform: 0, address: 0, none: 0 } };
  if (!Array.isArray(refs) || refs.length === 0) return empty;

  const plan = mediaInjectionPolicy({ chatKind, directed, refs, config, capability });
  const limits = {
    maxBytes: Number(config?.defaults?.budget?.maxBytes) || 0,
    maxPixels: Number(config?.defaults?.budget?.maxPixels) || 0,
  };
  const parts = [];
  const lines = [];
  const stats = { items: plan.inline.length + plan.transforms.length + plan.addresses.length, direct: 0, transform: 0, address: 0, none: 0 };

  // 地址只是「省一次取数」的捷径：没有地址不等于拿不到字节——平台解析器照样能凭
  // 消息里的 id 或 file 去取。所以 direct/transform 一律尝试取数，失败才落到文案。
  const addressOf = (item) => resolveAddress(item.ref, { registry, store, exists });
  const fetchMedia = (item, address) => materialize(item.ref, {
    registry,
    store,
    config: limits,
    origin,
    signal,
    address: address?.type === 'none' ? null : address,
    readFile,
  }).catch((error) => ({ reason: String(error?.message ?? error) }));

  for (const item of plan.inline) {
    const address = await addressOf(item);
    const materialized = await fetchMedia(item, address);
    const renderer = registry.rendererFor(item.kind, agent);
    const part = materialized?.bytes && renderer ? renderer.render(item, materialized) : null;
    if (part) {
      stats.direct += 1;
      parts.push(part);
      continue;
    }
    stats.none += 1;
    const why = materialized?.reason || address.reason || '当前平台不能直接收这类内容';
    parts.push({ type: 'text', text: renderMediaAddress(item, { type: 'none', reason: why }) });
  }

  for (const item of plan.transforms) {
    const address = await addressOf(item);
    const materialized = await fetchMedia(item, address);
    const artifact = materialized.artifact ?? (address.type === 'artifact' ? { id: address.id, meta: address.meta } : null);
    if (!artifact) {
      stats.none += 1;
      const why = materialized?.reason || address.reason || '取不到媒体字节';
      parts.push({ type: 'text', text: renderMediaAddress(item, { type: 'none', reason: why }) });
      continue;
    }
    const derived = await deriveMedia(artifact, {
      strategy: item.strategy,
      registry,
      store,
      config: deriveConfig,
      preferred: preferredOf(item.kind),
      materialized,
      signal,
    });
    if (derived.text) {
      stats.transform += 1;
      parts.push({ type: 'text', text: renderMediaText(item, derived.text) });
      continue;
    }
    if (derived.images.length === 0) {
      parts.push({ type: 'text', text: renderMediaFailure(item, derived.reason || '处理失败') });
      continue;
    }
    stats.transform += 1;
    parts.push({ type: 'text', text: renderMediaArtifact(item, derived.images.length) });
    const imageRenderer = registry.rendererFor('image', agent);
    for (const image of derived.images) {
      const part = imageRenderer
        ? imageRenderer.render({ kind: 'image', index: item.index, ref: item.ref }, { mime: image.mime, base64: image.bytes.toString('base64'), name: image.name })
        : null;
      if (part) parts.push(part);
    }
  }

  // 地址档不能只丢一句「有个链接」：模型既打不开 http、也猜不到令牌。
  // 所以这里替它把字节取回来存成工件（内容寻址，重复引用只下一次），给 id + 路径；
  // 真的取不回来才说原因。每轮最多取 `maxItems` 份，避免一次唤醒拖一堆下载。
  let fetchesLeft = Number(config?.defaults?.budget?.maxItems) || 3;
  for (const item of plan.addresses) {
    const address = await addressOf(item);
    if (address.type === 'artifact' || address.type === 'local') {
      stats.address += 1;
      lines.push(renderMediaAddress(item, address));
      continue;
    }
    if (fetchesLeft > 0) {
      fetchesLeft -= 1;
      const materialized = await fetchMedia(item, address);
      const saved = materialized?.artifact;
      if (saved?.id) {
        stats.address += 1;
        lines.push(renderMediaAddress(item, artifactAddress({ id: saved.id, path: saved.path, meta: saved.meta })));
        continue;
      }
      stats.none += 1;
      const why = materialized?.reason || address.reason || '取不到文件';
      lines.push(renderMediaAddress(item, { type: 'none', reason: why }));
      continue;
    }
    stats.none += 1;
    lines.push(renderMediaAddress(item, { type: 'none', reason: address.reason || '本轮取数额度用完' }));
  }

  const hintText = renderMediaHints([...plan.hints, ...plan.dropped]);
  return { parts, lines, hintText, inlineItems: plan.inline, stats };
}
