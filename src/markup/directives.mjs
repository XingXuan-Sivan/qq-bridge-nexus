// 指令语法：模型在正文里请求系统做一件事。
//
// 形状 `[[名字:参数]]`，写在哪都认；名字由注册表决定，本文件不认识任何具体功能。
// 语法不带业务与平台含义：表情是第一个注册者，引用、语音、停顿将来复用同一形状。
//
// 三条边界：
//   · 写在句子中间也认 —— 标记从正文里摘掉，其余文字照发。模型习惯把标记跟话写在一起，
//     只认独立成行会让标记漏成正文，而漏出去的原始标记比漏一个动作更难解释。
//   · 代码块与行内代码里不认 —— 模型解释语法时会把它写进代码块或反引号里。
//   · 格式不合法的原样保留；格式合法但没注册的摘掉标记 —— 不让原始标记漏进聊天。
//
// 注册项的形状：
//   registerDirective('表情', { maxArg: 32, parse: (arg) => ({ intent: arg }) })
// `parse` 只做参数归一，不做副作用；真正执行动作的是调用方（见 src/stickers/runtime.mjs）。

const registry = new Map();

/** 名字：中文或字母开头，后接中文/字母/数字/下划线/短横，至多 16 个字。 */
const NAME_RE = /^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_-]{0,15}$/u;

/** 参数上限的兜底值；注册项可以用 maxArg 收紧。 */
const DEFAULT_MAX_ARG = 64;

/** 一处标记；全角写法在检测前归一，正文本身不改。 */
const MARKER_SOURCE = '\\[\\[\\s*([^[\\]:\\n]+?)\\s*:\\s*([^[\\]\\n]*?)\\s*\\]\\]';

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

/** 全角括号与冒号归一；只用于检测，输出取原始行里的片段。 */
function normalizeForMatch(line) {
  return line.replace(/［/g, '[').replace(/］/g, ']').replace(/：/g, ':');
}

/** 行内代码（成对反引号）的区间；落单的反引号不算。 */
function codeSpans(line) {
  const spans = [];
  let open = -1;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== '`') continue;
    if (open < 0) open = i;
    else {
      spans.push([open, i + 1]);
      open = -1;
    }
  }
  return spans;
}

/** 转义写法 `\[[` 的区间：去掉反斜杠、原样保留内容，不算请求。 */
function escapeSpans(line) {
  const spans = [];
  for (let i = 0; i < line.length - 2; i += 1) {
    if (line[i] === '\\' && line[i + 1] === '[' && line[i + 2] === '[') {
      spans.push([i, i + 3]);
      i += 2;
    }
  }
  return spans;
}

const overlaps = (spans, start, end) => spans.some(([s, e]) => start < e && end > s);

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
  const markerRe = new RegExp(MARKER_SOURCE, 'gu');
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
    const normalized = normalizeForMatch(line);
    const escapes = escapeSpans(normalized);
    const spans = codeSpans(normalized);
    let out = '';
    let cursor = 0;
    let touched = false;
    markerRe.lastIndex = 0;
    let match = markerRe.exec(normalized);
    while (match) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlaps(escapes, start, end) || overlaps(spans, start, end)) {
        match = markerRe.exec(normalized);
        continue;
      }
      const name = match[1];
      const arg = match[2];
      const spec = registry.get(name);
      if (!spec) {
        // 格式成立但没注册：摘掉标记，别让原始标记漏进聊天。
        directives.push({ name, arg, value: null, raw: line.slice(start, end), known: false });
        out += line.slice(cursor, start);
        cursor = end;
        touched = true;
      } else if (!arg.trim() || arg.length > spec.maxArg) {
        // 参数超长或为空：写法错误，不是一次请求，原样保留。
      } else if (seen.has(name)) {
        // 同一名字只认第一次；其余摘掉，不重复执行、也不报错。
        out += line.slice(cursor, start);
        cursor = end;
        touched = true;
      } else {
        seen.add(name);
        directives.push({ name, arg, value: spec.parse(arg), raw: line.slice(start, end), known: true });
        out += line.slice(cursor, start);
        cursor = end;
        touched = true;
      }
      match = markerRe.exec(normalized);
    }
    out += line.slice(cursor);
    // 转义的反斜杠去掉：正文里留下的是示范写法本身。
    out = out.replace(/\\\[\[/g, '[[');
    // 整行只有标记：连同这一行一起去掉，别留空行。
    if (touched && !out.trim()) continue;
    kept.push(out);
  }
  const out = kept.join('\n');
  // 标记被摘掉后可能留下连续空行；空行只是排版，不参与语义。
  return { text: out.replace(/\n{3,}/g, '\n\n').trim(), directives };
}
