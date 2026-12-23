import { randomUUID } from 'node:crypto';
import { agentSource, validateTarget } from './inputs.mjs';
import { accessOriginal, imageContent, original, publicMedia } from './resources.mjs';
import { deriveConfig, deriveMedia } from './derive.mjs';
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
  const { op } = request;
  const { registry, config, signal } = deps;
  if (['catalog', 'library', 'generate'].includes(op) &&
      ['id', 'url', 'path', 'messageId', 'index', 'kind'].some(field => request[field] != null)) {
    return fail('input', '查询目录和生成媒体无需提供文件来源');
  }
  if (op === 'library') return { ok: true, audio: deps.library?.() ?? [] };
  if (op === 'catalog' || op === 'generate') {
    await registry.probe();
    const catalog = registry.describeAll();
    const generators = catalog.generators.filter(g => g.available && config.generators.includes(g.id));
    if (op === 'catalog') {
      const kinds = new Set(['image', 'audio', 'video', 'file', ...registry.kinds()]);
      for (const t of catalog.transformers) for (const kind of t.kinds) if (kind !== '*') kinds.add(kind);
      return { ok: true, generators, sources: ['id', 'path', 'url'], maxBytes: config.source.maxBytes,
        processing: [...kinds].map(kind => processingInfo(kind, deps)).filter(item => item.strategy) };
    }
    const entry = registry.generatorFor(request.generator);
    if (!entry || !config.generators.includes(entry.id)) throw new Error('生成器未授权或不可用');
    const text = String(request.text ?? '').trim();
    if (!text || text.length > 4000) throw new Error('请输入 1 至 4000 字');
    deps.authorize();
    const result = await entry.run({ text, signal });
    if (!entry.kinds.includes(result.kind)) throw new Error('生成器输出类型与声明不符');
    return { ok: true, ...await saveOutput(result, deps) };
  }
  if (!['inspect', 'process', 'open', 'read', 'save'].includes(op)) return fail('input', '未知的媒体操作');
  const invalid = validateTarget(request);
  if (invalid) return invalid;
  const id = request.messageId ? deps.resolveMessage(request.messageId, request.index) : request.id;
  if (request.messageId && !id) return missing();
  if (!['inspect', 'process'].includes(op)) return accessOriginal(await deps.find(id), request, deps);
  try {
    return await handleInput({ ...request, id }, deps);
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') return fail('timeout', '媒体操作已取消或超时，可缩小处理范围后重试');
    throw error;
  }
}

const fail = (stage, error) => ({ ok: false, stage, error });
const missing = () => fail('lookup', '附件不存在、已过期或不属于当前会话');

function processorFor(kind, { registry, config }) {
  const strategy = strategyOf(config, kind);
  const preferred = config.kinds[kind]?.transformers;
  if (!['auto', 'address', 'direct', 'hint'].includes(strategy)) return registry.transformerFor(kind, strategy, preferred);
  const pool = registry.transformersFor(kind);
  return (preferred?.length ? preferred.map(id => pool.find(t => t.id === id)).find(Boolean) : pool[0]) ?? null;
}

function processingInfo(kind, deps, processor = processorFor(kind, deps)) {
  const direct = !processor && kind === 'image' && deps.imageInput;
  return { kind, strategy: processor?.strategy ?? (direct ? 'direct' : null), processor: processor?.id,
    produces: processor?.produces ?? (direct ? 'image' : undefined),
    ...(processor && kind === 'video' ? { parameters: ['atMs', 'startMs', 'endMs'] } : {}) };
}

async function handleInput(request, deps) {
  const { id, op, atMs, startMs, endMs } = request;
  const { registry, config, signal } = deps;
  const positions = [atMs, startMs, endMs].filter(n => n != null);
  if (positions.length && (op !== 'process' || positions.some(n => !Number.isSafeInteger(n) || n < 0) ||
      (atMs != null && positions.length !== 1) || (endMs != null && endMs <= (startMs ?? 0)))) {
    return fail('input', '视频只接受毫秒时间点 atMs 或有效的 startMs、endMs 区间');
  }
  signal?.throwIfAborted();
  let source;
  if (id) {
    const ref = await deps.find(id);
    if (!ref || ref.mediaId !== id || ref.scope?.conversation !== deps.key) return missing();
    source = { ref, materialize: fileInput => original(ref, { ...deps, fileInput }) };
  } else {
    deps.authorize();
    source = await agentSource(request, deps);
    if (source.error) return source;
  }
  const { ref } = source;
  const { kind } = ref;
  if (positions.length && kind !== 'video') return fail('input', '仅视频可指定时间范围，请检查目标文件');
  await registry.probe({ kinds: kind === 'video' ? ['video', 'audio'] : [kind] });
  signal?.throwIfAborted();
  deps.authorize();
  const processor = processorFor(kind, deps);
  const meta = publicMedia(ref);
  const processing = processingInfo(kind, deps, processor);
  // 会话引用允许仅查元数据。主动提供的文件已取到，可交由组件补足时长等信息。
  if (op === 'inspect' && id) return { ...await accessOriginal(ref, request, deps), processing };
  const inspection = { ok: true, ...meta, processing };
  if (op === 'inspect' && !processor?.inspect) return inspection;
  if (!processing.strategy) return fail('strategy', '当前没有可用的 ' + kind + ' 处理器，请查 catalog 或用自己的工具处理目标原件');
  const materialized = await source.materialize(processor?.fileInput).catch(() => null);
  signal?.throwIfAborted();
  deps.authorize();
  if (!materialized?.bytes && !materialized?.path) {
    return fail('source', /超限|上限/.test(materialized?.reason) ? '原件超过取件上限' : '未能读取目标文件，请检查来源是否可用');
  }
  const artifact = { id: id || randomUUID(), meta };
  if (op === 'inspect') {
    let result;
    try {
      result = await processor.inspect({ artifact, materialized, name: ref.name,
        config: config.transformers[processor.id] ?? {}, signal });
    } catch {
      signal?.throwIfAborted();
      return fail('inspect', '探测失败，请检查文件格式和组件状态');
    }
    signal?.throwIfAborted();
    deps.authorize();
    if (!result || result.error) return fail('inspect', result?.error || '未能探测文件信息');
    const { width, height, durationMs, codec, hasAudio, hasSubtitles } = result;
    return { ...inspection, width: width ?? meta.width, height: height ?? meta.height,
      durationMs: durationMs ?? meta.durationMs, codec, hasAudio, hasSubtitles };
  }
  if (!processor) {
    const image = imageContent(materialized.bytes, deps);
    return image ? { ok: true, ...image } : fail('process', '图片格式不受支持或超过投递限制，请先缩小或转换图片');
  }
  const output = await deriveMedia(artifact, { registry, preferred: config.kinds[kind]?.transformers,
    strategy: processor.strategy, materialized, signal, selection: { atMs, startMs, endMs }, config: deriveConfig(config) });
  signal?.throwIfAborted();
  deps.authorize();
  if (output.failed) return fail('process', '处理组件执行失败，请检查格式、大小和组件状态');
  const images = [];
  for (const image of output.images.slice(0, 12)) {
    images.push({ ...await saveOutput({ ...image, kind: 'image' }, deps), atMs: image.atMs });
  }
  if (!output.text && !images.length) return fail('process', output.reason || '没有可用的处理结果');
  return { ok: true, text: output.text.slice(0, 16000), images,
    ...(images.length ? { next: '用 open 和返回的图片 id 查看画面' } : {}),
    ...(output.reason ? { note: output.reason } : {}) };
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
