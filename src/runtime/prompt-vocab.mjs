// 提示词词表：标签名、投递层、属性，全部只在这里定义一次。
//
// 装配顺序 = PROMPT_TAGS 的数组顺序。改顺序只改这个数组，别处不写死。
// 新增一个类别 = 改这个数组 + 改 DESIGN §4.3 + 加契约默认值，三处同批。

export const PROMPT_TAGS = Object.freeze([
  'notice',
  'identity',
  'persona',
  'safety',
  'mechanics',
  'style',
  'situation',
  'memory',
  'resources',
  'snapshot',
  'actions',
  'plugin',
]);

// 外层包裹。它是装配器自己的框，不在 PROMPT_TAGS 里，也不可被插件装饰。
export const OUTER_TAG = 'bridge-context';

// 资产文件的投递层：resident 每轮投，ondemand 留在磁盘上按需查。
export const DELIVERY_TAGS = Object.freeze(['resident', 'ondemand']);

// 属性只表达状态，不表达来源。来源记台账与控制台，不进正文。
// `mode` 只出现在 <actions>：它告诉模型这一节的清单给到多细，值域固定三档。
export const TAG_ATTRS = Object.freeze(['collapsed', 'truncated', 'mode']);
export const TAG_ATTR_VALUES = Object.freeze({ collapsed: ['1'], truncated: ['1'], mode: ['full', 'groups', 'names'] });

export const TAG_NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;

const PROMPT_TAG_SET = new Set(PROMPT_TAGS);
const RESERVED_SET = new Set([...PROMPT_TAGS, OUTER_TAG, ...DELIVERY_TAGS]);

export function isPromptTag(name) {
  return PROMPT_TAG_SET.has(name);
}

export function isReservedTag(name) {
  return RESERVED_SET.has(name);
}

export function assertTagName(name) {
  if (typeof name !== 'string' || !TAG_NAME_RE.test(name)) throw new TypeError(`非法标签名：${name}`);
  return name;
}
