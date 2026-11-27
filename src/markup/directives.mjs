// 指令语法：模型在正文里请求系统做一件事。
//
// 形状 `[[名字:参数]]`，只认独立成行的；名字由注册表决定，本文件不认识任何具体功能。
// 语法不带业务与平台含义：表情是第一个注册者，引用、语音、停顿将来复用同一形状。
//
// 三条边界：
//   · 只认独立成行 —— 写在句子中间的标记属于正文，原样保留。误删正文比漏一个动作贵。
//   · 代码块里不认 —— 模型解释语法时会把它写进代码块或行内代码。
//   · 格式不合法的原样保留；格式合法但没注册的整行剥掉 —— 不让原始标记漏进聊天。
//
// 注册项的形状：
//   registerDirective('表情', { maxArg: 32, parse: (arg) => ({ intent: arg }) })
// `parse` 只做参数归一，不做副作用；真正执行动作的是调用方（见 src/stickers/runtime.mjs）。

const registry = new Map();

/** 名字：中文或字母开头，后接中文/字母/数字/下划线/短横，至多 16 个字。 */
const NAME_RE = /^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_-]{0,15}$/u;

/** 参数上限的兜底值；注册项可以用 maxArg 收紧。 */
const DEFAULT_MAX_ARG = 64;

/** 一个独立成行的标记；全角写法在检测前归一，正文本身不改。 */
const MARKER_RE = /^\[\[\s*([^[\]:]+?)\s*:\s*([^[\]]*?)\s*\]\]$/u;

const FENCE_RE = /^\s{0,3}(?:```|~~~)/;

const trim = (value) => String(value ?? '').trim();

/**
 * 注册一条指令。
 *
 * 同名重复注册直接抛错：静默覆盖会让「谁最后 import 谁生效」变成运行期的谜题。
 */
export function registerDirective(name, spec = {}) {
  const key = trim(name);
  if (!NAME_RE.test(key)) {
    throw new Error(`指令名不合法：${JSON.stringify(name)}（中文或字母开头，至多 16 个字）`);
  }
  if (registry.has(key)) throw new Error(`指令「${key}」已经注册过`);
  const parse = spec.parse ?? ((arg) => ({ arg }));
  if (typeof parse !== 'function') throw new Error(`指令「${key}」的 parse 不是函数`);
  const maxArg = Number.isFinite(spec.maxArg) ? Math.max(0, Math.floor(spec.maxArg)) : DEFAULT_MAX_ARG;
  const entry = Object.freeze({ name: key, maxArg, parse });
  registry.set(key, entry);
  return entry;
}

/** 已注册的名字（按注册顺序）。测试与控制台展示用。 */
export function registeredDirectives() {
  return [...registry.keys()];
}

/** 取一条注册项；没注册返回 null。 */
export function directiveSpec(name) {
  return registry.get(trim(name)) ?? null;
}

/** 清空注册表。只给测试用：运行期各模块在 import 时注册自己的指令。 */
export function resetDirectives() {
  registry.clear();
}

/** 全角括号与冒号归一；只用于检测，输出永远是原行。 */
function normalizeForMatch(line) {
  return line.replace(/［/g, '[').replace(/］/g, ']').replace(/：/g, ':');
}

/**
 * 解析正文里的指令。
 *
 * @param {string} text
 * @returns {{ text: string, directives: Array<{ name: string, arg: string, value: unknown, raw: string, known: boolean }> }}
 *   `text` 是剥掉标记后的正文（可能为空串）；`directives` 按出现顺序、每个名字只留第一次。
 */
export function parseDirectives(text) {
  const source = String(text ?? '');
  if (!source.trim()) return { text: '', directives: [] };
  const lines = source.split(/\r?\n/);
  const kept = [];
  const directives = [];
  const seen = new Set();
  let inFence = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }
    // 转义：`\[[表情:吃瓜]]` 是正文里的示范写法，去掉反斜杠后原样保留。
    const escaped = line.match(/^(\s*)\\\[\[/);
    if (escaped) {
      kept.push(`${escaped[1]}${line.slice(escaped[1].length).replace(/^\\\[\[/, '[[')}`);
      continue;
    }
    const match = MARKER_RE.exec(normalizeForMatch(line).trim());
    if (!match) {
      kept.push(line);
      continue;
    }
    const name = match[1];
    const arg = match[2];
    const spec = registry.get(name);
    if (!spec) {
      // 格式成立但没注册：整行剥掉并记录下来，调用方据此记账。
      directives.push({ name, arg, value: null, raw: line, known: false });
      continue;
    }
    if (arg.length > spec.maxArg || !arg.trim()) {
      // 参数超长或为空：当作正文，不做处理 —— 这是写法错误，不是一次请求。
      kept.push(line);
      continue;
    }
    if (seen.has(name)) {
      // 同一名字只认第一次；其余剥掉，不重复执行、也不报错。
      continue;
    }
    seen.add(name);
    directives.push({ name, arg, value: spec.parse(arg), raw: line, known: true });
  }
  const out = kept.join('\n');
  // 标记被剥掉后可能留下连续空行；空行只是排版，不参与语义。
  return { text: out.replace(/\n{3,}/g, '\n\n').trim(), directives };
}
