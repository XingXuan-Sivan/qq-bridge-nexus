// 平台提示词的契约：哪些语义标签是底线，哪些缺失只提醒。
//
// 契约只描述「必须有什么」，不描述顺序与措辞——顺序由文件自己决定，措辞归平台。
// 默认契约对所有平台生效：新平台零配置也有三条底线可查，这是「各平台通用」的落点。
import { DELIVERY_TAGS, TAG_NAME_RE } from './prompt-vocab.mjs';
import { collectTags, parseMarkup } from './prompt-markup.mjs';

export const PROMPT_CONTRACT_KINDS = Object.freeze(['mechanics', 'style']);

export const DEFAULT_CONTRACT = Object.freeze({
  mechanics: Object.freeze({
    required: Object.freeze(['platform-shape', 'identity-rule', 'content-shapes']),
    recommended: Object.freeze(['rare-shapes']),
  }),
  style: Object.freeze({ required: Object.freeze([]), recommended: Object.freeze([]) }),
});

function tagList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const name = String(item ?? '').trim();
    if (!TAG_NAME_RE.test(name)) continue;
    if (DELIVERY_TAGS.includes(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * 默认契约 ∪ 平台声明：`required` / `recommended` 取并集，`maxChars` 由声明覆盖。
 *
 * 并集而非覆盖，是因为平台只能加底线，不能减底线——否则一个平台的 yml 就能把
 * 「必须说清怎么认人」这条底线撤掉。
 */
export function mergeContract(declared = {}) {
  const out = {};
  for (const kind of PROMPT_CONTRACT_KINDS) {
    const base = DEFAULT_CONTRACT[kind];
    const mine = declared?.[kind] ?? {};
    const required = [...base.required];
    for (const name of tagList(mine.required)) if (!required.includes(name)) required.push(name);
    const recommended = [];
    for (const name of [...base.recommended, ...tagList(mine.recommended)]) {
      if (!required.includes(name) && !recommended.includes(name)) recommended.push(name);
    }
    const maxChars = Number.isInteger(mine.maxChars) && mine.maxChars > 0 ? mine.maxChars : null;
    out[kind] = { required, recommended, maxChars };
  }
  return out;
}

/**
 * 检查一份资产正文是否符合契约。
 *
 * - `missing`：required 里没有的标签（提醒，不阻断保存）；
 * - `unknown`：出现了但没被任何人认领的标签（只做提示，不是错）；
 * - `malformed`：解析器报的语法问题（阻断保存）。
 */
export function checkContract(text, contract) {
  const source = String(text ?? '');
  const parsed = parseMarkup(source, { kind: 'asset' });
  const tags = collectTags(parsed.nodes).filter((name) => !DELIVERY_TAGS.includes(name));
  const required = contract?.required ?? [];
  const recommended = contract?.recommended ?? [];
  const missing = required.filter((name) => !tags.includes(name));
  const unknown = tags.filter((name) => !required.includes(name) && !recommended.includes(name));
  const malformed = parsed.errors.filter((error) => error.code !== 'self-closing');
  return {
    ok: missing.length === 0 && malformed.length === 0,
    tags,
    missing,
    unknown,
    malformed,
  };
}

/** 缺标签时给编辑者看的骨架：一行一个，逗号分隔便于插进已有正文。 */
export function contractSkeleton(contract) {
  const names = contract?.required ?? [];
  return names.map((name) => `<${name}>\n\n</${name}>`).join('\n');
}
