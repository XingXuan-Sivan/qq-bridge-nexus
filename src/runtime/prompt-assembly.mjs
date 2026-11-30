// 装配器：把一堆部件拼成一份成品。
//
// 装配是唯一的拼装入口——bridge.js 不得再自己用 \n\n 拼提示词。
// 部件按 tag 归组：同一 tag 的多个贡献者合并成一段，只包一次标签；
// 组之间按 WAKE_PARTS 的顺序排，外层固定包 <bridge-context>。

import { OUTER_TAG, PROMPT_TAGS, TAG_ATTR_VALUES } from './prompt-vocab.mjs';
import { parseMarkup, normalizeTagSpacing } from './prompt-markup.mjs';

const REQUIRED_TAGS = new Set(['safety', 'identity', 'actions']);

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

function groupKey(part) {
  if (part.tag !== 'plugin') return part.tag;
  const id = part.contributors?.[0]?.id ?? '';
  return `plugin\u0000${id}`;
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
 * @param {Array<{tag: string, text: string, collapsed?: boolean, truncated?: boolean,
 *   priority?: number, contributors?: Array<{id: string, owner?: string}>}>} parts
 * @returns {{ text: string, parts: object[], missing: string[] }}
 */
export function assembleParts(parts = []) {
  const buckets = new Map();

  for (const part of parts) {
    if (!part || typeof part.tag !== 'string' || !PROMPT_TAGS.includes(part.tag)) {
      throw new TypeError(`未知的装配类别：${part?.tag}`);
    }
    const text = String(part.text ?? '').trim();
    if (!text) continue;
    const key = groupKey(part);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tag: part.tag, items: [], contributors: [], collapsed: false, truncated: false, attrs: {} };
      buckets.set(key, bucket);
    }
    bucket.items.push({
      text,
      priority: Number.isFinite(part.priority) ? part.priority : 100,
      id: part.contributors?.[0]?.id ?? '',
    });
    for (const id of contributorIds(part)) if (!bucket.contributors.includes(id)) bucket.contributors.push(id);
    if (part.collapsed) bucket.collapsed = true;
    if (part.truncated) bucket.truncated = true;
    for (const [name, value] of Object.entries(part.attrs ?? {})) {
      const allowed = TAG_ATTR_VALUES[name];
      if (allowed && allowed.includes(String(value))) bucket.attrs[name] = String(value);
    }
  }

  const order = new Map(PROMPT_TAGS.map((tag, index) => [tag, index]));
  const ordered = [...buckets.values()].sort((a, b) => {
    const byTag = order.get(a.tag) - order.get(b.tag);
    if (byTag !== 0) return byTag;
    const pa = Math.min(...a.items.map((item) => item.priority));
    const pb = Math.min(...b.items.map((item) => item.priority));
    if (pa !== pb) return pa - pb;
    return (a.contributors[0] ?? '').localeCompare(b.contributors[0] ?? '');
  });

  const blocks = [];
  const report = [];
  for (const bucket of ordered) {
    bucket.items.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    const merged = normalizeTagSpacing(bucket.items.map((item) => item.text).join('\n\n'));
    if (!merged) continue;
    blocks.push(wrapBlock(bucket.tag, merged, bucket));
    report.push({
      tag: bucket.tag,
      chars: merged.length,
      status: bucket.collapsed ? 'collapsed' : bucket.truncated ? 'truncated' : bucket.items.length > 1 ? 'merged' : 'full',
      mode: bucket.attrs.mode ?? '',
      contributors: bucket.contributors,
    });
  }

  const missing = WAKE_PARTS.filter((item) => item.required && !blocks.some((block) => block.startsWith(`<${item.tag}>`) || block.startsWith(`<${item.tag} `)))
    .map((item) => item.tag);

  const body = blocks.join('\n');
  const text = body ? `<${OUTER_TAG}>\n${body}\n</${OUTER_TAG}>` : '';

  if (text) {
    const parsed = parseMarkup(text, { kind: 'assembly' });
    if (!parsed.ok) throw new AssemblyError(parsed.errors);
  }

  return { text, parts: report, missing };
}
