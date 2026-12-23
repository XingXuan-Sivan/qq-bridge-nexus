// 用户侧平台注册表：profiles/platforms/<id>/ 是唯一源。
// 平台只提供接口与必要的公共配置；具体行为档案、话术与工具清单都放在平台目录里。
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { normalizePromptVars } from '../runtime/prompt-compose.mjs';
import { normalizePricingPolicy } from '../pricing/policy.mjs';
import { KERNEL_SHAPES } from '../session/key.mjs';
import {
  DEFAULT_BEHAVIOR, normalizeBehavior, normalizeBehaviorFields, behaviorFieldSpecs, applyBehaviorPatch,
} from '../session/behavior.mjs';
import { schedulingToFlat, resolveSchedulingConfig, DEFAULT_SCHEDULING, SCHEDULING_PRESETS, schedulingPatchFromFlat, schedulingPresetDiff } from '../scheduling/config.mjs';
import { writePlatformStyle } from '../user-side/prompt.mjs';

export { behaviorFieldSpecs };

export const PLATFORM_TOOL_RISKS = ['read', 'write', 'send', 'state', 'exec', 'admin'];

export function platformRootOf(root, id) {
  return path.join(root, id);
}

function readYaml(file) {
  try {
    return YAML.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 目录下的 yml/ya?ml 文件名（去后缀、排序）；目录不存在时给空数组。 */
function listYamlIds(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => /\.ya?ml$/i.test(name))
    .map((name) => name.replace(/\.ya?ml$/i, ''))
    .sort();
}

/** 目录下的子目录名（排序）；目录不存在时给空数组。 */
function listSubdirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function listPlatforms({ root } = {}) {
  if (!root || !fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((id) => fs.existsSync(path.join(root, id, 'platform.yml')))
    .sort()
    .map((id) => {
      const meta = readYaml(path.join(root, id, 'platform.yml')) ?? {};
      const dir = path.join(root, id);
      return {
        id,
        label: String(meta.label ?? meta.name ?? id),
        kind: String(meta.kind ?? 'user-platform'),
        source: path.join('profiles', 'platforms', id),
        // 平台行为：由 platform.yml 的 behavior 段与同级 style.md 承担。
        behavior: Boolean(meta.behavior),
        // 会话类型（`{ type: shape }`）：内核只认形状，类型名由平台声明。
        conversationTypes: meta.conversationTypes ?? null,
        // 机制与风格面：控制台的平台页据此决定画不画「机制与风格」标签与配置表单。
        // 只给布尔，不把文件内容带进列表（内容走各自的读接口）。
        prompt: {
          active: Boolean(meta.prompt?.active),
          hasDefault: Boolean(meta.prompt?.default),
        },
        // 提示词变量（C2b）：此前硬编码在 src/runtime/adapters.mjs 的 builtinAdapters 里。
        // 构建期（产物渲染）与运行期（唤醒提示词）都读这一份，换平台就换一份 vars。
        vars: normalizePromptVars(meta.vars),
        configSchema: meta.configSchema ?? null,
      };
    });
}

/**
 * 平台的动作能力位：`platform.yml` 的 `actions` 段。
 *
 * `supports` 的键是能力位 id（动作声明 `requires` 里写的那个名字），值是给人看的标签；
 * `defaultOff` 是默认关闭的能力位；`reactions` 是这个平台可挂的反应种类。
 * 没声明过的能力位就是没有——动作声明引用它时会在加载期报错，而不是静默跳过。
 */
export function readPlatformActions({ root, id } = {}) {
  const empty = { supports: [], defaultOff: new Set(), flags: new Set(), reactions: [] };
  const file = path.join(root ?? '', String(id ?? '').trim(), 'platform.yml');
  if (!fs.existsSync(file)) return empty;
  const meta = readYaml(file);
  const actions = meta?.actions;
  if (!actions || typeof actions !== 'object' || Array.isArray(actions)) return empty;
  const raw = actions.supports;
  const supports = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const flag = String(item ?? '').trim();
      if (flag) supports.push({ id: flag, label: flag });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [flag, label] of Object.entries(raw)) {
      const id = String(flag ?? '').trim();
      if (id) supports.push({ id, label: String(label ?? id).trim() || id });
    }
  }
  const off = Array.isArray(actions.defaultOff) ? actions.defaultOff.map((item) => String(item ?? '').trim()) : [];
  const reactions = Array.isArray(actions.reactions) ? actions.reactions.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
  return {
    supports,
    defaultOff: new Set(off.filter(Boolean)),
    flags: new Set(supports.map((item) => item.id)),
    reactions
  };
}

/** 用户侧平台必备的能力位：缺了它，入站消息进不了统一管线，动作层也会少一组工具。 */
export const REQUIRED_USER_CAPABILITIES = Object.freeze([{ id: 'inbox', label: '收消息' }]);

/** 已改名的能力位：留着只为了在启动日志里点名，不提供任何兼容。 */
const RETIRED_CAPABILITIES = Object.freeze({ inboxSnapshot: 'inbox' });

/**
 * 能力位自检：返回给人看的诊断，不做任何补救。
 *
 * 入参是 `readPlatformActions()` 的结果，判定纯函数——启动期与测试读同一份声明。
 * 诊断只报不拦：缺 `inbox` 的平台仍能启动，但收不到消息这件事必须在日志里说出来。
 */
export function capabilityIssues({ flags } = {}) {
  const declared = flags instanceof Set ? flags : new Set();
  const issues = [];
  for (const [retired, replacement] of Object.entries(RETIRED_CAPABILITIES)) {
    if (declared.has(retired)) issues.push(`能力位 ${retired} 已改名为 ${replacement}，旧名不再生效`);
  }
  for (const required of REQUIRED_USER_CAPABILITIES) {
    if (!declared.has(required.id)) issues.push(`缺少必备能力位 ${required.id}（${required.label}）：入站消息不会进入统一管线`);
  }
  return issues;
}

/**
 * 平台声明的会话类型：`{ type: shape }`。
 *
 * 内核不认识平台类型名（`group` / `private` / `channel` 都是平台自己的说法），
 * 只认右边声明的形状；缺省或写错一律抛错——类型表是解析会话标识的前提，不能猜。
 */
export function readPlatformConversationTypes({ root, id } = {}) {
  const platformId = String(id ?? '').trim();
  const file = path.join(root ?? '', platformId, 'platform.yml');
  if (!platformId || !fs.existsSync(file)) throw new Error(`平台声明缺失或无法解析：${file}`);
  const meta = readYaml(file);
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error(`平台声明缺失或无法解析：${file}`);
  }
  const raw = meta.conversationTypes;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`平台「${platformId}」没有声明 conversationTypes：${file}`);
  }
  const shapes = new Set(KERNEL_SHAPES);
  const out = {};
  for (const [type, shape] of Object.entries(raw)) {
    const t = String(type ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,23}$/.test(t)) throw new Error(`平台「${platformId}」的会话类型名不合法：「${type}」`);
    const s = String(shape ?? '').trim().toLowerCase();
    if (!shapes.has(s)) {
      throw new Error(`平台「${platformId}」的会话类型「${t}」形状不合法：「${shape}」（可选 group / direct / temp）`);
    }
    out[t] = s;
  }
  if (Object.keys(out).length === 0) throw new Error(`平台「${platformId}」的 conversationTypes 为空`);
  return out;
}

/**
 * 平台声明的消息段形状：`segments.at = { type, idKey }`。
 *
 * 内核只负责把「@某人」这件事说出来，段的名字与装 id 的字段是平台的事；
 * 没声明就按内核约定的 `{ type: 'at', idKey: 'id' }` 走。
 */
export function readPlatformSegments({ root, id } = {}) {
  const platformId = String(id ?? '').trim();
  const file = path.join(root ?? '', platformId, 'platform.yml');
  if (!platformId || !fs.existsSync(file)) return { at: { type: 'at', idKey: 'id' } };
  const meta = readYaml(file) ?? {};
  const raw = meta.segments?.at;
  const type = String(raw?.type ?? 'at').trim() || 'at';
  const idKey = String(raw?.idKey ?? 'id').trim() || 'id';
  return { at: { type, idKey } };
}

// 平台行为的上一份有效值（按平台 id）：热读失败时沿用，避免「改坏一个字把群聊静音」。
const BEHAVIOR_LAST_GOOD = new Map();

// 读盘结果的缓存（按「根目录 + 平台 id」）：键是三个文件的 `mtime:size`，任何一个变了就重读。
// 行为配置会被每个出站、每次表情调用读到，没有这层缓存就是每条消息解析两遍 YAML 与 markdown。
const BEHAVIOR_READ_CACHE = new Map();

function fileStamp(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '-';
  }
}

/** 提示词文件里的 `<!-- section: … -->` 分隔行只是编辑器的分段标记，不进正文。 */
function stripSectionMarkers(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !/^<!--\s*\/?\s*section:.*-->\s*$/.test(line.trim()))
    .join('\n')
    .trim();
}

/** 平台声明的语感提示词文件名；没写就按平台的默认约定取 style.md。 */
function promptFileOf(raw) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.active === 'string' && raw.active.trim()) {
    return raw.active.trim();
  }
  return 'style.md';
}

/**
 * 平台默认行为：`platform.yml` 的 `behavior:` 段 + 同级语感提示词文件。
 *
 * 每次调用读盘（改完下一轮生效）；校验失败沿用上一份有效值并回报 problems，
 * 只有从未成功加载过才退回内核 `DEFAULT_BEHAVIOR`。没有 `behavior` 段不算故障：
 * 新装平台就是「只用内核兜底」。
 */
export function readPlatformBehavior({ root, id } = {}) {
  const platformId = String(id ?? '').trim();
  if (!platformId) return { behavior: DEFAULT_BEHAVIOR, prompt: '', factory: '', fields: [], problems: ['平台 id 为空'] };
  const warn = (message) => console.warn(`⚠️ 平台行为读取失败 ${platformId}：${message}（沿用上一份有效值）`);
  const fallback = () => {
    const last = BEHAVIOR_LAST_GOOD.get(platformId);
    if (last) return { ...last, problems: last.problems.slice(), fields: last.fields ?? [] };
    return { behavior: DEFAULT_BEHAVIOR, prompt: '', factory: '', fields: [], problems: [] };
  };
  const file = path.join(root ?? '', platformId, 'platform.yml');
  const cacheKey = `${root ?? ''}|${platformId}`;
  const cached = BEHAVIOR_READ_CACHE.get(cacheKey);
  if (
    cached
    && cached.stamp === fileStamp(file)
    && cached.styleStamp === fileStamp(cached.stylePath)
    && cached.factoryStamp === fileStamp(cached.factoryPath)
  ) {
    return { ...cached.result, problems: cached.result.problems.slice() };
  }
  try {
    if (!fs.existsSync(file)) throw new Error(`平台声明缺失或无法解析：${file}`);
    const meta = readYaml(file);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw new Error(`平台声明缺失或无法解析：${file}`);
    }
    // 平台自定义字段：声明坏了只记问题、按「没有自定义字段」继续跑，
    // 不让一处声明错误把整个平台的语感配置清零。
    const problems = [];
    let fields = [];
    if (meta.behaviorFields !== undefined && meta.behaviorFields !== null) {
      try {
        fields = normalizeBehaviorFields(meta.behaviorFields, { source: `平台「${platformId}」的 behaviorFields` });
      } catch (error) {
        problems.push(error?.message ?? String(error));
      }
    }
    const raw = meta.behavior;
    if (raw === undefined || raw === null) {
      return { behavior: DEFAULT_BEHAVIOR, prompt: '', factory: '', fields, problems };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`平台「${platformId}」的 behavior 必须是对象：${file}`);
    }
    const { prompt: promptRef, ...groups } = raw;
    const behavior = normalizeBehavior(groups, {
      source: `平台「${platformId}」的 behavior`,
      fields,
    });
    const styleName = promptFileOf(promptRef);
    const stylePath = path.join(root ?? '', platformId, styleName);
    const factoryPath = path.join(root ?? '', platformId, styleName.replace(/\.md$/, '.default.md'));
    let text = '';
    let factory = '';
    if (fs.existsSync(stylePath)) {
      text = stripSectionMarkers(fs.readFileSync(stylePath, 'utf8'));
    } else {
      problems.push(`语感提示词（style）文件缺失：${stylePath}`);
    }
    if (fs.existsSync(factoryPath)) factory = stripSectionMarkers(fs.readFileSync(factoryPath, 'utf8'));
    const result = { behavior, prompt: text, factory, fields, problems };
    BEHAVIOR_LAST_GOOD.set(platformId, result);
    BEHAVIOR_READ_CACHE.set(cacheKey, {
      stamp: fileStamp(file),
      stylePath,
      styleStamp: fileStamp(stylePath),
      factoryPath,
      factoryStamp: fileStamp(factoryPath),
      result,
    });
    return result;
  } catch (error) {
    warn(error?.message ?? String(error));
    const last = fallback();
    last.problems.push(error?.message ?? String(error));
    return last;
  }
}

// 调度配置的上一份有效值（按平台 id）：解析失败时沿用，避免「改坏一个字把群聊静音」。
const SCHEDULING_LAST_GOOD = new Map();
const SCHEDULING_READ_CACHE = new Map();

/**
 * 平台调度配置：`platform.yml` 的 `scheduling:` 段 → 两档预设之一。
 *
 * 没写 `preset` 时按能力派生（R1）：平台声明了 `risk: send` 的工具才用仿真二代
 * （模型调发送工具开口）；只能直发文本的平台退回一代。显式写了就按显式值。
 *
 * 解析失败沿用上一份有效值；从未成功过则退回内核默认（`social-v2`）。
 */
/** 平台声明的能力位：没写就不限制，写了就按写的来。 */
export function capabilityAllows(capabilities, name) {
  const list = Array.isArray(capabilities) ? capabilities : [];
  if (!list.length) return true;
  return list.includes(String(name));
}

export function readPlatformScheduling({ root, id } = {}) {
  const platformId = String(id ?? '').trim();
  // 缓存与「上一份有效值」都按 目录+平台 记：同一个 id 在不同 profiles 下是两份档案。
  const slot = `${path.resolve(root ?? '')}|${platformId}`;
  const fallback = () => {
    const last = SCHEDULING_LAST_GOOD.get(slot);
    if (last) return { ...last, problems: [...last.problems] };
    return { config: DEFAULT_SCHEDULING, preset: 'social-v2', problems: [] };
  };
  if (!platformId) return { ...fallback(), problems: ['平台 id 为空'] };
  const file = path.join(root ?? '', platformId, 'platform.yml');
  const toolsFile = path.join(root ?? '', platformId, 'tools.yml');
  const stamp = `${fileStamp(file)}|${fileStamp(toolsFile)}`;
  const cached = SCHEDULING_READ_CACHE.get(slot);
  if (cached && cached.stamp === stamp) return { ...cached.result, problems: [...cached.result.problems] };
  try {
    const meta = readYaml(file);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error(`平台声明缺失或无法解析：${file}`);
    const raw = meta.scheduling ?? {};
    // 平台可以自己声明能力（可选）：`capabilities: [quote, sticker, typing, send]`。
    // 没声明就看工具表；两处都没有 send 就按「只能用文本直发」处理（R1）。
    const declared = Array.isArray(meta.capabilities)
      ? meta.capabilities.map((item) => String(item ?? '').trim().toLowerCase()).filter(Boolean)
      : [];
    // 平台声明的事件（可选）：只有声明了 `poke` 的平台才会在行为页出现「被拍一拍」。
    const events = Array.isArray(meta.events)
      ? meta.events.map((item) => String(item ?? '').trim().toLowerCase()).filter(Boolean)
      : [];
    // 工具表里标了 `risk: send` 的工具同样算声明了发送能力：两处都没有才按「只能文本直发」降级（R1）。
    const toolRisks = (() => {
      const doc = readYaml(toolsFile);
      const list = Array.isArray(doc?.tools) ? doc.tools : [];
      return list.map((item) => String(item?.risk ?? '').trim().toLowerCase()).filter(Boolean);
    })();
    const canSend = declared.includes('send') || toolRisks.includes('send');
    // 档案里显式写的 preset 优先（config 侧保证），这里只给「没写时」的建议值。
    const result = resolveSchedulingConfig(raw, { preset: canSend ? undefined : 'social-v1', source: `平台「${platformId}」的 scheduling` });
    result.capabilities = declared;
    result.events = events;
    SCHEDULING_LAST_GOOD.set(slot, result);
    SCHEDULING_READ_CACHE.set(slot, { stamp, result });
    return { ...result, capabilities: [...declared], events: [...events], problems: [...result.problems] };
  } catch (error) {
    console.warn(`⚠️ 平台调度配置读取失败 ${platformId}：${error?.message ?? error}（沿用上一份有效值）`);
    const last = fallback();
    last.problems.push(error?.message ?? String(error));
    return last;
  }
}

/** 平台行为写盘：behavior 段写 platform.yml，语感提示词写同级 .md 文件。 */
function yamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const text = String(value ?? '');
  if (text === '') return "''";
  if (/^[A-Za-z0-9_.-]+$/.test(text) && !/^(true|false|null|yes|no|on|off)$/i.test(text)) return text;
  return JSON.stringify(text);
}

function yamlBlock(value, indent) {
  const pad = ' '.repeat(indent);
  const lines = [];
  for (const [key, item] of Object.entries(value ?? {})) {
    if (Array.isArray(item)) {
      lines.push(`${pad}${key}: [${item.map((entry) => yamlScalar(entry)).join(', ')}]`);
    } else if (item && typeof item === 'object') {
      lines.push(`${pad}${key}:`);
      lines.push(...yamlBlock(item, indent + 2));
    } else {
      lines.push(`${pad}${key}: ${yamlScalar(item)}`);
    }
  }
  return lines;
}

/** 先写临时文件再改名：中途失败不会留下半个文件。 */
function writeFileAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}

export function writePlatformBehavior({ root = PLATFORMS_ROOT, id, patch, prompt } = {}) {
  const platformId = String(id ?? '').trim();
  if (!platformId) throw new Error('平台 id 为空');
  const dir = path.join(root, platformId);
  const file = path.join(dir, 'platform.yml');
  if (!fs.existsSync(file)) throw new Error(`平台声明缺失：${file}`);
  const meta = readYaml(file) ?? {};
  // 增量合并：调用方只提交改动过的字段，没提交的保持盘上的值。
  const current = readPlatformBehavior({ root, id: platformId });
  const normalized = applyBehaviorPatch(current.behavior, patch ?? {}, { fields: current.fields ?? [] });
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => /^behavior:\s*$/.test(line));
  if (start < 0) throw new Error(`平台「${platformId}」的 platform.yml 没有 behavior 段：${file}`);
  let end = start + 1;
  while (end < lines.length && !/^[A-Za-z_][\w-]*:/.test(lines[end])) end += 1;
  const promptName = promptFileOf(meta.behavior?.prompt);
  // prompt 是文件引用，不是行为字段：行为字段单独落，避免与 prompt 键重复。
  const { prompt: _prompt, ...groups } = normalized;
  const block = [
    'behavior:',
    `  prompt: ${yamlScalar(promptName)}`,
    ...yamlBlock(groups, 2),
  ];
  const next = [...lines.slice(0, start), ...block, ...lines.slice(end)];
  writeFileAtomic(file, next.join('\n'));
  // 没提交 prompt 就不碰提示词文件：保存行为不该顺带改写语感层。
  let contract = null;
  if (prompt !== undefined) {
    const saved = writePlatformStyle({ root, id: platformId, text: String(prompt), file: promptName });
    contract = saved.contract;
  }
  const read = readPlatformBehavior({ root, id: platformId });
  return contract ? { ...read, contract } : read;
}

/** 语感提示词还原成出厂文件（style.default.md）；行为字段不动。 */
export function restorePlatformBehavior({ root = PLATFORMS_ROOT, id } = {}) {
  const platformId = String(id ?? '').trim();
  const dir = path.join(root, platformId);
  const file = path.join(dir, 'platform.yml');
  const meta = readYaml(file) ?? {};
  const promptName = promptFileOf(meta.behavior?.prompt);
  const factory = path.join(dir, promptName.replace(/\.md$/, '.default.md'));
  if (!fs.existsSync(factory)) throw new Error(`没有出厂提示词文件：${factory}`);
  writeFileAtomic(path.join(dir, promptName), fs.readFileSync(factory, 'utf8'));
  return readPlatformBehavior({ root, id: platformId });
}

/**
 * 平台调度写盘：`scheduling:` 段整块重写（档位 + 与档位的差异）。
 *
 * 写盘形状由 `resolveSchedulingConfig` 校验后的配置反推：档位写 `preset`，其余只落
 * 与预设不同的键——档案里既看得出用的是哪档，也看得出改了什么。未知键、类型不对、
 * 越界都由同一套校验说清楚；越界项按边界生效，`problems` 随返回值带出。
 */
export function writePlatformScheduling({ root = PLATFORMS_ROOT, id, preset, values } = {}) {
  const platformId = String(id ?? '').trim();
  if (!platformId) throw new Error('平台 id 为空');
  const file = path.join(root, platformId, 'platform.yml');
  if (!fs.existsSync(file)) throw new Error(`平台声明缺失：${file}`);
  const current = readPlatformScheduling({ root, id: platformId });
  const base = SCHEDULING_PRESETS.includes(String(preset ?? '')) ? String(preset) : current.preset;
  const patch = schedulingPatchFromFlat(values ?? {});
  const source = `平台「${platformId}」的 scheduling`;
  const resolved = resolveSchedulingConfig({ preset: base, ...patch }, { preset: base, source });
  const diff = schedulingPresetDiff(resolved.config, base);
  const block = ['scheduling:', `  preset: ${yamlScalar(base)}`, ...yamlBlock(diff, 2)];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => /^scheduling:\s*$/.test(line));
  let next;
  if (start < 0) {
    // 没有 scheduling 段就插在 behavior 之前；两个段都没有时追加到末尾。
    const anchor = lines.findIndex((line) => /^behavior:\s*$/.test(line));
    const at = anchor >= 0 ? anchor : lines.length;
    next = [...lines.slice(0, at), ...block, '', ...lines.slice(at)];
  } else {
    let end = start + 1;
    while (end < lines.length && !/^[A-Za-z_][\w-]*:/.test(lines[end])) end += 1;
    next = [...lines.slice(0, start), ...block, ...lines.slice(end)];
  }
  writeFileAtomic(file, next.join('\n'));
  return readPlatformScheduling({ root, id: platformId });
}

// 迁移前解析每一份档案，配置文件最后写入。中断后可用原始设置重新执行。
export function migrateMessageInjection({ root, configFile }) {
  if (!fs.existsSync(configFile)) return;
  const original = fs.readFileSync(configFile, 'utf8');
  const file = JSON.parse(original.replace(/^\uFEFF/, ''));
  const context = file?.socialV2?.context;
  if (!context) return;
  const keys = Object.keys(DEFAULT_SCHEDULING.messageInjection).filter(k => Object.hasOwn(context, k));
  if (!keys.length) return;
  const values = Object.fromEntries(keys.map(k => [k, context[k]]));
  const plans = listPlatforms({ root }).map(({ id }) => {
    const target = path.join(root, id, 'platform.yml');
    const before = fs.readFileSync(target, 'utf8');
    const raw = YAML.parse(before)?.scheduling ?? {};
    const { config, preset, problems } = resolveSchedulingConfig({
      preset: readPlatformScheduling({ root, id }).preset, ...raw, messageInjection: { ...values, ...raw.messageInjection },
    });
    if (problems.length) throw new Error(problems.join(' / '));
    return { id, target, before, config, preset };
  });
  if (!plans.length) throw new Error('消息注入迁移找不到用户平台');
  const changed = [];
  try {
    for (const plan of plans) {
      if (fs.readFileSync(plan.target, 'utf8') !== plan.before) throw new Error('平台档案发生变更');
      const result = writePlatformScheduling({ root, id: plan.id, preset: plan.preset, values: schedulingToFlat(plan.config) });
      changed.push(plan);
      if (result.problems.length || JSON.stringify(result.config.messageInjection) !== JSON.stringify(plan.config.messageInjection)) {
        throw new Error('平台消息注入校验未通过 ' + plan.id);
      }
    }
    if (fs.readFileSync(configFile, 'utf8') !== original) throw new Error('全局配置发生变更');
    for (const key of keys) delete context[key];
    writeFileAtomic(configFile, JSON.stringify(file, null, 2) + '\n');
  } catch (error) {
    for (const plan of changed.reverse()) writeFileAtomic(plan.target, plan.before);
    throw error;
  }
}

export function loadPlatform({ root, id } = {}) {  const list = listPlatforms({ root });
  const meta = list.find((item) => item.id === id);
  if (!meta) return null;
  return { ...meta, actions: readPlatformActions({ root, id }) };
}

/**
 * 模型目录的规范化：平台作者写的**只读元数据**（有哪些模型、怎么计费、能压到多少）。
 *
 * 它与 `configSchema` 是两套语义 —— 后者校验用户可写的平台选项（`vetPlatformConfig`），
 * 前者不进任何校验器：作者写错目录只该让界面少显示一项，不该让用户配置变成「非法」。
 * 全部字段可缺省；整段不声明时返回 `null`，界面按无该能力降级，不阻塞聊天。
 */
function normalizeModelCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .map((item) => {
      const id = String(item?.id ?? item?.model ?? '').trim();
      if (!id) return null;
      const given = item?.pricing && typeof item.pricing === 'object' ? item.pricing : {};
      const pricing = {
        cacheHit: num(given.cacheHit),
        cacheMiss: num(given.cacheMiss),
        cacheWrite: num(given.cacheWrite),
        output: num(given.output),
      };
      // 模型级口径：只写要偏离平台声明的那几项，没写就回落平台（含「显式空窗口 = 全天同价」）。
      const policy = normalizePricingPolicy(item?.pricingPolicy);
      return {
        id,
        label: String(item?.label ?? id).trim() || id,
        contextWindow: num(item?.contextWindow),
        // 四个桶一个都没写 = 不报单价，界面显示「未声明」而不是拿兜底价猜。
        pricing: Object.values(pricing).some((rate) => rate !== null) ? pricing : null,
        pricingPolicy: Object.keys(policy).length ? policy : null,
      };
    })
    .filter(Boolean);
  const efforts = (Array.isArray(raw.efforts) ? raw.efforts : [])
    .map((item) => {
      const id = String(item?.id ?? '').trim();
      return id ? { id, label: String(item?.label ?? id).trim() || id } : null;
    })
    .filter(Boolean);
  const approxTokens = num(raw.compact?.approxTokens);
  const catalog = {
    models,
    pricingPolicy: normalizePricingPolicy(raw.pricingPolicy),
    efforts,
    effortFallback: (Array.isArray(raw.effortFallback) ? raw.effortFallback : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean),
    compact: approxTokens > 0 ? { approxTokens: Math.round(approxTokens) } : null,
  };
  // 既没模型也没档位 = 平台什么都没声明，按「没有目录」处理，不含部分空壳。
  return models.length || efforts.length ? catalog : null;
}

/**
 * Agent 平台声明目录：profiles/agent-platforms/<id>/ 是唯一源。
 *
 * 与 listPlatforms 同一个理由：控制台要能列出「配置面声明了哪些 Agent 平台」，
 * 包括那些**还没装配进内核**的目录（它们的 `runtime.mjs` 可能不存在，或尚未写进
 * src/agent-side/builtin.mjs）。这类目录在统一注册表里报 `profile_only`，
 * 而不是凭空消失。
 *
 * 平台目录里装两样与执行体强相关的东西：`tools.yml`（本执行体提供哪些模块、各承担哪个
 * 效果）与可选的 `adapters/render.yml`（单预设的行表）。插件名、行序与人格文案只在前者，
 * 不在这里解析。
 */
export function listAgentPlatformDirs({ root } = {}) {
  if (!root || !fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((id) => fs.existsSync(path.join(root, id, 'agent-platform.yml')))
    .sort()
    .map((id) => {
      const dir = path.join(root, id);
      const meta = readYaml(path.join(dir, 'agent-platform.yml')) ?? {};
      return {
        id,
        label: String(meta.label ?? meta.name ?? id),
        source: path.join('profiles', 'agent-platforms', id),
        hasRuntime: fs.existsSync(path.join(dir, 'adapters', 'runtime.mjs')),
        hasRender: fs.existsSync(path.join(dir, 'render.yml')),
        modelCatalog: normalizeModelCatalog(meta.modelCatalog),
        configSchema: meta.configSchema ?? null,
      };
    });
}

/**
 * Agent 侧工具声明：`profiles/agent-platforms/<id>/tools.yml` 的 `modules`。
 *
 * 每个模块声明自己承担哪些**效果**（`fs.read` / `shell.exec` …），会话与权限都不改写这份声明；
 * 控制台的 Agent 工具表与构建期的渲染层都读这一份。目录缺失或没写 `modules` 时给空数组 ——
 * 空的执行体不是错误，它的工具面就是空的。
 */
export function readAgentPlatformTools({ root, id } = {}) {
  if (!root || !id) return [];
  const file = path.join(root, String(id), 'tools.yml');
  if (!fs.existsSync(file)) return [];
  const data = readYaml(file) ?? {};
  const modules = Array.isArray(data.modules) ? data.modules : [];
  return modules
    .map((module) => ({
      id: String(module.id ?? ''),
      label: String(module.label ?? ''),
      desc: String(module.desc ?? ''),
      risk: String(module.risk ?? 'read'),
      effects: (Array.isArray(module.effects) ? module.effects : []).map(String).filter(Boolean),
    }))
    .filter((module) => module.id && PLATFORM_TOOL_RISKS.includes(module.risk));
}

/**
 * Agent 侧工具面：`profiles/agent-platforms/<id>/agent-platform.yml` 的 `toolSurface`。
 *
 * `mcp` 表示这套执行体会加载桥接注册的 MCP 服务，动作清单因此可以只给「组 + 一句说明」，
 * op 名由工具的 schema 自己说。缺省 `none`：对端拿不到工具面，清单必须把 op 名一起列出来。
 */
export const AGENT_TOOL_SURFACES = Object.freeze(['mcp', 'none']);

export function readAgentPlatformSurface({ root, id } = {}) {
  if (!root || !id) return 'none';
  const file = path.join(root, String(id), 'agent-platform.yml');
  if (!fs.existsSync(file)) return 'none';
  const raw = String((readYaml(file) ?? {}).toolSurface ?? '').trim();
  return AGENT_TOOL_SURFACES.includes(raw) ? raw : 'none';
}
