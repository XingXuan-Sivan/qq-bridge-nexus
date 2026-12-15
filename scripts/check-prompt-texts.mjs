#!/usr/bin/env node
// 提示词模板自检：模板只写「怎么说」，动作名与能力位一律由变量传进来。
//
// 检查的是**现行**契约：
//   1. 三个模板文件都在，能加载；
//   2. 模板里不出现 `op=` / `timeoutMs=` / `throughSeq=`：参数名写进正文就会随实现漂移，
//      而模板改一次要重启才生效，漂移很难被发现；
//   3. 模板里不出现平台词：这几段是核心文案，换平台不该跟着改；
//   4. 模板引用的每个 {{var}} 都在 KNOWN_VARIABLES 里（写错名字要在启动时炸，不是运行期留白）；
//   5. 未登记的变量会在 createPromptTexts 时抛错；缺值的变量会在 render 时抛错；
//   6. 三个模板的渲染长度在上限内（按「条件段全开、变量取最长值」计）。
// 用法：node scripts/check-prompt-texts.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPromptTexts,
  KNOWN_VARIABLES,
  PROMPT_TEXT_DIR,
  PROMPT_TEXT_IDS,
  VARIABLE_RE
} from '../src/runtime/prompt-texts/registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REL = path.relative(ROOT, PROMPT_TEXT_DIR).split(path.sep).join('/');

// 文案上限：稳态提示词要留给对话本身，机制说明占太多预算，模型会开始复述规则。
// turn / outbox 量渲染结果；actions 量模板本体（动作清单是动态数据，不占文案预算）。
const MAX_TURN_CHARS = 260;
const MAX_ACTIONS_TEMPLATE_CHARS = 120;
const MAX_OUTBOX_CHARS = 220;

// 参数名与平台词两把尺子分开写：前者是「不该写进模板的实现细节」，后者是「不该写进核心文案的平台概念」。
const FORBIDDEN_IN_TEMPLATES = [
  ['op=', '参数名 op= 属于工具实现，动作名用 {{act.*}} 传'],
  ['timeoutMs=', '参数名 timeoutMs= 属于工具实现'],
  ['throughSeq=', '参数名 throughSeq= 属于工具实现（字段名由快照块自己写）'],
  ['终端', '平台词'],
  ['QQ', '平台词'],
  ['群聊', '平台词'],
  ['私聊', '平台词'],
  ['拍一拍', '平台词'],
  ['合并转发', '平台词']
];

const problems = [];
const note = (message) => problems.push(message);

for (const id of PROMPT_TEXT_IDS) {
  const file = path.join(PROMPT_TEXT_DIR, `${id}.md`);
  if (!fs.existsSync(file)) {
    note(`${REL}/${id}.md 不存在`);
    continue;
  }
  const source = fs.readFileSync(file, 'utf8');
  for (const [needle, why] of FORBIDDEN_IN_TEMPLATES) {
    if (source.includes(needle)) note(`${REL}/${id}.md 出现禁止内容「${needle}」：${why}`);
  }
  for (const [, name] of source.matchAll(VARIABLE_RE)) {
    if (!KNOWN_VARIABLES.includes(name)) note(`${REL}/${id}.md 使用了未登记的变量：${name}`);
  }
}

const texts = createPromptTexts({ log: (message) => note(message) });
if (texts.missing.length) note(`${REL} 有模板没加载上：${texts.missing.join(' / ')}`);

// 变量取值：取真实形状（动作名带必填参数提示），长度上限按它算。
const SAMPLE_VARS = {
  'act.finish': 'turn_finish（terminal=…）',
  'act.finish_name': 'turn_finish',
  'act.say': 'say',
  'act.snapshot': 'inbox_snapshot',
  'act.presence': 'presence（op=request）',
  'presence.observeMs': '300000',
  'act.list': Array.from({ length: 8 }, (_, i) => `act-${i}：一行摘要`).join('\n'),
  'act.hint': '参数以工具的 schema 为准，不要靠记忆猜。',
  'cap.reactions': true,
  'tool.admin_prompt': 'admin（op=get_prompt）',
  'wake.reason': 'atMention',
  'wake.batch': 3,
  'wake.directed': true,
  'wake.ambient': '',
  'wake.private': '',
  'wake.private_poke': '',
  'wake.steered': 2,
  'wake.last_line': '那我先看下日志',
  'wake.has_messages': '1',
  'wake.no_messages': '',
  'wake.messages': '{"messages":[],"unreadCount":2,"readThroughSeq":120}',
  'wake.unread_count': '2',
  'wake.exchanges': '3',
  'wake.exchange_note': '（第 3 次交接）',
  'sticker.total': 42,
  'sticker.sample': '吃瓜、摸鱼、笑死、盯——、大哭、诶嘿、原来如此、你继续编',
  'sticker.send': 'sticker（op=send_sticker）',
  'sticker.collect': '用 sticker（op=collect_sticker） 收进收藏（note 写"什么意思"给自己看、remark 写界面短名取前 10 个汉字/字母/数字、tags 给几个说法），messageId 可省。',
  'sticker.send_on': true,
  'sticker.send_op': 'sticker（op=send_sticker）',
  'sticker.send_chance': '0.8',
  'sticker.collect_on': true,
  'sticker.collect_op': 'sticker（op=collect_sticker）',
  'sticker.collect_chance': '0.2',
  'sticker.collect_message_id': '7',
};

// 白名单与实际取值必须一一对应：多出来的变量说明模板没用到却还留着，少了的会在渲染时抛。
for (const name of KNOWN_VARIABLES) {
  if (!(name in SAMPLE_VARS)) note(`KNOWN_VARIABLES 里的 ${name} 在本脚本里没有取样值`);
}
if (Object.keys(SAMPLE_VARS).length !== KNOWN_VARIABLES.length) {
  note(`SAMPLE_VARS 有 ${Object.keys(SAMPLE_VARS).length} 项，KNOWN_VARIABLES 有 ${KNOWN_VARIABLES.length} 项，两边不一致`);
}

if (!texts.missing.length) {
  for (const id of PROMPT_TEXT_IDS) {
    let text = '';
    try {
      text = texts.render(id, SAMPLE_VARS);
    } catch (error) {
      note(`${id}.md 渲染失败：${error?.message ?? error}`);
      continue;
    }
    if (!text.trim()) note(`${id}.md 渲染结果为空`);
    if (text.includes('undefined')) note(`${id}.md 渲染结果出现 undefined`);
    if (text.includes('{{')) note(`${id}.md 渲染后仍残留 {{ 占位符`);
    if (id === 'turn' && text.length > MAX_TURN_CHARS) note(`${id}.md 渲染后 ${text.length} 字，超过上限 ${MAX_TURN_CHARS} 字`);
    if (id === 'outbox' && text.length > MAX_OUTBOX_CHARS) note(`${id}.md 渲染后 ${text.length} 字，超过上限 ${MAX_OUTBOX_CHARS} 字`);
  }

  // actions 的清单长度随平台能力位变化，量文案本体就够。
  const actionsBody = fs.readFileSync(path.join(PROMPT_TEXT_DIR, 'actions.md'), 'utf8')
    .replace(VARIABLE_RE, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (actionsBody.length > MAX_ACTIONS_TEMPLATE_CHARS) {
    note(`actions.md 模板本体 ${actionsBody.length} 字，超过上限 ${MAX_ACTIONS_TEMPLATE_CHARS} 字`);
  }

  // 条件段：为真出现、为假消失，且不会连带删掉别的段落。
  const on = texts.render('outbox', SAMPLE_VARS);
  const off = texts.render('outbox', { ...SAMPLE_VARS, 'cap.reactions': false });
  if (!on.includes('reactions')) note('outbox.md 在 cap.reactions 为真时没有渲染出 reactions 段');
  if (off.includes('reactions')) note('outbox.md 在 cap.reactions 为假时仍然渲染了 reactions 段');

  // 缺值必须抛：静默留白会让模型照一段缺了主语的规则做事。
  let threw = false;
  try {
    texts.render('turn', { ...SAMPLE_VARS, 'act.finish': undefined });
  } catch (error) {
    threw = /未提供的变量/.test(String(error?.message ?? error));
  }
  if (!threw) note('render 缺变量时没有抛「未提供的变量」');
}

// 未登记的变量在加载时就该炸：这里临时造一份写错名字的模板验一遍。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-texts-'));
try {
  for (const id of PROMPT_TEXT_IDS) {
    const body = id === 'turn' ? '{{act.nope}}' : '正文';
    fs.writeFileSync(path.join(scratch, `${id}.md`), `${body}\n`, 'utf8');
  }
  let threw = false;
  try {
    createPromptTexts({ dir: scratch });
  } catch (error) {
    threw = /未登记的变量/.test(String(error?.message ?? error));
  }
  if (!threw) note('createPromptTexts 遇到未登记的变量没有抛错');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

if (problems.length) {
  console.error(`❌ 提示词模板自检失败（${problems.length} 项）：`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
const sizes = PROMPT_TEXT_IDS.map((id) => `${id}=${texts.render(id, SAMPLE_VARS).length} 字`).join('、');
console.log(`✅ 提示词模板自检通过：${PROMPT_TEXT_IDS.length} 个模板、${KNOWN_VARIABLES.length} 个变量（${sizes}）`);
