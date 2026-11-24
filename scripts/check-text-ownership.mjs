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

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 核心侧中文【的冻结基线（文件 → 处数）。清到 0 后删掉这张表，改成零基线。 */
export const BRACKET_BASELINE = Object.freeze({
  'src/admin/owner-commands.js': 1,
  'src/agent-token-guard.js': 7,
  'src/backfill.js': 1,
  'src/bridge.js': 20,
  'src/mcp-bridge-ext.js': 2,
  'src/mcp-snowluma-safe.js': 25,
  'src/memory/local-store.mjs': 3,
  'src/prompt-blocks.js': 4,
  'src/role-refresh.js': 3,
  'src/runtime/safety-prompt.mjs': 4,
  'src/scheduler/notes.js': 2,
  'src/slang-learner.js': 1,
  'src/social/conversation-rules.js': 1,
  'src/social/memory-policy.js': 1,
  'src/social/owner-relay.js': 1,
  'src/sticker-describe.js': 1,
  'src/sticker-lib.js': 4,
});

const PROMPT_TEXTS = 'src/runtime/prompt-texts/';
const TOOL_SYNTAX = [/\bop\s*=/, /\btimeoutMs\s*=/, /\bthroughSeq\s*=/];
const OLD_TOOL_NAMES = [
  'read_messages',
  'send_message',
  'conversation_state',
  'mark_read',
  'set_wake_config',
  'wait_for_messages',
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

function main() {
  const result = scanTextOwnership();
  console.log('文本归属检查（平台只写事实，核心只写机制）');
  if (result.problems.length === 0) {
    console.log(`✓ 核心代码：中文【 ${result.actualTotal} 处，未超过冻结基线 ${result.baselineTotal}`);
    console.log(`✓ 机制文本与平台档案：没有 op= / timeoutMs= / throughSeq=`);
    console.log('✓ 平台档案：没有旧工具名');
  } else {
    for (const problem of result.problems) console.error(`✗ ${problem}`);
  }
  for (const note of result.notes) console.log(`· ${note}`);
  // 这一行是门禁的常驻输出：P2 还债进度靠它看。
  console.log(`核心侧剩余 ${result.actualTotal} 处中文【（P2 债，目标 0）`);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
