/**
 * 文本化：把文本类文件（txt/md/json/csv/日志/代码…）读成一段文字直接投递。
 *
 * 这是「文件类默认链路」的第一档：不解格式转换（docx/pdf 那种要引库的事不在这里），
 * 只做一件确定的事——**编码能确认是文本**、**体积不超上限**，就把内容给模型。
 * 判不准的一律拒绝，让核心退到 `address` 档（给路径，模型自己读）：
 * 猜错的代价是把二进制当文字塞进上下文，比不给更糟。
 */

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.ndjson', '.csv', '.tsv', '.log', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.ini', '.toml', '.conf', '.env', '.properties',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.go', '.rs', '.c', '.h', '.cpp',
  '.hpp', '.cs', '.rb', '.php', '.lua', '.sql', '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1',
  '.css', '.scss', '.less', '.vue', '.svelte', '.diff', '.patch', '.gitignore', '.gitattributes',
]);

const TEXT_MIME = /^(text\/|application\/(json|xml|x-ndjson|javascript|x-javascript|x-sh|x-yaml|yaml|x-www-form-urlencoded))/i;

const MAX_CHARS = 4000;
const MAX_BYTES = 1024 * 1024;

/** 文件名或 mime 任一明确是文本即可；两者都说不清时不接。 */
export function looksTextual(name, mime) {
  const ext = /\.[^./\\]+$/.exec(String(name ?? '').trim())?.[0]?.toLowerCase() ?? '';
  if (ext && TEXT_EXT.has(ext)) return true;
  return TEXT_MIME.test(String(mime ?? '').trim());
}

/** 二进制特征：NUL 或控制字符占比过高。 */
function looksBinary(bytes) {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return sample.length > 0 && control / sample.length > 0.05;
}

function decodeText(bytes) {
  let text = bytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // UTF-8 解码出大量替换字符 ⇒ 大概率不是 UTF-8（GBK 之类的本地文件很常见）。
  const bad = (text.match(/\uFFFD/g) ?? []).length;
  if (bad > 0 && bad / Math.max(1, text.length) > 0.01) return null;
  return text;
}

/**
 * @param {object} [options]
 * @param {() => number} [options.maxChars] 每次调用都读，便于配置热改
 */
export function textifyTransformer({ maxChars } = {}) {
  const limit = () => {
    const value = Number(typeof maxChars === 'function' ? maxChars() : maxChars);
    return value > 0 ? Math.min(value, 20000) : MAX_CHARS;
  };
  return {
    id: 'textify',
    kinds: ['file'],
    strategy: 'textify',
    produces: 'text',
    available: () => true,
    async run({ materialized, name, artifact } = {}) {
      const bytes = materialized?.bytes;
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error(materialized?.reason || '没有取到文件字节');
      if (bytes.length > MAX_BYTES) throw new Error(`文件超过 ${Math.round(MAX_BYTES / 1024)}KB，未按文本读取`);
      const fileName = String(name || artifact?.meta?.name || '');
      const mime = String(materialized?.mime || artifact?.meta?.mime || '');
      if (!looksTextual(fileName, mime)) throw new Error(`不是文本类文件：${fileName || mime || '未知类型'}`);
      if (looksBinary(bytes)) throw new Error('内容不像文本（含二进制字节）');
      const text = decodeText(bytes);
      if (text === null) throw new Error('编码不是 UTF-8，未按文本读取');
      const cap = limit();
      const trimmed = text.length > cap ? `${text.slice(0, cap)}\n…（已截断，原文件 ${text.length} 字符）` : text;
      return { text: trimmed };
    },
  };
}
