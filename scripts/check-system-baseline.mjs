// 系统基线闸门：构建期写进 agent 预设的那段静态文本，不得描述任何「按会话变化」的事实。
//
// 为什么要有这条闸：`profiles/agent-platforms/<id>/render.yml` 的 `persona.header`
// 会编进 agent 的预设，对所有会话都是同一份。一旦它写了「你是群聊里的助手」「权限是只读」，
// 换一个会话这句话就是错的，而运行期没有任何块能把它纠正回来——那段信息由
// `core-safety` 与 `core-mechanics` 在唤醒提示里按会话现值生成。
//
// 退出码：0 通过，1 有越界。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 断言某一句会随会话变化的中文说法。 */
const FORBIDDEN_ZH = [
  { re: /(本|当前|这次|此)(次)?会话(是|为|属于)/, why: '直接断言当前会话的类型' },
  { re: /你(现在|当前|正)?(正在|在|处于)?(群聊|私聊|群里)(里)?(说|聊|回)/, why: '直接断言你现在在哪个会话里' },
  { re: /群聊模式|私聊模式/, why: '把会话类型当成固定模式' },
  { re: /只读|完全访问|读写权限|权限是/, why: '把权限档位写死' },
  { re: /本群|本私聊/, why: '把某一个会话当成固定的那一个' },
];

/** 英文侧同名禁止项（header 是英文写的，只查中文等于没查）。 */
const FORBIDDEN_EN = [
  { re: /\bthis session is (a |an )?(group|private)\b/i, why: 'asserts the current session type' },
  { re: /\byou are (in|inside) a (group|private) (chat|conversation)\b/i, why: 'asserts where you are' },
  { re: /\bred[-\s]?only\b/i, why: 'hard-codes a permission tier' },
  { re: /\bfull[-\s]?access\b/i, why: 'hard-codes a permission tier' },
];

const MAX_HEADER_CHARS = 1200;
const MAX_LINE_CHARS = 240;

/** 从 render.yml 里取出 persona.header 的正文行（按缩进块读到下一次缩进退格为止）。 */
export function readPersonaHeader(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const at = lines.findIndex((line) => /^\s{2}header:\s*\|-\s*$/.test(line));
  if (at < 0) return null;
  const indent = (lines[at].match(/^\s*/) ?? [''])[0].length + 2;
  const body = [];
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) { body.push(''); continue; }
    if ((line.match(/^\s*/) ?? [''])[0].length < indent) break;
    body.push(line.trim());
  }
  return body.join('\n').trim();
}

export function scanSystemBaseline({ root }) {
  const problems = [];
  const notes = [];
  const dir = path.join(root, 'profiles', 'agent-platforms');
  const renders = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, 'render.yml')))
    : [];
  if (!renders.length) problems.push('profiles/agent-platforms 下没有任何 render.yml');
  let checked = 0;
  for (const id of renders) {
    const file = path.join(dir, id, 'render.yml');
    const rel = path.relative(root, file).split(path.sep).join('/');
    const header = readPersonaHeader(file);
    if (header === null) {
      notes.push(`${rel} 没有 persona.header（不注入系统基线，跳过）`);
      continue;
    }
    checked += 1;
    if (!header) problems.push(`${rel} 的 persona.header 是空的`);
    if (header.length > MAX_HEADER_CHARS) problems.push(`${rel} 的 persona.header ${header.length} 字，超过 ${MAX_HEADER_CHARS}`);
    for (const line of header.split('\n')) {
      if (line.length > MAX_LINE_CHARS) problems.push(`${rel} 有 ${line.length} 字的长行，按句断行更稳`);
    }
    for (const { re, why } of FORBIDDEN_ZH) {
      const hit = header.match(re);
      if (hit) problems.push(`${rel} 的 persona.header 写了「${hit[0]}」：${why}`);
    }
    for (const { re, why } of FORBIDDEN_EN) {
      const hit = header.match(re);
      if (hit) problems.push(`${rel} 的 persona.header 写了「${hit[0]}」：${why}`);
    }
    notes.push(`${rel} 的 persona.header ${header.length} 字，${header.split('\n').length} 行`);
  }
  return { ok: problems.length === 0, problems, notes, checked };
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = scanSystemBaseline({ root });
  console.log('系统基线检查（构建期静态文本不得描述按会话变化的事实）');
  for (const note of result.notes) console.log(`· ${note}`);
  if (result.ok) {
    console.log(`✓ ${result.checked} 份 render.yml 的 persona.header 都是静态描述`);
  } else {
    for (const problem of result.problems) console.error(`✗ ${problem}`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
