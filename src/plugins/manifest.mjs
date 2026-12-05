// 插件清单校验（docs/design/PLUGIN_SYSTEM_SPEC.md §2）。
//
// 校验分两段：结构（纯 JSON）与文件（要 stat 包内资源）。两段都在这里，
// 因为「清单说文件在哪」与「文件真的在」是同一个契约的两半，分开写会漏。
import fs from 'node:fs';
import path from 'node:path';
import { normalizeConfigSchema } from './config-schema.mjs';
import { TAG_NAME_RE, isPromptTag } from '../runtime/prompt-vocab.mjs';
import { PROMPT_BLOCK_ID_RE, PROMPT_BLOCK_PROFILES, PROMPT_BLOCK_TIMINGS } from './prompt-blocks.mjs';
import { VERSION_RE, parseRange } from './version.mjs';

export const API_VERSION = 2;

// 权限名一律 <域>:<动作>；代码里只认这 15 个字符串，没有别名表。
export const KNOWN_PERMISSIONS = Object.freeze([
  'state:store',
  'http:request',
  'message:send',
  'command:register',
  'inbound:filter',
  'prompt:provide',
  'persona:provide',
  'task:provide',
  'adapter:provide',
  'transport:provide',
  'agent:provide',
  'agent:ask',
  'action:register',
  'console:page',
]);

// 钩子只做「通知与改造」；往提示词里加内容一律走 prompt 段（块 / 修饰 / 覆盖），
// 因为只有那三样能被单独关掉、单独限额、随卸载撤销。`onBeforeWake` 只该返回加工后的
// 记忆文本（插件自己的检索、缓存、超时都在里面），不改变块的结构。
export const KNOWN_HOOKS = Object.freeze(['onInbound', 'onBeforeWake', 'onReplyDecorate', 'onAfterSend', 'onOutbound', 'onShutdown']);

// 插件的提示词声明能写多少字。上限是「一块」的量级，不是整份提示词。
export const PROMPT_BLOCK_MAX_CHARS_LIMIT = 20000;

const TOP_LEVEL_KEYS = ['id', 'name', 'version', 'apiVersion', 'description', 'tags', 'platforms', 'coreVersion', 'files', 'permissions', 'hooks', 'configSchema', 'prompt', 'actions', 'ui'];
const FILE_SLOTS = ['main', 'icon', 'detail', 'console'];
// 动作组/动作名与 `src/actions/registry.mjs` 的约束一致：插件工具在外观与调用方式上
// 与核心工具没有分别，只是来源不同。
const ACTION_GROUP_RE = /^[a-z][a-z0-9_]{1,31}$/;
const ACTION_OP_RE = /^[a-z][a-z0-9_]{1,39}$/;
const ACTION_OPS_MAX = 20;
const ICON_EXTS = ['.svg', '.png', '.jpg', '.jpeg', '.webp'];
const ICON_MAX_BYTES = 32 * 1024;
const DETAIL_EXTS = ['.md', '.markdown'];
const DETAIL_MAX_BYTES = 256 * 1024;
const MENU_GROUPS = ['admin', 'chat', 'ext'];

/**
 * 包内文件的唯一路径出口：既做越界检查，也给出大小，供清单校验与 asset 路由复用。
 *
 * @param {string} dir 插件根目录
 * @param {unknown} rel 清单里的相对路径
 * @returns {{ abs: string, bytes: number } | null} 合法时返回绝对路径与字节数
 */
export function resolvePackageFile(dir, rel) {
  if (typeof rel !== 'string' || !rel.trim()) return null;
  const normalized = rel.trim().replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;
  const abs = path.resolve(dir, normalized);
  try {
    // lstat 先判「本身就是常规文件」：符号链接在这一步就被挡掉，链接到包内也不行。
    const lstat = fs.lstatSync(abs);
    if (!lstat.isFile()) return null;
    const realDir = fs.realpathSync(dir);
    const real = fs.realpathSync(abs);
    const relative = path.relative(realDir, real);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return { abs: real, bytes: lstat.size };
  } catch {
    return null;
  }
}

/**
 * 声明侧校验：`prompt` 段只描述「这个插件会动哪些块」，具体怎么动在代码里。
 * 与注册的一致性校验在内核里做（那时才知道注册了什么）。
 */
function normalizePromptSection(raw, fail) {
  if (raw === undefined) return Object.freeze({ blocks: [], decorates: [], overrides: [] });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('prompt 必须是对象');
    return Object.freeze({ blocks: [], decorates: [], overrides: [] });
  }

  for (const key of Object.keys(raw)) {
    if (!['blocks', 'decorates', 'overrides'].includes(key)) fail(`prompt 不支持 ${key}`);
  }

  const blocks = [];
  const decorates = [];
  const overrides = [];

  const seenBlockIds = new Set();
  for (const [index, item] of (Array.isArray(raw.blocks) ? raw.blocks : []).entries()) {
    const at = `prompt.blocks[${index}]`;
    if (!item || typeof item !== 'object') { fail(`${at} 必须是对象`); continue; }
    if (typeof item.id !== 'string' || !PROMPT_BLOCK_ID_RE.test(item.id)) {
      fail(`${at}.id 必须是 2–40 位小写字母/数字/连字符，且以字母开头`);
    } else if (seenBlockIds.has(item.id)) {
      fail(`${at}.id "${item.id}" 重复声明`);
    } else {
      seenBlockIds.add(item.id);
    }
    const ownTag = typeof item.tag === 'string' && item.tag ? item.tag : item.id;
    if (typeof item.tag === 'string' && !TAG_NAME_RE.test(item.tag)) fail(`${at}.tag 必须是 2–40 位小写标签名`);
    if (isPromptTag(ownTag)) fail(`${at}.tag 不能占用系统标签 ${ownTag}`);
    if (item.into !== undefined) {
      if (typeof item.into !== 'string' || !TAG_NAME_RE.test(item.into)) fail(`${at}.into 必须是 2–40 位小写标签名`);
      else if (item.into === ownTag) fail(`${at}.into 不能和标签同名`);
    }
    if (item.priority !== undefined && !Number.isFinite(item.priority)) fail(`${at}.priority 必须是数字`);
    if (item.profiles !== undefined && (!Array.isArray(item.profiles) || item.profiles.some((p) => !PROMPT_BLOCK_PROFILES.includes(p)))) {
      fail(`${at}.profiles 只能是 ${PROMPT_BLOCK_PROFILES.join(' / ')} 的子集`);
    }
    if (item.timing !== undefined && !PROMPT_BLOCK_TIMINGS.includes(item.timing)) fail(`${at}.timing 只能是 ${PROMPT_BLOCK_TIMINGS.join(' / ')}`);
    if (!Number.isInteger(item.maxChars) || item.maxChars < 1 || item.maxChars > PROMPT_BLOCK_MAX_CHARS_LIMIT) {
      fail(`${at}.maxChars 必填，且是 1–${PROMPT_BLOCK_MAX_CHARS_LIMIT} 的整数`);
    }
    if (item.template !== undefined && (typeof item.template !== 'string' || !/\.md$/i.test(item.template) || path.isAbsolute(item.template) || item.template.split(/[\\/]+/).includes('..'))) {
      fail(`${at}.template 必须是插件目录内的 .md 相对路径`);
    }
    blocks.push(Object.freeze({ ...item }));
  }
  if (raw.blocks !== undefined && !Array.isArray(raw.blocks)) fail('prompt.blocks 必须是数组');

  const seenDecorations = new Set();
  for (const [index, item] of (Array.isArray(raw.decorates) ? raw.decorates : []).entries()) {
    const at = `prompt.decorates[${index}]`;
    if (!item || typeof item !== 'object') { fail(`${at} 必须是对象`); continue; }
    const target = item.target;
    if (!target || typeof target !== 'object') { fail(`${at}.target 必须是对象`); continue; }
    const hasBlock = typeof target.block === 'string' && target.block;
    const hasTag = typeof target.tag === 'string' && target.tag;
    if (Boolean(hasBlock) === Boolean(hasTag)) { fail(`${at}.target 要写明 { block } 或 { tag } 之一`); continue; }
    if (hasBlock && !PROMPT_BLOCK_ID_RE.test(target.block)) fail(`${at}.target.block 非法`);
    if (hasTag && !TAG_NAME_RE.test(target.tag)) fail(`${at}.target.tag 必须是 2–40 位小写标签名`);
    if (item.order !== undefined && !Number.isFinite(item.order)) fail(`${at}.order 必须是数字`);
    for (const key of ['before', 'after']) {
      if (item[key] !== undefined && typeof item[key] !== 'string') fail(`${at}.${key} 必须是字符串`);
    }
    if (item.before === undefined && item.after === undefined) fail(`${at} 至少要声明 before 或 after`);
    const key = hasBlock ? target.block : `tag:${target.tag}`;
    if (seenDecorations.has(key)) fail(`${at} 对 ${key} 重复声明`);
    seenDecorations.add(key);
    decorates.push(Object.freeze({ ...item, target: target.tag ? { tag: target.tag } : { block: target.block } }));
  }
  if (raw.decorates !== undefined && !Array.isArray(raw.decorates)) fail('prompt.decorates 必须是数组');

  for (const [index, item] of (Array.isArray(raw.overrides) ? raw.overrides : []).entries()) {
    const at = `prompt.overrides[${index}]`;
    if (!item || typeof item !== 'object') { fail(`${at} 必须是对象`); continue; }
    if (!item.target || typeof item.target !== 'object' || typeof item.target.block !== 'string') {
      fail(`${at}.target 只支持 { block }`);
      continue;
    }
    if (!PROMPT_BLOCK_ID_RE.test(item.target.block)) fail(`${at}.target.block 非法`);
    if (item.disable !== undefined && typeof item.disable !== 'boolean') fail(`${at}.disable 必须是布尔`);
    overrides.push(Object.freeze({ ...item }));
  }
  if (raw.overrides !== undefined && !Array.isArray(raw.overrides)) fail('prompt.overrides 必须是数组');

  return Object.freeze({ blocks: Object.freeze(blocks), decorates: Object.freeze(decorates), overrides: Object.freeze(overrides) });
}

// id 同时是目录名与审计里的标识，限制得窄一点：避免大小写不敏感文件系统上的歧义。
export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;

// 平台 id 与 `src/platforms/` 下的通道同名：小写开头，允许数字、下划线与连字符。
export const PLATFORM_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

const PLATFORMS_MAX = 8;

/** `files` 四指针：结构、权限、扩展名与大小一次判完。 */
function normalizeFiles(raw, dir, permissions, fail) {
  const files = {};
  if (raw === undefined) {
    fail('files.main 必须是包内 .mjs/.js');
    return files;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('files 必须是对象');
    return files;
  }
  for (const key of Object.keys(raw)) {
    if (!FILE_SLOTS.includes(key)) fail(`files 不支持 ${key}`);
  }

  const main = raw.main;
  if (typeof main !== 'string' || !/\.(mjs|js)$/i.test(main) || !resolvePackageFile(dir, main)) {
    fail('files.main 必须是包内 .mjs/.js');
  } else {
    files.main = main;
  }

  if (raw.icon !== undefined) {
    const ext = path.extname(String(raw.icon)).toLowerCase();
    const resolved = resolvePackageFile(dir, raw.icon);
    if (!ICON_EXTS.includes(ext) || !resolved || resolved.bytes > ICON_MAX_BYTES) {
      fail('files.icon 只能是 svg/png/jpeg/webp，且不超过 32 KiB');
    } else {
      files.icon = raw.icon;
    }
  }

  if (raw.detail !== undefined) {
    const ext = path.extname(String(raw.detail)).toLowerCase();
    const resolved = resolvePackageFile(dir, raw.detail);
    if (!DETAIL_EXTS.includes(ext) || !resolved || resolved.bytes > DETAIL_MAX_BYTES) {
      fail('files.detail 只能是 .md/.markdown，且不超过 256 KiB');
    } else {
      files.detail = raw.detail;
    }
  }

  if (raw.console !== undefined) {
    const resolved = resolvePackageFile(dir, raw.console);
    if (!resolved || path.extname(resolved.abs).toLowerCase() !== '.html') {
      fail('files.console 只能是 .html');
    } else if (!permissions.includes('console:page')) {
      fail('files.console 需要 console:page');
    } else {
      files.console = raw.console;
    }
  }

  return files;
}

/** `ui.menus`：只允许进既有三个分组，其余一律拒绝。 */
function normalizeUi(raw, dir, files, permissions, fail) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { fail('ui 必须是对象'); return null; }
  for (const key of Object.keys(raw)) {
    if (key !== 'menus') fail(`ui 不支持 ${key}`);
  }
  const declared = raw.menus === undefined ? [] : raw.menus;
  if (!Array.isArray(declared)) { fail('ui.menus 必须是数组'); return null; }
  if (declared.length > 4) fail('ui.menus 最多 4 条');
  const menus = [];
  for (const [index, item] of declared.entries()) {
    const at = `ui.menus[${index}]`;
    if (!item || typeof item !== 'object') { fail(`${at} 必须是对象`); continue; }
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    if (!label || label.length > 12) { fail(`${at}.label 必须是 1–12 字`); continue; }
    const group = item.group === undefined ? 'ext' : item.group;
    if (!MENU_GROUPS.includes(group)) { fail(`${at}.group 只能是 ${MENU_GROUPS.join('/')}`); continue; }
    if (item.order !== undefined && (!Number.isInteger(item.order) || item.order < 0 || item.order > 9999)) {
      fail(`${at}.order 必须是 0–9999 的整数`);
      continue;
    }
    // icon 两种写法：一个字形（沿用系统字形，最多 4 个字符），或包内 svg 的相对路径。
    const rawIcon = item.icon === undefined ? '◈' : item.icon;
    if (typeof rawIcon !== 'string' || !rawIcon.trim()) { fail(`${at}.icon 必须是字形或包内 svg 路径`); continue; }
    const icon = rawIcon.trim();
    if (icon.toLowerCase().endsWith('.svg')) {
      const resolved = resolvePackageFile(dir, icon);
      if (!resolved || resolved.bytes > ICON_MAX_BYTES) { fail(`${at}.icon 指向的图标文件不存在或超过 32 KiB`); continue; }
    } else if ([...icon].length > 4) {
      fail(`${at}.icon 最多 4 个字符，或写包内 svg 的相对路径`);
      continue;
    }
    menus.push(Object.freeze({ label, group, order: item.order ?? null, icon }));
  }
  if (menus.length && (!files.console || !permissions.includes('console:page'))) {
    fail('声明 ui.menus 需要 files.console 与 console:page');
  }
  return Object.freeze({ menus: Object.freeze(menus) });
}

/**
 * `actions` 段：一个插件最多注册一个动作组，组里若干动作，运行时注册必须与这里一一对应。
 * 声明只是「工具会出现在提示词与平台动作表里」，真正能不能调由 `requires` 的能力位决定。
 */
function normalizeActionsSection(raw, permissions, fail) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { fail('actions 必须是对象'); return null; }
  for (const key of Object.keys(raw)) {
    if (!['key', 'label', 'ops'].includes(key)) fail(`actions 不支持 ${key}`);
  }
  const group = typeof raw.key === 'string' ? raw.key.trim() : '';
  if (!ACTION_GROUP_RE.test(group)) fail('actions.key 必须是 2–32 位小写字母/数字/下划线，且以字母开头');
  const label = raw.label === undefined ? '' : raw.label;
  if (typeof label !== 'string' || label.length > 60) fail('actions.label 不超过 60 字');

  if (!Array.isArray(raw.ops) || raw.ops.length === 0) {
    fail('actions.ops 必须是非空数组');
    return null;
  }
  if (raw.ops.length > ACTION_OPS_MAX) fail(`actions.ops 最多 ${ACTION_OPS_MAX} 个`);

  const ops = [];
  const seen = new Set();
  for (const [index, item] of raw.ops.entries()) {
    const at = `actions.ops[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) { fail(`${at} 必须是对象`); continue; }
    for (const key of Object.keys(item)) {
      if (!['op', 'label', 'requires', 'description'].includes(key)) fail(`${at} 不支持 ${key}`);
    }
    const op = typeof item.op === 'string' ? item.op.trim() : '';
    if (!ACTION_OP_RE.test(op)) { fail(`${at}.op 必须是 2–40 位小写字母/数字/下划线，且以字母开头`); continue; }
    if (seen.has(op)) { fail(`${at}.op "${op}" 重复声明`); continue; }
    seen.add(op);
    const opLabel = item.label === undefined ? '' : item.label;
    if (typeof opLabel !== 'string' || opLabel.length > 40) fail(`${at}.label 不超过 40 字`);
    const description = item.description === undefined ? '' : item.description;
    if (typeof description !== 'string' || description.length > 200) fail(`${at}.description 不超过 200 字`);
    const requires = [];
    if (item.requires !== undefined) {
      if (!Array.isArray(item.requires) || item.requires.some((flag) => typeof flag !== 'string' || !flag.trim())) {
        fail(`${at}.requires 必须是字符串数组`);
      } else {
        for (const flag of item.requires) {
          const value = flag.trim();
          if (!requires.includes(value)) requires.push(value);
        }
      }
    }
    ops.push(Object.freeze({ op, label: opLabel, description, requires: Object.freeze(requires) }));
  }

  if (!permissions.includes('action:register')) fail('actions 段声明了动作，但没有申请 action:register 权限');
  return Object.freeze({ key: group, label, ops: Object.freeze(ops) });
}

/**
 * @param {unknown} raw plugin.json 解析后的对象
 * @param {string} dirName 插件目录名（必须与 id 一致）
 * @param {string} dir 插件目录绝对路径（`files` 指针要 stat 真实文件）
 * @returns {{ ok: true, errors: string[], manifest: object } | { ok: false, errors: string[], manifest: null }}
 */
export function validateManifest(raw, dirName, dir) {
  const errors = [];
  const fail = (message) => errors.push(message);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['清单必须是 JSON 对象'], manifest: null };
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.includes(key)) fail(`未知字段：${key}`);
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PLUGIN_ID_RE.test(id)) {
    fail('id 必须是 2–40 位小写字母/数字/连字符，且以字母开头');
  } else if (id !== dirName) {
    fail(`id（${id}）与目录名（${dirName}）不一致`);
  }

  if (raw.apiVersion !== API_VERSION) fail(`apiVersion 必须是 ${API_VERSION}（当前 ${raw.apiVersion}）`);

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 60) fail('name 不能为空且不超过 60 字');

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!VERSION_RE.test(version)) fail('version 必须是 x.y.z');

  const description = raw.description === undefined ? '' : raw.description;
  if (typeof description !== 'string' || description.length > 200) fail('description 不超过 200 字');

  const tags = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) {
      fail('tags 最多 8 个，每个 1–24 字');
    } else {
      for (const item of raw.tags) {
        const tag = typeof item === 'string' ? item.trim() : '';
        if (!tag || tag.length > 24) { fail('tags 最多 8 个，每个 1–24 字'); break; }
        if (!tags.includes(tag)) tags.push(tag);
      }
      if (tags.length > 8) fail('tags 最多 8 个，每个 1–24 字');
    }
  }

  // 支持的平台：不写就是「所有平台」，写了就只有这些（平台 id 与 src/platforms/ 同名）。
  const platforms = [];
  if (raw.platforms !== undefined) {
    if (!Array.isArray(raw.platforms)) {
      fail(`platforms 是最多 ${PLATFORMS_MAX} 个平台 id 的数组`);
    } else {
      for (const item of raw.platforms) {
        const platform = typeof item === 'string' ? item.trim() : '';
        if (!PLATFORM_ID_RE.test(platform)) {
          fail('platforms 里的平台 id 要以小写字母开头，只含小写字母、数字、下划线与连字符');
          break;
        }
        if (!platforms.includes(platform)) platforms.push(platform);
      }
      if (platforms.length > PLATFORMS_MAX) fail(`platforms 最多 ${PLATFORMS_MAX} 个`);
    }
  }

  // 支持的桥接版本区间：不写就是所有版本都行。
  const coreVersion = typeof raw.coreVersion === 'string' ? raw.coreVersion.trim() : '';
  if (raw.coreVersion !== undefined) {
    if (typeof raw.coreVersion !== 'string') {
      fail('coreVersion 是版本区间，例如 >=0.5.0,<1.0.0');
    } else {
      const range = parseRange(coreVersion);
      if (!range.ok) fail(`coreVersion 不是合法的版本区间：${range.reason}`);
    }
  }

  const permissions = Array.isArray(raw.permissions) ? raw.permissions : [];
  if (!Array.isArray(raw.permissions)) {
    fail('permissions 必须是数组');
  } else {
    for (const permission of raw.permissions) {
      if (!KNOWN_PERMISSIONS.includes(permission)) fail(`未知权限：${permission}`);
    }
  }

  const hooks = raw.hooks === undefined ? [] : raw.hooks;
  if (!Array.isArray(hooks)) {
    fail('hooks 必须是数组');
  } else {
    for (const hook of hooks) {
      if (!KNOWN_HOOKS.includes(hook)) fail(`未知钩子：${hook}`);
    }
  }

  const files = normalizeFiles(raw.files, dir, permissions, fail);
  const prompt = normalizePromptSection(raw.prompt, fail);
  const declaresPrompt = prompt.blocks.length > 0 || prompt.decorates.length > 0 || prompt.overrides.length > 0;
  if (declaresPrompt && !permissions.includes('prompt:provide')) {
    fail('prompt 段声明了块，但没有申请 prompt:provide 权限');
  }
  const ui = normalizeUi(raw.ui, dir, files, permissions, fail);
  const actions = normalizeActionsSection(raw.actions, permissions, fail);

  const schemaResult = normalizeConfigSchema(raw.configSchema);
  if (!schemaResult.ok) {
    for (const error of schemaResult.errors) fail(`configSchema.${error}`);
  }

  if (errors.length) return { ok: false, errors, manifest: null };

  return {
    ok: true,
    errors: [],
    manifest: Object.freeze({
      id,
      name,
      version,
      apiVersion: API_VERSION,
      description,
      tags: Object.freeze(tags),
      platforms: Object.freeze(platforms),
      coreVersion,
      files: Object.freeze(files),
      permissions: Object.freeze([...new Set(permissions)]),
      hooks: Object.freeze([...new Set(hooks)]),
      configSchema: schemaResult.schema,
      prompt,
      actions,
      ui,
    }),
  };
}
