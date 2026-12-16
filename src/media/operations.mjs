import { accessOriginal, original, publicMedia } from './resources.mjs';
import { deriveMedia } from './derive.mjs';
import { strategyOf } from './config.mjs';

async function saveOutput(result, deps) {
  const { bytes, kind, mime, name } = result;
  deps.signal?.throwIfAborted();
  deps.authorize();
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > deps.config.outbound.maxBytes) {
    throw new Error('生成结果为空或超出大小限制');
  }
  const entry = await deps.store.put({ kind, mime, name, bytes, origin: { conversation: deps.key, platform: deps.platform } });
  return { id: entry.id, kind, mime, name, bytes: bytes.length };
}

export async function executeMedia(request, deps) {
  const { op, id } = request;
  const { registry, config, signal, key } = deps;
  if (op === 'library') return { ok: true, audio: deps.library?.() ?? [] };
  if (op === 'catalog' || op === 'generate') {
    await registry.probe();
    const generators = registry.describeAll().generators.filter(g => g.available && config.generators.includes(g.id));
    if (op === 'catalog') return { ok: true, generators };
    const entry = registry.generatorFor(request.generator);
    if (!entry || !config.generators.includes(entry.id)) throw new Error('生成器未授权或不可用');
    const text = String(request.text ?? '').trim();
    if (!text || text.length > 4000) throw new Error('请输入 1 至 4000 字');
    deps.authorize();
    const result = await entry.run({ text, signal });
    if (!entry.kinds.includes(result.kind)) throw new Error('生成器输出类型与声明不符');
    return { ok: true, ...await saveOutput(result, deps) };
  }
  const ref = await deps.find(id);
  if (op !== 'process') return accessOriginal(ref, request, deps);
  if (!ref || ref.scope.conversation !== key) throw new Error('附件不可见');
  await registry.probe();
  const { atMs, startMs, endMs } = request;
  const positions = [atMs, startMs, endMs].filter(n => n != null);
  if (positions.length && (ref.kind !== 'video' || positions.some(n => !Number.isSafeInteger(n) || n < 0) ||
      (atMs != null && positions.length !== 1) || endMs <= (startMs ?? 0))) {
    throw new Error('请指定有效的视频时间点或区间');
  }
  const selected = strategyOf(config, ref.kind);
  const preferred = config.kinds[ref.kind]?.transformers;
  const strategy = ['auto', 'address', 'direct', 'hint'].includes(selected)
    ? registry.transformersFor(ref.kind).find(t => !preferred?.length || preferred.includes(t.id))?.strategy : selected;
  const processor = registry.transformerFor(ref.kind, strategy, preferred);
  if (!processor) throw new Error('没有获准使用的处理器');
  const materialized = await original(ref, { ...deps, fileInput: processor.fileInput });
  if (!materialized.bytes && !materialized.path) throw new Error('原件不可用');
  const output = await deriveMedia({ id, meta: publicMedia(ref) }, { registry, preferred, strategy, materialized, signal,
    config: { ...config.transformers, ffmpeg: { ...config.derive.frames, atMs, startMs, endMs }, audioTransformers: config.kinds.audio?.transformers,
      audioEnabled: ['auto', 'transcribe'].includes(strategyOf(config, 'audio')) } });
  const images = [];
  for (const image of output.images.slice(0, config.derive.frames.count)) {
    images.push({ ...await saveOutput({ ...image, kind: 'image' }, deps), atMs: image.atMs });
  }
  if (!output.text && !images.length) return { ok: false, error: '没有可用的处理结果，请检查时间范围和组件状态' };
  return { ok: true, text: output.text.slice(0, 16000), images,
    ...(output.reason ? { note: '部分处理未完成' } : {}) };
}

export async function outputResource(id, deps) {
  const { key, store } = deps;
  if (/^m_[a-f0-9]{16}$/.test(id)) {
    const hit = await store.get(id);
    if (!hit || hit.meta.origin?.conversation !== key) return null;
    return { ...publicMedia(hit.meta), mediaId: id, scope: hit.meta.origin, payload: hit.bytes };
  }
  if (id.startsWith('a_')) return deps.audio?.(id);
  const ref = deps.lookup(id);
  return ref?.scope?.conversation === key ? ref : null;
}

export async function outputSegment(media, deps) {
  const type = media.as ?? media.type;
  let name = media.name;
  let file = media.path ?? media.url;
  if (media.id) {
    const ref = await deps.find(media.id);
    if (!ref) throw new Error('资源已过期或不属于当前会话');
    const modality = deps.registry.modalityOf(ref.kind);
    if (type !== 'file' && type !== (modality === 'audio' ? 'voice' : modality)) throw new Error('资源类型与发送形式不匹配');
    const source = await original(ref, deps);
    if (!source.bytes?.length || source.bytes.length > deps.config.outbound.maxBytes) throw new Error('原件不可用或超出发送预算');
    file = 'base64://' + source.bytes.toString('base64');
    name ??= ref.name;
  }
  if (!file) throw new Error('缺少媒体来源');
  const data = /^https?:\/\//i.test(file) ? { url: file } : { file };
  if (name) data.name = String(name);
  return { type, data };
}
