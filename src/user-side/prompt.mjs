// 平台机制说明：平台侧的事实来源，位于 profiles/platforms/<platform>/mechanics.md。
//
// 这里只放「换个平台就作废」的事实：场景长什么样、怎么认人、内容有哪些形态、平台上
// 有什么限制。「怎么调工具」归核心，语感与策略归同目录的 style.md。
//
// 文件格式：顶层两个投递层，层内用语义标签分节。
//
//   <resident>
//   <platform-shape>…</platform-shape>
//   …
//   </resident>
//   <ondemand>
//   <rare-shapes>…</rare-shapes>
//   </ondemand>
//
// resident 每轮都投；ondemand 留在磁盘上，模型用 admin（op=get_prompt）(section=ondemand) 现取。
// 语义标签是唯一的读取依据，那种方括号标题之类的装饰不再被任何代码读取。
import fs from 'node:fs';
import path from 'node:path';
import { PLATFORMS_ROOT, REPO_ROOT } from '../profiles/paths.mjs';
import { renderPlatformPrompt } from '../runtime/prompt-compose.mjs';
import { DELIVERY_TAGS } from '../runtime/prompt-vocab.mjs';
import { collectTags, innerSource, parseMarkup } from '../runtime/prompt-markup.mjs';
import { checkContract, mergeContract, contractSkeleton } from '../runtime/prompt-contract.mjs';

export const PLATFORM_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const PLATFORM_PROMPT_MAX = 40000;
/** 当前只认这一版格式；读到别的值说明文件是旧口径，必须报错而不是降级。 */
export const PLATFORM_PROMPT_FORMAT = 2;

/**
 * 两层投递（按「多久用一次」切，注释不会到达模型）：
 *
 * - `<resident>`：每轮都投，放每次都成立的事实；
 * - `<ondemand>`：不主动投，低频形态的散文，靠工具现取。
 *
 * 顺序固定为 resident → ondemand：`full` 就是按这个顺序拼回全文，读起来与分段一致。
 */
export const PROMPT_SECTIONS = Object.freeze([...DELIVERY_TAGS]);
/** `section` 参数的合法取值：两层 + `full`。 */
export const PROMPT_SECTION_VALUES = Object.freeze(['full', ...PROMPT_SECTIONS]);
/** 进唤醒提示的层；其余层只在被点名取用时下发。 */
export const DELIVERED_PROMPT_SECTIONS = Object.freeze(['resident']);

export const MECHANICS_FILE = 'mechanics.md';
export const MECHANICS_DEFAULT_FILE = 'mechanics.default.md';
export const STYLE_FILE = 'style.md';
export const STYLE_DEFAULT_FILE = 'style.default.md';

/** 语法坏的写口错误：HTTP 层据此回 400，并带上行号与错误码。 */
export class PlatformPromptSyntaxError extends Error {
  constructor(message, { line = 0, code = '' } = {}) {
    super(message);
    this.name = 'PlatformPromptSyntaxError';
    this.line = line;
    this.code = code;
  }
}

function readPromptSource(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
}

/** 旧口径（HTML 注释分层）独立识别，好在写口直接拒掉。 */
const LEGACY_MARKER_RE = /<!--\s*\/?section\b[^>]*-->/;
const LEGACY_OPEN_RE = /<!--\s*section\s*:\s*([a-z][a-z0-9-]*)\s*-->/;

function sectionText(source, node) {
  return innerSource(source, node).trim();
}

/**
 * 解析平台提示词。
 *
 * `format` 只看文件自己：有顶层 `<resident>` / `<ondemand>` 就是 2；有 `<!-- section: -->`
 * 就是 1；都没有是 0。读口拿到非 2 一律报错——旧格式不是「尽量兼容」，而是「必须改」。
 */
export function parsePlatformPrompt(raw) {
  const source = readPromptSource(raw);
  const hasTagLayer = /<resident\s*>/.test(source) || /<ondemand\s*>/.test(source);
  const hasLegacyLayer = LEGACY_MARKER_RE.test(source);
  const format = hasTagLayer ? 2 : hasLegacyLayer ? 1 : 0;

  if (format === 1) {
    const at = source.split('\n').findIndex((line) => LEGACY_OPEN_RE.test(line)) + 1;
    return {
      format,
      sections: { resident: '', ondemand: '' },
      tags: { resident: [], ondemand: [] },
      segmented: false,
      problems: [{
        code: 'legacy-format',
        line: at,
        message: `第 ${at} 行：<!-- section: --> 已停用，请改用 <resident> / <ondemand>`,
      }],
    };
  }

  const parsed = parseMarkup(source, { kind: 'asset' });
  const sections = {};
  const tags = {};
  for (const name of PROMPT_SECTIONS) {
    const node = parsed.nodes.find((item) => item.tag === name);
    sections[name] = node ? sectionText(source, node) : '';
    tags[name] = node ? collectTags(node.children) : [];
  }
  const problems = parsed.errors
    .filter((error) => error.code !== 'self-closing')
    .map((error) => ({ code: error.code, line: error.line, message: error.message }));
  if (format === 0) {
    problems.push({
      code: 'missing-layers',
      line: 1,
      message: '第 1 行：缺少投递层，请用 <resident> / <ondemand> 围出两层',
    });
  } else if (!sections.resident) {
    problems.push({ code: 'empty-resident', line: 1, message: '<resident> 层是空的' });
  }
  return { format, sections, tags, segmented: format === 2 && !problems.length, problems };
}

/** 某一层的原文；`full` 按 resident → ondemand 拼回全文。 */
export function promptSectionText(prompt, section = 'full') {
  const name = String(section ?? 'full').trim() || 'full';
  if (!PROMPT_SECTION_VALUES.includes(name)) {
    throw new Error(`section 只能是 ${PROMPT_SECTION_VALUES.join(' / ')}，收到 ${name}`);
  }
  const sections = prompt?.sections ?? {};
  const list = name === 'full' ? PROMPT_SECTIONS : [name];
  return list.map((item) => sections[item] ?? '').filter(Boolean).join('\n\n');
}

/** 进唤醒提示的那一份正文：只有 resident（ondemand 从不进）。 */
export function deliveredMechanicsText(prompt) {
  const sections = prompt?.sections ?? {};
  return DELIVERED_PROMPT_SECTIONS.map((name) => sections[name] ?? '').filter(Boolean).join('\n\n');
}

function platformDir(root, id) {
  const value = String(id ?? '').trim();
  if (!PLATFORM_ID_RE.test(value)) throw new Error(`平台 id 不合法：${value || '(空)'}`);
  return path.join(root, value);
}

/** 平台 yml 里的 `prompt` 段；坏值直接抛，不做默认值兜底。 */
export function readPlatformPromptSpec({ root = PLATFORMS_ROOT, id } = {}) {
  const file = path.join(platformDir(root, id), 'platform.yml');
  if (!fs.existsSync(file)) return { format: PLATFORM_PROMPT_FORMAT, contract: mergeContract() };
  const text = fs.readFileSync(file, 'utf8');
  const match = /^prompt:\s*$/m.test(text) ? text.slice(text.search(/^prompt:/m)) : '';
  const promptBlock = match ? match.split(/^(?=\S)/m)[0] : '';
  const formatLine = /^\s+format:\s*(\S+)\s*$/m.exec(promptBlock);
  if (!formatLine) {
    throw new Error(`platform.yml 缺少 prompt.format：请写 format: ${PLATFORM_PROMPT_FORMAT}`);
  }
  const format = Number(formatLine[1]);
  if (format !== PLATFORM_PROMPT_FORMAT) {
    throw new Error(`prompt.format 只能是 ${PLATFORM_PROMPT_FORMAT}，收到 ${formatLine[1]}；旧格式请按新写法改写`);
  }
  const contractLine = /^\s+contract:\s*$/m.test(promptBlock);
  if (!contractLine) return { format, contract: mergeContract() };
  return { format, contract: mergeContract(readContractBlock(text)) };
}

/**
 * 只从 yml 里抠 `prompt.contract` 这段，按缩进解析「kind → 键值」。
 *
 * 这里刻意不引 YAML 库：contract 的形态固定（两层标量 + 两个数组 + 一个整数），
 * 手写 20 行比多一条依赖更容易复查；写错的行直接报错，不猜。
 */
function readContractBlock(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^\s{2}contract:\s*$/.test(line));
  if (start < 0) return {};
  let indent = 0;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const lead = line.length - line.trimStart().length;
    if (lead <= 2) break;
    indent = lead;
    break;
  }
  if (!indent) return {};
  const declared = {};
  let kind = null;
  let key = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lead = line.length - line.trimStart().length;
    if (lead <= 2) break;
    const body = line.trim();
    if (lead === indent) {
      const hit = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(body);
      if (!hit) throw new Error(`platform.yml 的 prompt.contract 第 ${i + 1} 行读不懂：${body}`);
      kind = hit[1];
      declared[kind] = declared[kind] ?? {};
      key = null;
      continue;
    }
    if (!kind) throw new Error(`platform.yml 的 prompt.contract 第 ${i + 1} 行不属于任何一类：${body}`);
    const hit = /^([a-zA-Z][a-zA-Z0-9]*):\s*(.*)$/.exec(body);
    if (!hit) throw new Error(`platform.yml 的 prompt.contract 第 ${i + 1} 行读不懂：${body}`);
    const [, name, rawValue] = hit;
    if (name === 'required' || name === 'recommended') {
      declared[kind][name] = parseInlineList(rawValue);
      key = name;
      continue;
    }
    if (name === 'maxChars') {
      const value = Number(rawValue);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`platform.yml 的 prompt.contract.${kind}.maxChars 必须是正整数，收到 ${rawValue}`);
      }
      declared[kind][name] = value;
      key = null;
      continue;
    }
    throw new Error(`platform.yml 的 prompt.contract.${kind} 不认识的键：${name}`);
  }
  void key;
  return declared;
}

function parseInlineList(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return [];
  if (value.startsWith('[') && value.endsWith(']')) {
    return value.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  }
  throw new Error(`platform.yml 的 contract 数组要写成 [a, b] 的形式，收到 ${value}`);
}

export function ensurePlatformFactory({ root = PLATFORMS_ROOT, id } = {}) {
  const dir = platformDir(root, id);
  const target = path.join(dir, MECHANICS_DEFAULT_FILE);
  if (fs.existsSync(target)) return false;
  const source = path.join(dir, MECHANICS_FILE);
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(source, target);
  return true;
}

function contractFor(spec, kind) {
  return spec.contract[kind];
}

export function readPlatformPrompt({ root = PLATFORMS_ROOT, id } = {}) {
  const dir = platformDir(root, id);
  const file = path.join(dir, MECHANICS_FILE);
  if (!fs.existsSync(file)) throw new Error(`没有这个平台的机制说明：${id}`);
  ensurePlatformFactory({ root, id });
  const spec = readPlatformPromptSpec({ root, id });
  const text = readPromptSource(fs.readFileSync(file, 'utf8'));
  if (text.length > PLATFORM_PROMPT_MAX) throw new Error(`mechanisms 超过 ${PLATFORM_PROMPT_MAX} 字`);
  const factoryFile = path.join(dir, MECHANICS_DEFAULT_FILE);
  const factoryText = fs.existsSync(factoryFile) ? readPromptSource(fs.readFileSync(factoryFile, 'utf8')) : '';
  const parsed = parsePlatformPrompt(text);
  if (parsed.format !== PLATFORM_PROMPT_FORMAT) {
    throw new Error(`mechanisms 是旧格式（${parsed.problems[0]?.message ?? parsed.format}）`);
  }
  const syntax = parsed.problems.filter((item) => item.code !== 'missing-required');
  if (syntax.length) throw new Error(`mechanisms 结构不合法：${syntax.map((item) => item.message).join('；')}`);
  const contract = contractFor(spec, 'mechanics');
  const checked = checkContract(text, contract);
  return {
    id: String(id),
    platform: String(id),
    format: parsed.format,
    text,
    chars: text.length,
    sections: parsed.sections,
    tags: parsed.tags,
    sectionChars: Object.fromEntries(PROMPT_SECTIONS.map((name) => [name, parsed.sections[name].length])),
    segmented: parsed.segmented,
    contract,
    contractMissing: checked.missing,
    contractUnknown: checked.unknown,
    problems: checked.missing.map((name) => `缺少必须说明的「${name}」`),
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
          contractMissing: prompt.contractMissing,
        };
      } catch (error) {
        return { id, platform: id, chars: 0, isFactory: true, error: String(error?.message ?? error) };
      }
    });
}

/** 备份到 state/platform-backups/<id>/；两处写口共用。 */
function backup(root, id, file) {
  const target = path.join(platformDir(root, id), file);
  if (!fs.existsSync(target)) return;
  const dir = path.join(REPO_ROOT, 'state', 'platform-backups', String(id));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(target, path.join(dir, `${stamp}-${file}`));
}

function writeAtomic(dir, file, value) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, file);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, value.endsWith('\n') ? value : `${value}\n`, 'utf8');
  fs.renameSync(temp, target);
}

/**
 * 写平台资产（mechanisms / style 共用）。
 *
 * 语法错直接拒绝保存（这是文件坏了）；缺必需标签只返回 `contract.missing`，
 * 因为编辑中途本来就会短暂缺标签，硬拦会让人存不了草稿。
 */
function writePlatformAsset({ root, id, file, kind, text }) {
  const value = readPromptSource(text);
  if (value.length > PLATFORM_PROMPT_MAX) throw new Error(`${kind} 超过 ${PLATFORM_PROMPT_MAX} 字`);
  const spec = readPlatformPromptSpec({ root, id });
  const parsed = parsePlatformPrompt(value);
  const syntax = parsed.problems.filter((item) => item.code !== 'missing-required');
  if (syntax.length) {
    const first = syntax[0];
    throw new PlatformPromptSyntaxError(first.message, { line: first.line, code: first.code });
  }
  const contract = contractFor(spec, kind);
  const checked = checkContract(value, contract);
  if (checked.malformed.length) {
    const first = checked.malformed[0];
    throw new PlatformPromptSyntaxError(first.message, { line: first.line, code: first.code });
  }
  backup(root, id, file);
  writeAtomic(platformDir(root, id), file, value);
  return {
    saved: true,
    chars: value.length,
    contract: { missing: checked.missing, unknown: checked.unknown },
  };
}

export function writePlatformPrompt({ root = PLATFORMS_ROOT, id, text } = {}) {
  return writePlatformAsset({ root, id, file: MECHANICS_FILE, kind: 'mechanics', text });
}

export function writePlatformStyle({ root = PLATFORMS_ROOT, id, text, file = STYLE_FILE } = {}) {
  return writePlatformAsset({ root, id, file: String(file ?? STYLE_FILE), kind: 'style', text });
}

/** 缺必需标签时的骨架，控制台「插入骨架」用。 */
export function platformPromptSkeleton({ root = PLATFORMS_ROOT, id, kind = 'mechanics' } = {}) {
  const spec = readPlatformPromptSpec({ root, id });
  return contractSkeleton(contractFor(spec, kind));
}

export function restorePlatformPrompt({ root = PLATFORMS_ROOT, id } = {}) {
  const dir = platformDir(root, id);
  const factoryFile = path.join(dir, MECHANICS_DEFAULT_FILE);
  if (!fs.existsSync(factoryFile)) throw new Error('没有出厂副本可还原');
  const factoryText = fs.readFileSync(factoryFile, 'utf8');
  writePlatformPrompt({ root, id, text: factoryText });
  return readPlatformPrompt({ root, id });
}

const TAG_TOKEN_RE = /<\/?[a-z][^>]*>/g;

/** 渲染占位符：只替换标签之外的文本，避免 `{platform}` 拼出 `<qq>` 这种伪标签。 */
export function renderPlatformText(text, vars) {
  const source = String(text ?? '');
  if (!source) return '';
  let out = '';
  let last = 0;
  TAG_TOKEN_RE.lastIndex = 0;
  for (let match = TAG_TOKEN_RE.exec(source); match; match = TAG_TOKEN_RE.exec(source)) {
    if (match.index > last) out += renderPlatformPrompt(source.slice(last, match.index), vars);
    out += match[0];
    last = match.index + match[0].length;
  }
  return out + renderPlatformPrompt(source.slice(last), vars);
}
