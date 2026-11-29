// 文本归属闸门：核心只写机制，平台只写事实。
//
// 三组判定，前两组零基线，第三组是棘轮：
//   1. `src/**`（除 `src/runtime/prompt-texts/**`）里的中文【，都是「给模型看的一句话」还留在代码里。
//      这类文本按 REWORK §12.7 属于 P2 债（DEV-014），用「文件 → 处数」的冻结基线记着：
//      新增一处就红，清掉之后要把基线调低，基线表清空才算还完。
//   2. `src/runtime/prompt-texts/**` 与 `profiles/platforms/**/*.{md,yml}` 不得出现工具调用语法
//      （op= / timeoutMs= / throughSeq=）：机制文本与平台档案都不该教模型怎么调工具。
//   3. 平台档案不得出现旧工具名：工具名只在 tools.yml 的声明里，叙述性文字只说「做什么」。
//
// 退出码：0 通过，1 有新增或越界。基线只许下调，不许上调。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMarkup, innerSource } from '../src/runtime/prompt-markup.mjs';
import { OUTER_TAG } from '../src/runtime/prompt-vocab.mjs';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 核心侧中文【的冻结基线（文件 → 处数）。清到 0 后删掉这张表，改成零基线。 */
export const BRACKET_BASELINE = Object.freeze({});

const PROMPT_TEXTS = 'src/runtime/prompt-texts/';
const TOOL_SYNTAX = [/\bop\s*=/, /\btimeoutMs\s*=/, /\bthroughSeq\s*=/];
const OLD_TOOL_NAMES = [
  'read_messages',
  'send_message',
  'conversation_state',
  'mark_read',
  'set_wake_config',
];
const CODE_FILE = /\.(?:mjs|js)$/;
const PLATFORM_FILE = /\.(?:md|yml)$/;

function relOf(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function walk(dir, filter, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

function countBrackets(text) {
  return (text.match(/【/g) ?? []).length;
}

/** 扫一遍并返回结构化结果；`problems` 非空即失败。 */
export function scanTextOwnership() {
  const problems = [];
  const notes = [];
  let actualTotal = 0;
  const seen = new Set();

  for (const file of walk(path.join(ROOT, 'src'), (full) => CODE_FILE.test(full))) {
    const rel = relOf(file);
    if (rel.startsWith(PROMPT_TEXTS)) continue;
    const count = countBrackets(fs.readFileSync(file, 'utf8'));
    if (count === 0) continue;
    actualTotal += count;
    seen.add(rel);
    const baseline = BRACKET_BASELINE[rel];
    if (baseline === undefined) {
      problems.push(`${rel}：新增 ${count} 处中文【（基线里没有这个文件）`);
    } else if (count > baseline) {
      problems.push(`${rel}：中文【 ${count} 处，超过基线 ${baseline}`);
    } else if (count < baseline) {
      notes.push(`${rel}：可下调基线 ${baseline} → ${count}`);
    }
  }
  for (const rel of Object.keys(BRACKET_BASELINE)) {
    if (!seen.has(rel)) problems.push(`${rel}：基线里登记了这个文件，但现在一处中文【都没有，请删掉这条基线`);
  }

  const promptTextFiles = walk(path.join(ROOT, PROMPT_TEXTS), () => true).map(relOf);
  for (const rel of promptTextFiles) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const pattern of TOOL_SYNTAX) {
      if (pattern.test(text)) problems.push(`${rel}：机制文本里出现工具参数语法 ${pattern.source}`);
    }
  }

  for (const file of walk(path.join(ROOT, 'profiles', 'platforms'), (full) => PLATFORM_FILE.test(full))) {
    const rel = relOf(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of TOOL_SYNTAX) {
      if (pattern.test(text)) problems.push(`${rel}：平台档案里出现工具参数语法 ${pattern.source}`);
    }
    for (const tool of OLD_TOOL_NAMES) {
      if (new RegExp(`\\b${tool}\\b`).test(text)) problems.push(`${rel}：平台档案里出现旧工具名 ${tool}`);
    }
  }

  const baselineTotal = Object.values(BRACKET_BASELINE).reduce((sum, n) => sum + n, 0);
  return { ok: problems.length === 0, problems, notes, actualTotal, baselineTotal, promptTextFiles: promptTextFiles.length };
}

/**
 * 装配后的成品按标签判：每类标签允许写什么，写在这里。
 * 工具参数语法与中文方括号是「谁的口吻」的两个可判信号。
 */
const TAG_RULES = Object.freeze({
  // 通知与动作：它们本来就是桥接在教模型怎么动手，允许出现工具参数与强调用的方括号。
  notice: { toolSyntax: true, brackets: true },
  actions: { toolSyntax: true, brackets: true },
  // 身份、安全、情境、快照、资源：只陈述事实，可以强调，但不能写调用语法。
  identity: { toolSyntax: false, brackets: true },
  safety: { toolSyntax: false, brackets: true },
  situation: { toolSyntax: false, brackets: true },
  snapshot: { toolSyntax: false, brackets: true },
  resources: { toolSyntax: false, brackets: true },
  // 记忆里有别人说的话，方括号是原样文本，不能因为别人打了【就判红。
  memory: { toolSyntax: true, brackets: true },
  // 三份可编辑资产：讲的是怎么说话、怎么理解这个平台，既不写调用语法也不用方括号强调。
  mechanics: { toolSyntax: false, brackets: false },
  style: { toolSyntax: false, brackets: false },
  persona: { toolSyntax: false, brackets: false },
  // 插件默认最严；要放宽由 manifest 的 tagPolicy 声明，门禁不认声明、只认成品。
  plugin: { toolSyntax: false, brackets: false },
});

/** 按标签切段判归属。texts 是装配后的成品（形如 <bridge-context>…</bridge-context>）。 */
export function scanAssembledOwnership(texts) {
  const problems = [];
  const counts = {};
  for (const { label, text } of texts) {
    const parsed = parseMarkup(text, { kind: 'assembly' });
    if (!parsed.ok) {
      problems.push(`${label}：成品结构不合法（${parsed.errors.map((e) => `第 ${e.line} 行 ${e.code}`).join('、')}）`);
      continue;
    }
    const sections = parsed.nodes.flatMap((node) => (node.tag === OUTER_TAG ? (node.children ?? []) : [node]));
    for (const section of sections) {
      const rule = TAG_RULES[section.tag];
      if (!rule) continue;
      counts[section.tag] = (counts[section.tag] ?? 0) + 1;
      const body = innerSource(text, section);
      if (!rule.toolSyntax) {
        for (const pattern of TOOL_SYNTAX) {
          if (pattern.test(body)) problems.push(`${label}：<${section.tag}> 里出现工具参数语法 ${pattern.source}`);
        }
      }
      if (!rule.brackets && body.includes('【')) {
        problems.push(`${label}：<${section.tag}> 里出现中文方括号，分节由标签承担`);
      }
    }
  }
  return { ok: problems.length === 0, problems, counts };
}

function main() {
  const result = scanTextOwnership();
  const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'wake-prompt-golden.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const texts = [];
  for (const [variant, byReason] of Object.entries(fixture)) {
    for (const [reason, text] of Object.entries(byReason ?? {})) {
      // 夹具里的 <TOKEN> / <PERM> 之类是 normalize 抹出来的占位符，不是标签。
      texts.push({ label: `夹具 ${variant}/${reason}`, text: String(text).replace(/<(TIME|TOKEN|PERM|HINT)>/g, '…') });
    }
  }
  const assembled = scanAssembledOwnership(texts);
  console.log('文本归属检查（平台只写事实，核心只写机制）');
  if (result.problems.length === 0) {
    console.log(`✓ 核心代码：中文【 ${result.actualTotal} 处，未超过冻结基线 ${result.baselineTotal}`);
    console.log(`✓ 机制文本与平台档案：没有 op= / timeoutMs= / throughSeq=`);
    console.log('✓ 平台档案：没有旧工具名');
    console.log(`✓ 成品按标签判定：${Object.entries(assembled.counts).map(([tag, n]) => `<${tag}>×${n}`).join(' ')}`);
  } else {
    for (const problem of result.problems) console.error(`✗ ${problem}`);
  }
  for (const problem of assembled.problems) console.error(`✗ ${problem}`);
  if (!assembled.ok && result.ok) process.exitCode = 1;
  for (const note of result.notes) console.log(`· ${note}`);
  // 这一行是门禁的常驻输出：P2 还债进度靠它看。
  console.log(`核心侧剩余 ${result.actualTotal} 处中文【（P2 债，目标 0）`);
  process.exit(result.ok && assembled.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
