// 提示词模板：把「怎么说」从代码搬进可读的文本文件。
//
// 模板里只出现变量名，动作名一律由 ACTIONS 现算后经 vars 传进来：平台能力位不同，
// 动作会被裁掉，提示词跟着变，而这几段文案一个字都不用改。
//
// 三条约束：
//   - 变量必须在 KNOWN_VARIABLES 里。写错名字属于代码缺陷，启动时直接抛，
//     不留在运行期变成一段空白 —— 提示词少一句没人会发现，模型只会照空白的规则做事。
//   - 变量值缺失（含 null/undefined）时抛错，理由同上：宁可块报错，也不要静默留白。
//   - 只在启动时读一次文件（与平台机制说明一致），运行期不重读，改模板要重启。
//
// 渲染顺序：先按条件段裁掉不成立的段落，再替换变量。反过来会让被裁段落里的变量
// 也参与校验，模板就得为一个不存在的段落提供值。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 模板目录：与本文件同级，改文案不用动代码。 */
export const PROMPT_TEXT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const PROMPT_TEXT_IDS = Object.freeze(['turn', 'actions', 'outbox', 'continuity', 'sticker', 'sticker-live']);

/**
 * 模板可以引用的变量名。
 *
 * 唯一一份清单：bridge 的 promptVarsV2() 按它提供值，lint 按它做静态校验。
 */
export const KNOWN_VARIABLES = Object.freeze([
  'act.finish',
  // 只含动作名（不带 `（terminal=…）` 那段占位），给需要自己写参数值的模板用。
  'act.finish_name',
  'act.say',
  'act.snapshot',
  'act.presence',
  'act.list',
  // `act.list` 的三档细度由它自己说清（op 在哪看、要不要记参数），模板只留一个坑。
  'act.hint',
  'presence.observeMs',
  'cap.reactions',
  // 表情包：稳定机制（库条数、发起/收藏动作）与每轮会变的动态行（参考名字、概率提醒）分两个模板，
  // 前者进折叠指纹，后者不进。提醒里的动作名与概率都是变量：配置写多少就渲染多少。
  'sticker.total',
  'sticker.sample',
  'sticker.send',
  'sticker.collect',
  'sticker.send_on',
  'sticker.send_op',
  'sticker.send_chance',
  'sticker.collect_on',
  'sticker.collect_op',
  'sticker.collect_chance',
  'sticker.collect_message_id',
  'tool.admin_prompt',
  'wake.reason',
  'wake.batch',
  'wake.directed',
  'wake.ambient',
  'wake.private',
  'wake.private_poke',
  'wake.steered',
  // 段内增量：已发消息、这段时间的新消息、这是第几次交接。
  'wake.last_line',
  'wake.has_messages',
  'wake.no_messages',
  'wake.messages',
  'wake.unread_count',
  'wake.exchanges',
  // 交接次数拼进计数行的小尾巴（第 2 次及以后才有内容）。
  'wake.exchange_note',
]);

/** {{ name }}：名字小写字母开头，可带点号分层。允许花括号内外留空格。 */
export const VARIABLE_RE = /\{\{\s*([a-z][a-z0-9_.]*)\s*\}\}/gi;

/** <!-- if:name --> 段落 <!-- /if -->。 */
const SECTION_RE = /<!--\s*if:([a-z][a-z0-9_.]*)\s*-->([\s\S]*?)<!--\s*\/if\s*-->/;
const SECTION_LEFTOVER_RE = /<!--\s*\/?if\b/;

function readTemplate(dir, id) {
  const file = path.join(dir, `${id}.md`);
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  // 只去首尾空行：文件里的空行是排版，内部空行要原样留着。
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n');
}

function conditionalText(id, source, vars) {
  let text = source;
  for (;;) {
    const match = SECTION_RE.exec(text);
    if (!match) break;
    const [whole, name, body] = match;
    if (/<!--\s*if:/.test(body)) throw new Error(`提示词模板 ${id} 的条件段不能嵌套：${name}`);
    // 标记自己占一行，body 首尾换行属于排版；留着会在段与段之间凭空多出空行。
    // 需要「独立成段」的模板就在关闭标记后自己空一行，那才是作者明确写的分段。
    text = `${text.slice(0, match.index)}${vars[name] ? body.trim() : ''}${text.slice(match.index + whole.length)}`;
  }
  if (SECTION_LEFTOVER_RE.test(text)) throw new Error(`提示词模板 ${id} 的条件段标记不成对`);
  return text;
}

/** 渲染一段模板文本。变量缺值直接抛，不落成空白。 */
export function renderPromptText(id, source, vars = {}) {
  // 整段裁掉后可能留下连续空行；空行只是排版，不参与语义。
  const text = conditionalText(id, source, vars).replace(/\n{3,}/g, '\n\n').trim();
  return text.replace(VARIABLE_RE, (whole, name) => {
    const value = vars[name];
    if (value === undefined || value === null) throw new Error(`提示词模板 ${id} 使用了未提供的变量：${name}`);
    return String(value);
  });
}

/**
 * 加载三个模板。
 *
 * @param {{dir?: string, log?: (message: string) => void}} options
 * @returns {{render: (id: string, vars?: object) => string, ids: string[], missing: string[]}}
 */
export function createPromptTexts({ dir = PROMPT_TEXT_DIR, log = () => {} } = {}) {
  const sources = new Map();
  const missing = [];
  for (const id of PROMPT_TEXT_IDS) {
    let source;
    try {
      source = readTemplate(dir, id);
    } catch (error) {
      // 文件缺失不该拖垮启动：模板缺了只是提示词少一段，桥接还得能跑；
      // 真用到它时 render 会抛，问题会露在控制台的块报告里。
      missing.push(id);
      log(`⚠️ [prompt] 提示词模板 ${id} 加载失败：${error?.message ?? error}`);
      continue;
    }
    for (const [, name] of source.matchAll(VARIABLE_RE)) {
      if (!KNOWN_VARIABLES.includes(name)) throw new Error(`提示词模板 ${id} 引用了未登记的变量：${name}`);
    }
    sources.set(id, source);
  }
  return {
    ids: [...PROMPT_TEXT_IDS],
    missing,
    render(id, vars = {}) {
      const source = sources.get(id);
      if (source === undefined) throw new Error(`提示词模板 ${id} 未加载：${path.join(dir, `${id}.md`)}`);
      return renderPromptText(id, source, vars ?? {});
    },
  };
}
