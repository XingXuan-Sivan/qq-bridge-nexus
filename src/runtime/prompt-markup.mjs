// 提示词标记解析：一次线性扫描，不抛异常，错误全部带行号。
//
// 只解析「资产文件」与「装配前的部件」，绝不解析装配后的成品——成品由装配器自己保证结构，
// 并在装配完成后用本模块的 assembly 模式复验一次（自己产出非法结构属于 bug，当场炸）。
//
// 语法：
//   <tag>…</tag>      开闭标签，名 ∈ /^[a-z][a-z0-9-]{1,39}$/
//   <tag a="1">…</tag> 属性只表达状态，值只能是 "1"
// 不支持自闭合、不支持注释、不做实体转义；正文里随手打的 < 不当作标签。

import {
  DELIVERY_TAGS,
  OUTER_TAG,
  TAG_ATTRS,
  TAG_ATTR_VALUES,
  TAG_NAME_RE,
  isPromptTag,
  isReservedTag,
} from './prompt-vocab.mjs';

const NAME_CHAR_RE = /[A-Za-z0-9-]/;
const ATTR_NAME_CHAR_RE = /[a-z0-9-]/;

function buildLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 1-based 行号：找最后一个 <= index 的行首。 */
function lineAt(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= index) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found + 1;
}

function messageFor(code, props) {
  const line = props.line ?? 1;
  const tag = props.tag ?? '';
  const name = props.name ?? '';
  const value = props.value ?? '';
  switch (code) {
    case 'bad-tag-name':
      return `第 ${line} 行：标签名只能是小写字母开头的 {a-z0-9-}，长度 2–40`;
    case 'unknown-tag':
      return `第 ${line} 行：<${tag}> 不是合法的装配类别`;
    case 'reserved-tag':
      return `第 ${line} 行：<${tag}> 是保留标签，资产文件里不能用`;
    case 'unclosed':
      return `第 ${line} 行：<${tag}> 没有闭合`;
    case 'unexpected-close':
      return props.expected
        ? `第 ${line} 行：</${tag}> 对不上，这里应该是 </${props.expected}>`
        : `第 ${line} 行：</${tag}> 没有对应的开标签`;
    case 'nested-same-tag':
      return `第 ${line} 行：<${tag}> 不能嵌套自己`;
    case 'bad-attr':
      return `第 ${line} 行：属性 ${name} 不合法，只允许 ${TAG_ATTRS.join('/')}`;
    case 'bad-attr-value':
      return `第 ${line} 行：${name}="${value}" 不合法，只允许 "1"`;
    case 'delivery-order':
      return `第 ${line} 行：<ondemand> 必须写在 <resident> 之后`;
    case 'delivery-duplicate':
      return `第 ${line} 行：<${tag}> 只能出现一次`;
    case 'delivery-nested':
      return `第 ${line} 行：<${tag}> 只能写在文件顶层`;
    case 'outer-missing':
      return `装配结果缺少 <${OUTER_TAG}> 外层`;
    case 'self-closing':
      return `第 ${line} 行：<${tag}/> 不支持自闭合，请写成 <${tag}></${tag}>`;
    default:
      return `第 ${line} 行：${code}`;
  }
}

function readAttrs(src, from, onBad) {
  const attrs = {};
  let i = from;
  for (;;) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (i >= src.length) return { attrs, selfClosing: false, next: -1, error: 'bad-tag-name' };
    if (src[i] === '>') return { attrs, selfClosing: false, next: i + 1, error: null };
    if (src[i] === '/' && src[i + 1] === '>') return { attrs, selfClosing: true, next: i + 2, error: null };
    const nameStart = i;
    while (i < src.length && ATTR_NAME_CHAR_RE.test(src[i])) i += 1;
    const name = src.slice(nameStart, i);
    if (!name) return { attrs, selfClosing: false, next: -1, error: 'bad-tag-name' };
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (src[i] !== '=') return { attrs, selfClosing: false, next: -1, error: 'bad-attr' };
    i += 1;
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (src[i] !== '"') return { attrs, selfClosing: false, next: -1, error: 'bad-attr' };
    i += 1;
    const valueStart = i;
    while (i < src.length && src[i] !== '"') i += 1;
    if (i >= src.length) return { attrs, selfClosing: false, next: -1, error: 'bad-attr' };
    const value = src.slice(valueStart, i);
    i += 1;
    if (!TAG_ATTRS.includes(name)) {
      onBad('bad-attr', i, { name });
      continue;
    }
    if (!TAG_ATTR_VALUES[name].includes(value)) {
      onBad('bad-attr-value', i, { name, value });
      continue;
    }
    attrs[name] = value;
  }
}

/**
 * @param {string} text
 * @param {{ kind?: 'asset' | 'assembly', knownTags?: Set<string> | null }} [opts]
 * @returns {{ ok: boolean, nodes: object[], errors: object[] }}
 */
export function parseMarkup(text, { kind = 'asset', knownTags = null } = {}) {
  const src = typeof text === 'string' ? text : '';
  const starts = buildLineStarts(src);
  const errors = [];
  const root = { tag: '', attrs: {}, children: [], text: '', line: 1 };
  const stack = [root];
  let pos = 0;
  let textFrom = 0;

  const lineOf = (index) => lineAt(starts, index);
  const fail = (code, line, props = {}) => {
    errors.push({ code, line, message: messageFor(code, { ...props, line }), ...props, line });
  };
  const flushText = (end) => {
    if (end <= textFrom) return;
    const chunk = src.slice(textFrom, end);
    if (chunk) stack[stack.length - 1].text += chunk;
  };

  while (pos < src.length) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) break;
    const after = src[lt + 1] ?? '';
    const closing = after === '/';
    const first = closing ? src[lt + 2] ?? '' : after;
    const tries = closing || /[A-Za-z]/.test(first);
    if (!tries) {
      pos = lt + 1;
      continue;
    }

    flushText(lt);
    const line = lineOf(lt);
    let i = closing ? lt + 2 : lt + 1;
    const nameStart = i;
    while (i < src.length && NAME_CHAR_RE.test(src[i])) i += 1;
    const name = src.slice(nameStart, i);
    if (!name || !TAG_NAME_RE.test(name)) {
      fail('bad-tag-name', line);
      textFrom = lt;
      pos = lt + 1;
      continue;
    }

    if (closing) {
      while (i < src.length && /\s/.test(src[i])) i += 1;
      if (src[i] !== '>') {
        fail('bad-tag-name', line);
        textFrom = lt;
        pos = lt + 1;
        continue;
      }
      const top = stack[stack.length - 1];
      if (stack.length === 1) {
        fail('unexpected-close', line, { tag: name });
      } else if (top.tag !== name) {
        fail('unexpected-close', line, { tag: name, expected: top.tag });
        const index = stack.map((node) => node.tag).lastIndexOf(name);
        if (index > 0) {
          for (let depth = stack.length - 1; depth >= index; depth -= 1) stack[depth].innerEnd = lt;
          stack.length = index;
        }
      } else {
        top.innerEnd = lt;
        stack.pop();
      }
      textFrom = i + 1;
      pos = i + 1;
      continue;
    }

    const cursor = i;
    const openErrors = [];
    const parsed = readAttrs(src, cursor, (code, at, props) => openErrors.push({ code, line: lineOf(at), props }));
    for (const item of openErrors) fail(item.code, item.line, { ...item.props, tag: name });
    if (parsed.next < 0) {
      fail(parsed.error ?? 'bad-tag-name', line, { tag: name });
      textFrom = lt;
      pos = lt + 1;
      continue;
    }

    const parent = stack[stack.length - 1];
    const node = { tag: name, attrs: parsed.attrs, children: [], text: '', line, innerStart: parsed.next, innerEnd: -1 };
    if (name === parent.tag) fail('nested-same-tag', line, { tag: name });
    else if (kind === 'asset' && isReservedTag(name) && !DELIVERY_TAGS.includes(name)) fail('reserved-tag', line, { tag: name });
    parent.children.push(node);
    if (parsed.selfClosing) {
      node.innerEnd = parsed.next;
      fail('self-closing', line, { tag: name });
    }
    else stack.push(node);

    textFrom = parsed.next;
    pos = parsed.next;
  }

  flushText(src.length);

  for (let index = stack.length - 1; index >= 1; index -= 1) {
    stack[index].innerEnd = src.length;
    fail('unclosed', stack[index].line, { tag: stack[index].tag });
  }

  if (kind === 'asset') checkAssetLayers(root, fail);
  if (kind === 'assembly') checkAssemblyShape(root, fail, knownTags);

  const ok = errors.every((error) => error.code === 'self-closing');
  return { ok, nodes: root.children, errors };
}

function walk(nodes, visit, parent = null) {
  for (const node of nodes) {
    visit(node, parent);
    walk(node.children, visit, node);
  }
}

function checkAssetLayers(root, fail) {
  const tops = root.children.filter((node) => DELIVERY_TAGS.includes(node.tag));
  for (const tag of DELIVERY_TAGS) {
    const hits = tops.filter((node) => node.tag === tag);
    if (hits.length > 1) fail('delivery-duplicate', hits[1].line, { tag });
  }
  const resident = root.children.find((node) => node.tag === 'resident');
  const ondemand = root.children.find((node) => node.tag === 'ondemand');
  if (resident && ondemand && ondemand.line < resident.line) fail('delivery-order', ondemand.line, { tag: 'ondemand' });
  walk(root.children, (node, parent) => {
    if (DELIVERY_TAGS.includes(node.tag) && parent !== root) fail('delivery-nested', node.line, { tag: node.tag });
  }, root);
}

function checkAssemblyShape(root, fail, knownTags = null) {
  const allowed = (tag) => isPromptTag(tag) || (knownTags ? knownTags.has(tag) : false);
  const outers = root.children.filter((node) => node.tag === OUTER_TAG);
  if (outers.length !== 1) {
    fail('outer-missing', 1, { tag: OUTER_TAG });
    return;
  }
  for (const child of outers[0].children) {
    if (!allowed(child.tag)) fail('unknown-tag', child.line, { tag: child.tag });
  }
  // 更深的层级是块自己的目录（例如 `<identity>` 里的 `<identity-rule>`），只要标签合法、正确闭合即可，
  // 不要求逐层登记：登记的是「注入了哪些块」，块内部怎么分段由块自己决定。
}

/** 某个节点内部的原文（保留内层标签），用于把资产里的投递层切出来。 */
export function innerSource(source, node) {
  if (!node || node.innerEnd < 0) return '';
  return String(source ?? '').slice(node.innerStart, node.innerEnd);
}

/** 取某个节点内部的全部原文文本（含子节点），标签本身不进来。 */
export function innerText(node) {
  if (!node) return '';
  let out = node.text ?? '';
  for (const child of node.children ?? []) out += innerText(child);
  return out;
}

/** 列出整棵树里出现过的标签名（去重，按出现顺序）。 */
export function collectTags(nodes) {
  const seen = new Set();
  const order = [];
  walk(nodes, (node) => {
    if (!node.tag || seen.has(node.tag)) return;
    seen.add(node.tag);
    order.push(node.tag);
  });
  return order;
}

// 整行只有一个标签：`<tag>`、`<tag a="1">`、`</tag>`。正文里出现的 `<` 不算。
const TAG_ONLY_LINE_RE = /^<\/?[a-z][a-z0-9-]{1,39}(\s[^>]*)?>$/;

/**
 * 标签占整行时，紧贴它的空行不携带信息，去掉。
 * 只动「纯标签行」旁边那一行，正文段落之间的空行保持原样。
 */
export function normalizeTagSpacing(text) {
  const source = String(text ?? '');
  if (!source.includes('\n')) return source;
  const lines = source.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== '') {
      kept.push(lines[i]);
      continue;
    }
    const prev = previousFilled(lines, i);
    const next = nextFilled(lines, i);
    if (prev !== null && TAG_ONLY_LINE_RE.test(lines[prev].trim())) continue;
    if (next !== null && TAG_ONLY_LINE_RE.test(lines[next].trim())) continue;
    kept.push(lines[i]);
  }
  return kept.join('\n');
}

function previousFilled(lines, from) {
  for (let i = from - 1; i >= 0; i -= 1) if (lines[i].trim() !== '') return i;
  return null;
}

function nextFilled(lines, from) {
  for (let i = from + 1; i < lines.length; i += 1) if (lines[i].trim() !== '') return i;
  return null;
}

