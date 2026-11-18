// 平台话术：平台侧的提示词源，位于 profiles/platforms/<platform>/prompt.md。
//
// 为什么单独一层：能力（Agent 侧）只写「我是谁、边界在哪」，平台话术写「在这个平台上
// 怎么说话、怎么发消息」。前者换成别的 Agent 运行时仍然成立，后者换成别的平台就作废。
// 同目录的 prompt.default.md 是出厂副本；「还原出厂」只把默认文件抄回去。
import fs from 'node:fs';
import path from 'node:path';
import { PLATFORMS_ROOT, REPO_ROOT } from '../profiles/paths.mjs';
import { renderPlatformPrompt } from '../runtime/prompt-compose.mjs';

export const PLATFORM_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const PLATFORM_PROMPT_MAX = 40000;

/**
 * 平台话术的三层（按「多久用一次」切，注释不会到达模型）：
 *
 * ```markdown
 * <!-- section: resident -->   每轮都可能用到：群聊礼仪、认人、发送禁令这类硬规则
 * <!-- section: boot -->       首轮整段给一次：高频工具原语（发送、读消息、水位、收尾）
 * <!-- section: ondemand -->   不主动投：低频 op 的散文，模型用 admin（op=get_prompt）(section=ondemand) 现取
 * ```
 *
 * 顺序固定为 resident → boot → ondemand：`full` 就是按这个顺序拼回去，读起来与分段一致的全文。
 * 只有 resident 与 boot 进唤醒提示；ondemand 留在磁盘上，靠工具现取。
 */
export const PROMPT_SECTIONS = Object.freeze(['resident', 'boot', 'ondemand']);
/** `section` 参数的合法取值：三层 + `full`。 */
export const PROMPT_SECTION_VALUES = Object.freeze(['full', ...PROMPT_SECTIONS]);
/** 进唤醒提示的层；其余层只在被点名取用时下发。 */
export const DELIVERED_PROMPT_SECTIONS = Object.freeze(['resident', 'boot']);

const SECTION_OPEN_RE = /^<!--\s*section\s*:\s*([a-z][a-z0-9-]*)\s*-->$/;
const SECTION_CLOSE_RE = /^<!--\s*\/section\s*-->$/;
const SECTION_MARKER_RE = /^<!--\s*\/?section\b[^>]*-->$/;

function readPromptSource(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
}

/** 按行切层；结构问题全部收集起来，交给调用侧决定是降级还是拒绝。 */
function splitSections(source) {
  const buckets = { resident: [], boot: [], ondemand: [] };
  const problems = [];
  const order = [];
  let current = null;
  source.split('\n').forEach((line, index) => {
    const at = `第 ${index + 1} 行`;
    const open = line.match(SECTION_OPEN_RE);
    if (open) {
      const name = open[1];
      if (current) problems.push(`${at}：${current} 层没有闭合就开始了 ${name} 层`);
      if (!PROMPT_SECTIONS.includes(name)) {
        problems.push(`${at}：未知的分层名 ${name}（只认 ${PROMPT_SECTIONS.join(' / ')}）`);
      } else if (order.includes(name)) {
        problems.push(`${at}：${name} 层出现了两次`);
      } else {
        const previous = order[order.length - 1];
        if (previous && PROMPT_SECTIONS.indexOf(name) < PROMPT_SECTIONS.indexOf(previous)) {
          problems.push(`${at}：分层顺序必须是 ${PROMPT_SECTIONS.join(' → ')}`);
        }
        order.push(name);
      }
      current = name;
      return;
    }
    if (SECTION_CLOSE_RE.test(line)) {
      if (!current) problems.push(`${at}：多余的闭合标记`);
      current = null;
      return;
    }
    if (current) {
      if (buckets[current]) buckets[current].push(line);
      return;
    }
    // 第一个分层标记之前的正文没有归属层，会从任何一次投递里消失。
    if (line.trim()) problems.push(`${at}：分层标记之前有正文（${line.trim().slice(0, 20)}），它不属于任何一层`);
  });
  if (current) problems.push(`结尾的 ${current} 层没有闭合`);
  return { buckets, problems, order };
}

/**
 * 解析分段。
 *
 * 结构完好时按三层返回；结构坏了（未闭合、重名、名字未知、顺序颠倒、标记前有正文）
 * 或整份没写标记时**不分层**：去掉注释后的全文当 resident，规则照常全给。
 * 宁可多花 token，也不能让规则「看着在、其实没投」；问题随 `problems` 带出去，
 * 调用侧记日志、`check-profiles` 直接把这类文件判失败。
 */
export function parsePlatformPrompt(raw) {
  const source = readPromptSource(raw);
  const hasMarker = /<!--\s*section\s*:/.test(source);
  const stripped = source.split('\n').filter((line) => !SECTION_MARKER_RE.test(line)).join('\n').trim();
  if (!hasMarker) {
    return { sections: { resident: stripped, boot: '', ondemand: '' }, segmented: false, problems: [] };
  }
  const { buckets, problems } = splitSections(source);
  const sections = {};
  for (const name of PROMPT_SECTIONS) sections[name] = buckets[name].join('\n').trim();
  if (!problems.length) {
    for (const name of PROMPT_SECTIONS) if (!sections[name]) problems.push(`${name} 层是空的`);
  }
  if (problems.length) {
    return { sections: { resident: stripped, boot: '', ondemand: '' }, segmented: false, problems };
  }
  return { sections, segmented: true, problems: [] };
}

/** 某一层的原文；`full` 按 resident → boot → ondemand 拼回全文。 */
export function promptSectionText(prompt, section = 'full') {
  const name = String(section ?? 'full').trim() || 'full';
  if (!PROMPT_SECTION_VALUES.includes(name)) {
    throw new Error(`section 只能是 ${PROMPT_SECTION_VALUES.join(' / ')}，收到 ${name}`);
  }
  const sections = prompt?.sections ?? {};
  const list = name === 'full' ? PROMPT_SECTIONS : [name];
  return list.map((item) => sections[item] ?? '').filter(Boolean).join('\n\n');
}

/** 进唤醒提示的那一份正文：resident + boot（ondemand 从不进）。 */
export function deliveredPromptText(prompt) {
  const sections = prompt?.sections ?? {};
  return DELIVERED_PROMPT_SECTIONS.map((name) => sections[name] ?? '').filter(Boolean).join('\n\n');
}

function platformDir(root, id) {
  const value = String(id ?? '').trim();
  if (!PLATFORM_ID_RE.test(value)) throw new Error(`平台 id 不合法：${value || '(空)'}`);
  return path.join(root, value);
}

export function ensurePlatformFactory({ root = PLATFORMS_ROOT, id } = {}) {
  const dir = platformDir(root, id);
  const target = path.join(dir, 'prompt.default.md');
  if (fs.existsSync(target)) return false;
  const source = path.join(dir, 'prompt.md');
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(source, target);
  return true;
}

export function readPlatformPrompt({ root = PLATFORMS_ROOT, id } = {}) {
  const dir = platformDir(root, id);
  const file = path.join(dir, 'prompt.md');
  if (!fs.existsSync(file)) throw new Error(`没有这个平台话术：${id}`);
  ensurePlatformFactory({ root, id });
  const text = readPromptSource(fs.readFileSync(file, 'utf8'));
  if (text.length > PLATFORM_PROMPT_MAX) throw new Error(`prompt 超过 ${PLATFORM_PROMPT_MAX} 字`);
  const factoryFile = path.join(dir, 'prompt.default.md');
  const factoryText = fs.existsSync(factoryFile) ? readPromptSource(fs.readFileSync(factoryFile, 'utf8')) : '';
  const parsed = parsePlatformPrompt(text);
  return {
    id: String(id),
    platform: String(id),
    text,
    chars: text.length,
    sections: parsed.sections,
    sectionChars: Object.fromEntries(PROMPT_SECTIONS.map((name) => [name, parsed.sections[name].length])),
    segmented: parsed.segmented,
    problems: parsed.problems,
    factoryText,
    isFactory: text === factoryText,
  };
}

export function listPlatformPrompts({ root = PLATFORMS_ROOT } = {}) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((id) => {
      try {
        const prompt = readPlatformPrompt({ root, id });
        return {
          id,
          platform: prompt.platform,
          chars: prompt.chars,
          sectionChars: prompt.sectionChars,
          segmented: prompt.segmented,
          isFactory: prompt.isFactory,
        };
      } catch (error) {
        return { id, platform: id, chars: 0, isFactory: true, error: String(error?.message ?? error) };
      }
    });
}

function backup(root, id) {
  const file = path.join(platformDir(root, id), 'prompt.md');
  if (!fs.existsSync(file)) return;
  const dir = path.join(REPO_ROOT, 'state', 'platform-backups', String(id));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(file, path.join(dir, `${stamp}.md`));
}

/**
 * 写平台话术。保留末尾换行；写前备份到 state/platform-backups/。
 *
 * 分段结构在写口就校验：结构坏了直接拒绝，而不是存进一份「读的时候只能降级」的文件。
 */
export function writePlatformPrompt({ root = PLATFORMS_ROOT, id, text } = {}) {
  const value = readPromptSource(text);
  if (value.length > PLATFORM_PROMPT_MAX) throw new Error(`prompt 超过 ${PLATFORM_PROMPT_MAX} 字`);
  const parsed = parsePlatformPrompt(value);
  if (parsed.problems.length) throw new Error(`分段结构不合法：${parsed.problems.join('；')}`);
  if (!parsed.segmented) {
    throw new Error(`缺少分层标记：请用 <!-- section: ${PROMPT_SECTIONS.join(' --> / <!-- section: ')} --> 围出三层`);
  }
  const dir = platformDir(root, id);
  ensurePlatformFactory({ root, id });
  backup(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'prompt.md');
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, value.endsWith('\n') ? value : `${value}\n`, 'utf8');
  fs.renameSync(temp, file);
  return readPlatformPrompt({ root, id });
}

export function restorePlatformPrompt({ root = PLATFORMS_ROOT, id } = {}) {
  const dir = platformDir(root, id);
  const factoryFile = path.join(dir, 'prompt.default.md');
  if (!fs.existsSync(factoryFile)) throw new Error('没有出厂副本可还原');
  const factoryText = fs.readFileSync(factoryFile, 'utf8');
  return writePlatformPrompt({ root, id, text: factoryText });
}

/** 渲染占位符，给注入块用。 */
export function renderPlatformText(text, vars) {
  return renderPlatformPrompt(String(text ?? ''), vars);
}
