import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveAddress } from './address.mjs';
import { materialize, sniffImageMime, getImageDimensions } from './materialize.mjs';

export function bindMedia(items, { platform, account = '', conversation, messageId, seq }) {
  return items.map((item, index) => {
    const scope = { platform, account, conversation, message: String(item.quoted?.message ?? messageId ?? 'seq:' + seq), index: item.quoted?.index ?? index + 1 };
    const fingerprint = JSON.stringify([scope, item.kind, item.ref, item.bytes, item.name]);
    const mediaId = 'm_' + createHash('sha256').update(fingerprint).digest('hex').slice(0, 32);
    return { ...item, origin: platform, scope, mediaId };
  });
}

export function publicMedia(item) {
  const { kind, mediaId, name, mime, bytes, width, height, durationMs, summary } = item;
  return { kind, mediaId, name, mime, bytes, width, height, durationMs, summary };
}

export async function readBounded(file, limit, signal) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('文件为空、不可读或超过取件上限');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(65536, bytes.length - offset), offset);
      if (!bytesRead) throw new Error('读取过程中原件发生变化');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function original(ref, { registry, config, signal, ...deps }) {
  const maxBytes = config?.source?.maxBytes ?? 64 * 1024 * 1024;
  signal?.throwIfAborted();
  if (ref.payload) {
    if (ref.payload.length > maxBytes) return { reason: '超过取件上限' };
    return { bytes: ref.payload, mime: ref.mime };
  }
  await registry?.probe?.({ kinds: [ref.kind], sourceOnly: true });
  signal?.throwIfAborted();
  const address = await resolveAddress(ref, { registry, exists: deps.exists, signal });
  if (address.type === 'local' && deps.fileInput) {
    const stat = await fs.stat(address.path).catch(() => null);
    if (stat?.isFile() && stat.size && stat.size <= maxBytes) return { path: address.path, mime: ref.mime };
  }
  const result = await materialize(ref, {
    registry, address, signal, origin: ref.scope, config: { maxBytes, maxPixels: deps.maxPixels, binaryOnly: true },
    readFile: deps.readFile ?? (file => readBounded(file, maxBytes, signal)),
  });
  signal?.throwIfAborted();
  return result;
}

export async function accessOriginal(ref, request, deps) {
  const { op, id } = request;
  if (!ref || ref.mediaId !== id || ref.scope?.conversation !== deps.key) {
    return { ok: false, stage: 'lookup', retryable: false, error: '附件不存在、已过期或不属于当前会话' };
  }
  const meta = publicMedia(ref);
  if (op === 'inspect') {
    const { message, index } = ref.scope;
    return { ok: true, ...meta, messageId: message, index, strategies: deps.registry?.registeredStrategies(ref.kind) ?? [] };
  }
  if (!['open', 'read', 'save'].includes(op)) throw new Error('未知的附件操作');
  const item = await original(ref, deps);
  if (!item.bytes) {
    const expired = ref.expiresAt && ref.expiresAt < Date.now();
    return { ok: false, stage: 'source', retryable: !expired, error: expired ? '原件链接已过期，请重新发送' :
      /超限|上限/.test(item.reason) ? '原件超过取件上限' : '原平台未能提供可读文件，请稍后重试或重新发送' };
  }
  deps.authorize?.();
  const data = item.bytes;
  const result = { ok: true, ...meta, mime: item.mime || meta.mime, bytes: data.length };
  if (op === 'save') {
    const root = await fs.realpath(deps.workspace());
    const dir = path.join(root, 'outbox');
    await fs.mkdir(dir, { recursive: true });
    if (await fs.realpath(dir) !== dir) throw new Error('保存目录不可用');
    const ext = path.extname(meta.name ?? '').match(/^\.[a-z0-9]{1,10}$/i)?.[0] ?? '';
    const file = path.join(dir, id + ext);
    deps.authorize?.();
    await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
    return { ...result, path: path.relative(root, file) };
  }
  if (op === 'open') {
    const image = imageContent(data, deps);
    if (image) return { ...result, ...image };
  }
  const offset = Number(request.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= data.length) throw new Error('偏移量超出原件范围');
  const end = Math.min(data.length, offset + Math.min(262144, Math.max(1, Math.trunc(request.limit) || 65536)));
  return { ...result, offset, next: end < data.length ? end : null, encoding: 'base64', data: data.toString('base64', offset, end) };
}

export function imageContent(data, { imageInput, config }) {
  if (!imageInput || data.length > config.defaults.budget.maxBytes) return null;
  const mime = sniffImageMime(data);
  const size = mime && getImageDimensions(data);
  if (!size || size.width * size.height > config.defaults.budget.maxPixels) return null;
  return { mime, encoding: 'image', data: data.toString('base64') };
}
