import { strategyOf } from './config.mjs';

export function deriveConfig(config, audioTransformers = config?.kinds?.audio?.transformers) {
  return { ...config?.transformers, audioTransformers,
    audioEnabled: ['auto', 'transcribe'].includes(strategyOf(config, 'audio')) };
}

/** @param {object} artifact `{ id, meta }` */
export async function deriveMedia(artifact, {
  strategy,
  registry,
  store,
  config = {},
  preferred = [],
  selection = {},
  materialized,
  signal,
} = {}) {
  const empty = (reason) => ({ text: '', images: [], reason });
  if (!artifact?.id) return empty('没有可派生的工件');
  if (!strategy) return empty('没有指定派生策略');

  const kind = String(artifact.meta?.kind ?? '');
  const transformer = registry?.transformerFor?.(kind, strategy, preferred) ?? null;
  if (!transformer) return empty(`没有可用的「${strategy}」处理器`);

  const chain = registry.transformerChain?.(kind, strategy, preferred) ?? [transformer];
  const speech = registry.transformerFor('audio', 'transcribe', config.audioTransformers);
  const transcribe = speech && config.audioEnabled ? async input => {
    const result = await speech.run({ name: 'speech.wav', materialized: input, config: config[speech.id] ?? {}, signal });
    if (!result?.text) throw new Error('没有转写结果');
    return result.text;
  } : null;
  const run = async index => {
    signal?.throwIfAborted();
    const current = chain[index];
    let downstream;
    const next = index + 1 < chain.length ? () => downstream ??= run(index + 1) : undefined;
    const result = await current.run({
      artifact, materialized, name: artifact?.meta?.name ?? '',
      config: config?.[current.id] ?? {}, selection, transcribe, signal, next,
    });
    return result;
  };
  let result;
  try {
    result = await run(0);
    signal?.throwIfAborted();
  } catch (error) {
    // 异常仅供内部诊断。调用方只能看到组件主动返回的公开说明。
    return { ...empty(`派生失败：${error?.message ?? error}`), failed: true };
  }
  if (result?.error) return empty(String(result.error));

  // 文本派生：落一份 transcript.txt，提示层只需要文字与工件 id。
  const text = typeof result?.text === 'string' ? result.text.trim() : '';
  if (text && store) {
    await store.putDerived(artifact.id, { name: 'transcript.txt', bytes: Buffer.from(text), mime: 'text/plain' });
  }
  const images = [];
  for (const image of result?.images ?? []) {
    if (!Buffer.isBuffer(image?.bytes) || image.bytes.length === 0) continue;
    if (!store) { images.push(image); continue; }
    try {
      const saved = await store.putDerived(artifact.id, {
        name: image.name || `frame-${images.length + 1}.jpg`,
        bytes: image.bytes,
        mime: image.mime || 'image/jpeg',
      });
      images.push({ name: saved.name, path: saved.path, mime: saved.mime, bytes: saved.bytes });
    } catch (error) {
      return empty(`派生件保存失败：${error?.message ?? error}`);
    }
  }
  if (!text && images.length === 0) return empty(result?.reason || '派生没有产出可用内容');
  return { text, images, reason: result.warnings?.join('，') ?? '' };
}
