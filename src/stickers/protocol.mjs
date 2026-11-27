// 「表情」指令：把模型写的一行意图变成一次发送请求。
//
// 这里只有协议：注册指令名、把参数归一成 `{ intent }`。挑图、发图、配额、台账
// 分别在 src/stickers/runtime.mjs 与平台的 provider 里；本文件不出现任何平台词。
import { directiveSpec, parseDirectives, registerDirective } from '../markup/directives.mjs';

export const STICKER_DIRECTIVE = '表情';

/** 意图长度上限；超过就当作没写（见 directives.mjs 的「参数超长原样保留」）。 */
export const STICKER_INTENT_MAX = 32;

/** 模型常见的包裹引号；成对出现时剥掉，不算意图的一部分。 */
const WRAPPERS = [
  ['"', '"'], ['“', '”'], ['「', '」'], ['『', '』'], ["'", "'"], ['‘', '’'], ['《', '》'],
];

/**
 * 意图归一：合并空白、剥掉成对引号、压到上限。
 *
 * 不做同义词归一——那是 provider 的匹配策略，核心不该知道「吃瓜」和「吃瓜群众」是不是一回事。
 */
export function normalizeStickerIntent(arg) {
  let value = String(arg ?? '').replace(/\s+/g, ' ').trim();
  for (const [open, close] of WRAPPERS) {
    if (value.length > open.length + close.length && value.startsWith(open) && value.endsWith(close)) {
      value = value.slice(open.length, value.length - close.length).trim();
      break;
    }
  }
  return value.slice(0, STICKER_INTENT_MAX);
}

/** 注册「表情」；重复调用无副作用（多个入口 import 时不会炸）。 */
export function ensureStickerDirective() {
  const existing = directiveSpec(STICKER_DIRECTIVE);
  if (existing) return existing;
  return registerDirective(STICKER_DIRECTIVE, {
    maxArg: STICKER_INTENT_MAX,
    parse: (arg) => ({ intent: normalizeStickerIntent(arg) }),
  });
}

ensureStickerDirective();

/**
 * 从一段出站文本里取走表情请求。
 *
 * @param {string} text
 * @returns {{ text: string, requests: Array<{ intent: string, raw: string }> }}
 *   返回的 `text` 已不含任何标记（含未注册指令，解析器一并剥掉）；
 *   `requests` 按出现顺序，每条消息同一指令名最多一个。
 */
export function readStickerRequests(text) {
  const parsed = parseDirectives(text);
  const requests = [];
  for (const directive of parsed.directives) {
    if (!directive.known || directive.name !== STICKER_DIRECTIVE) continue;
    const intent = directive.value?.intent ?? '';
    if (intent) requests.push({ intent, raw: directive.raw });
  }
  return { text: parsed.text, requests };
}
