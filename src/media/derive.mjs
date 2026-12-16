/**
 * 派生：把一份工件加工成可以直接投递的形态。
 *
 * 两种产物：
 *   - `text`：转写结果（音频、以及未来能抽文本的组件）；
 *   - `images`：抽帧、封面（视频、动画表情）。
 *
 * 派生件写进 `derived/<id>/`，与入站工件共享生命周期；这里只负责调度与落盘，
 * 具体怎么抽由注册表里的 transformer 决定。
 */

/** @param {object} artifact `{ id, meta }` */
export async function deriveMedia(artifact, {
  strategy,
  registry,
  store,
  config = {},
  preferred = [],
  materialized,
  signal,
} = {}) {
  const empty = (reason) => ({ text: '', images: [], reason });
  if (!artifact?.id) return empty('没有可派生的工件');
  if (!strategy) return empty('没有指定派生策略');

  const kind = String(artifact.meta?.kind ?? '');
  const transformer = registry?.transformerFor?.(kind, strategy, preferred) ?? null;
  if (!transformer) return empty(`没有可用的「${strategy}」处理器`);

  const speech = registry.transformerFor('audio', 'transcribe', config.audioTransformers);
  const transcribe = speech && config.audioEnabled ? async input => {
    const result = await speech.run({ name: 'speech.wav', materialized: input, config: config[speech.id] ?? {}, signal });
    if (!result?.text) throw new Error('没有转写结果');
    return result.text;
  } : null;
  let result;
  try {
    result = await transformer.run({
      artifact,
      materialized,
      store,
      // 文件类处理器要靠文件名判类型（扩展名比 mime 可信）。
      name: artifact?.meta?.name ?? '',
      config: config?.[transformer.id] ?? {},
      transcribe,
      signal,
    });
  } catch (error) {
    return empty(`派生失败：${error?.message ?? error}`);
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
