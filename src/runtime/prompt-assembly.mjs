// 装配器：把一堆部件拼成一份成品。
//
// 装配是唯一的拼装入口——bridge.js 不得再自己用 \n\n 拼提示词。
// 部件按「容器」归组：默认容器是部件自己的标签，也可以用 into 声明落在哪个容器里。
// 容器先定、标签后定：块的标签是自己的名字，容器是它被放进去的那一层。
//   容器里只有一个贡献者 → 直接放正文，不叠同名标签；
//   容器里有多个贡献者 → 每个贡献用各自的标签包起来，标签即目录（见 docs/guides/PROMPT_BLOCKS.md）。
// 容器之间：系统标签按 PROMPT_TAGS 的顺序在前；系统之外的容器按最小优先级、再按名字。
// 成品外层固定包 <bridge-context>，并按实际出现的标签校验整棵结构。

import { OUTER_TAG, PROMPT_TAGS, TAG_ATTR_VALUES, TAG_NAME_RE } from './prompt-vocab.mjs';
import { parseMarkup, normalizeTagSpacing } from './prompt-markup.mjs';

const REQUIRED_TAGS = new Set(['safety', 'identity', 'actions']);
const SYSTEM_TAGS = new Set(PROMPT_TAGS);

export const WAKE_PARTS = Object.freeze(
  PROMPT_TAGS.map((tag) => Object.freeze({ tag, required: REQUIRED_TAGS.has(tag) })),
);

export class AssemblyError extends Error {
  constructor(errors) {
    const detail = errors.map((error) => error.message).join('；');
    super(`装配结果结构不合法：${detail}`);
    this.name = 'AssemblyError';
    this.errors = errors;
  }
}

const CUT_SEPARATORS = [
  { sep: '\n\n', include: false },
  { sep: '\n', include: false },
  { sep: '。', include: true },
  { sep: '；', include: true },
  { sep: '！', include: true },
  { sep: '？', include: true },
  { sep: '.', include: true },
  { sep: ';', include: true },
  { sep: '!', include: true },
  { sep: '?', include: true },
];

/**
 * 按段落边界截断，不切半句。切不出干净边界返回 null（调用方负责整块省略）。
 * @param {string} text
 * @param {number} maxChars
 * @returns {string | null}
 */
export function clipToBoundary(text, maxChars) {
  const source = String(text ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return source;
  if (source.length <= maxChars) return source;
  const floor = Math.ceil(maxChars * 0.5);
  for (const { sep, include } of CUT_SEPARATORS) {
    const index = source.lastIndexOf(sep, maxChars);
    if (index < floor) continue;
    const cut = source.slice(0, index + (include ? sep.length : 0)).trimEnd();
    if (cut) return cut;
  }
  return null;
}

function contributorIds(part) {
  return (part.contributors ?? []).map((item) => item.id).filter(Boolean);
}

function wrapBlock(tag, text, { collapsed, truncated, attrs = {} }) {
  const values = [];
  if (collapsed) values.push('collapsed="1"');
  if (truncated) values.push('truncated="1"');
  if (attrs.mode) values.push(`mode="${attrs.mode}"`);
  const open = values.length ? `<${tag} ${values.join(' ')}>` : `<${tag}>`;
  return `${open}\n${text}\n</${tag}>`;
}

/**
 * @param {Array<{tag: string, into?: string, text: string, collapsed?: boolean, truncated?: boolean,
 *   priority?: number, contributors?: Array<{id: string, owner?: string}>, attrs?: Record<string,string>}>} parts
 * @returns {{ text: string, parts: object[], missing: string[] }}
 */
export function assembleParts(parts = []) {
  const nodes = new Map();
  const ordered = [];

  function nodeFor(name) {
    let node = nodes.get(name);
    if (!node) {
      node = { name, items: [], collapsed: false, truncated: false, attrs: {}, contributors: [] };
      nodes.set(name, node);
      ordered.push(node);
    }
    return node;
  }

  for (const part of parts) {
    const tag = part?.tag;
    const into = part?.into;
    if (typeof tag !== 'string' || !TAG_NAME_RE.test(tag)) throw new TypeError(`未知的装配标签：${tag}`);
    if (into !== undefined && into !== null && (typeof into !== 'string' || !into)) throw new TypeError(`未知的装配容器：${into}`);
    const text = String(part.text ?? '').trim();
    if (!text) continue;
    const node = nodeFor(into || tag);
    node.items.push({
      tag,
      text,
      priority: Number.isFinite(part.priority) ? part.priority : 100,
      id: part.contributors?.[0]?.id ?? '',
    });
    for (const id of contributorIds(part)) if (!node.contributors.includes(id)) node.contributors.push(id);
    if (part.collapsed) node.collapsed = true;
    if (part.truncated) node.truncated = true;
    for (const [name, value] of Object.entries(part.attrs ?? {})) {
      const allowed = TAG_ATTR_VALUES[name];
      if (allowed && allowed.includes(String(value))) node.attrs[name] = String(value);
    }
  }

  const systemOrder = new Map(PROMPT_TAGS.map((tag, index) => [tag, index]));
  const minPriority = (node) => Math.min(...node.items.map((item) => item.priority));
  ordered.sort((a, b) => {
    const sa = systemOrder.get(a.name);
    const sb = systemOrder.get(b.name);
    if (sa !== undefined || sb !== undefined) {
      if (sa === undefined) return 1;
      if (sb === undefined) return -1;
      return sa - sb;
    }
    const pa = minPriority(a);
    const pb = minPriority(b);
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });

  const blocks = [];
  const report = [];
  const renderedNames = [];
  const usedTags = new Set();
  for (const node of ordered) {
    node.items.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    const single = node.items.length === 1;
    const pieces = node.items.map((item) => (single || item.tag === node.name ? item.text : wrapBlock(item.tag, item.text, node)));
    for (const item of node.items) usedTags.add(item.tag);
    const merged = normalizeTagSpacing(pieces.join('\n\n'));
    if (!merged) continue;
    blocks.push(wrapBlock(node.name, merged, node));
    renderedNames.push(node.name);
    report.push({
      tag: node.name,
      chars: merged.length,
      status: node.collapsed ? 'collapsed' : node.truncated ? 'truncated' : node.items.length > 1 ? 'merged' : 'full',
      mode: node.attrs.mode ?? '',
      contributors: node.contributors,
      blocks: node.items.map((item) => item.tag),
    });
  }

  const body = blocks.join('\n');
  const text = body ? `<${OUTER_TAG}>\n${body}\n</${OUTER_TAG}>` : '';

  const missing = WAKE_PARTS.filter(
    (item) => item.required && !renderedNames.includes(item.tag),
  ).map((item) => item.tag);

  if (text) {
    const knownTags = new Set([...SYSTEM_TAGS, ...renderedNames, ...usedTags]);
    const parsed = parseMarkup(text, { kind: 'assembly', knownTags });
    if (!parsed.ok) throw new AssemblyError(parsed.errors);
  }

  return { text, parts: report, missing };
}
