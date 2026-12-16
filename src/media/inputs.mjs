import fs from 'node:fs';
import path from 'node:path';
import { sniffMime, getImageDimensions } from './materialize.mjs';
import { readBounded } from './resources.mjs';

const fail = (stage, error) => ({ ok: false, stage, error });
const sourceError = message => fail('source', message);
const nonempty = value => typeof value === 'string' && value.trim() && !value.includes('\0');

export function validateTarget({ op, id, path, url, messageId, index, kind }) {
  const external = path != null || url != null;
  const addressed = messageId != null || index != null;
  if ([id != null, path != null, url != null, addressed].filter(Boolean).length !== 1 ||
      (external && !['inspect', 'process'].includes(op)) || (kind != null && (!external || !nonempty(kind))) ||
      (addressed && (op !== 'inspect' || !nonempty(messageId) || !Number.isSafeInteger(index) || index < 1)) ||
      [id, path, url].some(value => value != null && !nonempty(value))) {
    return fail('input', '请指定一个来源。inspect 和 process 可用 id、工作区 path 或文件直链 url，inspect 也可用 messageId 和 index。open、read、save 只接受 id。');
  }
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// 收发共用边界。先排除越界路径，再核对符号链接、目录联接的实际目标。
export function workspaceFile(root, file) {
  const escape = () => Object.assign(new Error('只能发送或处理当前会话工作区内的文件，可用 media save 保存附件'), { code: 'workspace_escape' });
  if (/^[\\/]{2}/.test(file) || (process.platform === 'win32' && file.replace(/^[a-z]:[\\/]/i, '').includes(':'))) throw escape();
  const candidate = path.resolve(root, file);
  if (!inside(root, candidate)) throw escape();
  let real, base;
  try {
    base = fs.realpathSync(root);
    real = fs.realpathSync(candidate);
  } catch {
    throw Object.assign(new Error('文件不存在或不可读，请用工作区相对路径或 media save 返回的路径'), { code: 'file_not_found' });
  }
  if (!inside(base, real)) throw escape();
  return real;
}

const types = new Map([
  ['mp4', 'video/mp4'], ['mov', 'video/quicktime'], ['webm', 'video/webm'], ['mkv', 'video/x-matroska'],
  ['avi', 'video/x-msvideo'], ['flv', 'video/x-flv'], ['mpeg', 'video/mpeg'],
  ['mp3', 'audio/mpeg'], ['aac', 'audio/aac'], ['m4a', 'audio/mp4'], ['opus', 'audio/ogg'], ['wav', 'audio/wav'],
  ['txt', 'text/plain'], ['md', 'text/markdown'], ['pdf', 'application/pdf'],
]);

function describe(bytes, name, contentType, kind, registry) {
  const rawType = String(contentType || '').split(';')[0].trim().toLowerCase();
  const type = /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/.test(rawType) ? rawType : '';
  const prefix = bytes.toString('utf8', 0, 1024).replace(/<!--[\s\S]*?-->/g, '').trimStart();
  if (/^(text\/html|application\/xhtml\+xml)$/.test(type) ||
      /^<(?:!doctype\s+html|html|head|body|script|meta)\b/i.test(prefix)) {
    return sourceError('取得的是网页。请自行获取目标文件后传入工作区 path 或可直接读取的文件 url。');
  }
  const ext = path.extname(name).slice(1).toLowerCase();
  const hint = type && type !== 'application/octet-stream' ? type : types.get(ext);
  const mime = sniffMime(bytes, hint || 'application/octet-stream');
  const detected = /^(image|audio|video)\//.exec(mime)?.[1];
  if (kind && !['file', 'audio', 'video', 'image'].includes(kind) && !registry.knows(kind) &&
      !registry.describeAll().transformers.some(t => t.kinds.includes(kind))) {
    return fail('input', '未注册的媒体类型，请检查 catalog 或省略 kind');
  }
  if (kind && detected && ['audio', 'video', 'image'].includes(kind) && kind !== detected) {
    return fail('input', '指定类型与文件内容不符，检测到 ' + mime);
  }
  return { kind: kind || detected || 'file', mime, ...(detected === 'image' ? getImageDimensions(bytes) : {}) };
}

async function localSource(file, maxBytes) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile() || !stat.size) return sourceError('请选择工作区内非空的普通文件');
  if (stat.size > maxBytes) return sourceError('文件超过取件上限，请先截取所需片段');
  const handle = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(Math.min(65536, stat.size));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return { name: path.basename(file), head: head.subarray(0, bytesRead), size: stat.size, path: file };
  } finally {
    await handle.close();
  }
}

async function remoteSource(url, maxBytes, signal, fetchBuffer) {
  if (!fetchBuffer) return sourceError('当前环境未提供直链取件，请使用工作区文件');
  try {
    const { buffer, mime, url: resolved } = await fetchBuffer(url, maxBytes, signal);
    signal?.throwIfAborted();
    if (!buffer?.length) return sourceError('直链返回空文件');
    if (buffer.length > maxBytes) return sourceError('文件超过取件上限，请先截取所需片段');
    const ext = path.posix.extname(new URL(resolved || url).pathname);
    const name = 'resource' + (/^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : '');
    return { name, head: buffer, size: buffer.length, bytes: buffer, mime };
  } catch (error) {
    signal?.throwIfAborted();
    const msg = String(error.message);
    if (/超过大小限制/.test(msg)) return sourceError('文件超过取件上限，请先截取所需片段');
    if (/内网|本机|凭据|仅允许|URL 无效/.test(msg)) return sourceError('需要不含凭据的公网 HTTP(S) 文件直链');
    const status = msg.match(/HTTP \d{3}/)?.[0];
    return sourceError('直链取件失败' + (status ? '（' + status + '）' : '') + '，可自行获取文件后传入工作区 path');
  }
}

// 仅在本次调用内持有来源。对支持文件输入的组件，工作区文件只读头部，不另外复制。
export async function agentSource(request, deps) {
  const { signal, config, registry } = deps;
  const limit = config.source.maxBytes;
  const fromFile = () => workspaceFile(deps.workspace(), request.path);
  let source;
  try {
    source = request.path ? await localSource(fromFile(), limit)
      : await remoteSource(request.url, limit, signal, deps.fetchBuffer);
  } catch (error) {
    signal?.throwIfAborted();
    return sourceError(error.code === 'workspace_escape' ? error.message : '工作区文件不存在或不可读，请检查路径');
  }
  if (source.error) return source;
  const { head, size, name } = source;
  const meta = describe(head, name, source.mime, request.kind, registry);
  if (meta.error) return meta;
  return {
    ref: { ...meta, name, bytes: size },
    async materialize(fileInput) {
      if (source.bytes) return { bytes: source.bytes, mime: meta.mime };
      if (fromFile() !== source.path) throw new Error('文件位置已变化');
      return fileInput ? { path: source.path, mime: meta.mime }
        : { bytes: await readBounded(source.path, limit, signal), mime: meta.mime };
    },
  };
}
