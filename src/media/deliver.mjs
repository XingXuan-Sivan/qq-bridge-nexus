import { deriveMedia } from './derive.mjs';
import { bindMedia, original } from './resources.mjs';
import { budgetOf, strategyOf } from './config.mjs';
import { kindName, mediaInjectionPolicy, renderMediaHints, renderMediaText } from './policy.mjs';

export async function deliverMedia({
  refs = [], chatKind, directed, config, capability, registry, agent, origin = {},
  readFile, exists, preferredOf = () => [], deriveConfig = {}, signal,
} = {}) {
  const parts = [];
  const stats = { items: refs.length, direct: 0, transform: 0, address: 0, none: 0, trace: [] };
  const bound = bindMedia(refs, origin);
  refs = refs.map((ref, i) => ref.mediaId ? ref : bound[i]);
  const plan = mediaInjectionPolicy({ chatKind, directed, refs, config, capability });
  const budget = budgetOf(config);
  let left = Math.min(budget.maxBytes, capability?.limits?.maxBytes ?? Infinity);
  const lines = refs.map((ref, i) => '[' + kindName(ref.kind) + ' ' + (i + 1) + ' · ' + ref.mediaId + ']');
  for (const item of plan.addresses) {
    stats.address++;
    lines[item.index - 1] += item.note === 'group' ? ' 群聊未点名，仅引用' : ' 仅引用';
  }
  const automatic = [...plan.inline, ...plan.transforms].sort((a, b) => a.index - b.index);
  const deadline = AbortSignal.timeout(config?.source?.timeoutMs ?? 30000);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const append = async (item, material) => {
    const renderer = registry.rendererFor(item.kind, agent);
    if (!renderer || !material.bytes || material.bytes.length > left) return false;
    const part = await renderer.render(item, { ...material, base64: material.bytes.toString('base64') });
    if (!part) return false;
    left -= material.bytes.length;
    parts.push(part);
    return true;
  };
  for (const item of automatic) {
    const { ref, kind, index, strategy } = item;
    const start = Date.now();
    const trace = { id: ref.mediaId, kind, strategy: strategy ?? 'direct', index, status: 'reference' };
    const note = reason => { lines[index - 1] += ' ' + reason; };
    try {
      const processor = strategy && registry.transformerFor(kind, strategy, preferredOf(kind));
      const source = await original(ref, { registry, config, signal, readFile, exists,
        maxPixels: Math.min(budget.maxPixels, capability?.limits?.maxPixels ?? Infinity),
        fileInput: processor?.fileInput });
      if (!source.bytes && !source.path) {
        note(/超限|上限/.test(source.reason) ? '超过取件或像素上限' : '取件失败，可按引用重试');
        trace.status = 'source_failed';
        continue;
      }
      if (!strategy) {
        if (await append(item, source)) {
          trace.status = 'direct';
          stats.direct++;
          note('已附原件');
        } else note('格式或投递预算不允许直投');
        continue;
      }
      const derived = await deriveMedia({ id: ref.mediaId, meta: { ...ref, kind } }, {
        strategy, registry, preferred: preferredOf(kind), materialized: source, signal,
        config: { ...config?.transformers, ...deriveConfig, audioTransformers: preferredOf('audio'),
          audioEnabled: ['auto', 'transcribe'].includes(strategyOf(config, 'audio')) },
      });
      signal.throwIfAborted();
      const begin = parts.length;
      if (derived.text && left > 0) {
        let text = derived.text.slice(0, Math.min(16000, left));
        while (Buffer.byteLength(text) > left) text = text.slice(0, Math.floor(text.length * 0.8));
        if (text) {
          left -= Buffer.byteLength(text);
          parts.push({ type: 'text', text: renderMediaText(item, text) });
        }
      }
      const stamps = [];
      if (capability.modalities?.has('image')) {
        for (const img of derived.images.slice(0, config?.derive?.frames?.count ?? 6)) {
          if (await append({ ...item, kind: 'image' }, img)) stamps.push(img.atMs);
        }
      }
      if (stamps.length) note('已附 ' + stamps.length + ' 帧' + (stamps.every(Number.isFinite) ? '（约 ' + stamps.map(ms => (ms / 1000).toFixed(1)).join('、') + ' 秒）' : ''));
      else if (derived.images.length) note('未投递画面');
      if (parts.length > begin) {
        trace.status = 'processed';
        stats.transform++;
        if (derived.reason) note('部分处理未完成');
      } else note('未得到可投递的处理结果');
    } catch {
      trace.status = signal.aborted ? 'timeout' : 'failed';
      note(signal.aborted ? '处理已中止' : '处理失败');
    } finally {
      if (!['direct', 'processed'].includes(trace.status)) stats.none++;
      trace.ms = Date.now() - start;
      stats.trace.push(trace);
    }
  }
  for (const item of [...plan.addresses, ...plan.hints, ...plan.dropped]) {
    stats.trace.push({ id: refs[item.index - 1].mediaId, kind: item.kind, strategy: 'address',
      index: item.index, status: item.reason || item.note || 'reference', ms: 0 });
  }
  const hintText = renderMediaHints([...plan.hints, ...plan.dropped]);
  return { parts, lines, hintText, inlineItems: plan.inline, stats };
}
