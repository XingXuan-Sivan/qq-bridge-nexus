// 插件清单校验（docs/spec/PLUGIN_KERNEL.md §3）。
//
// 纯函数、不碰文件系统：这样单测不需要造目录，桥接启动时也只在「读文件」这一层失败。
// 校验原则是「宁可拒绝，也不半加载」——清单有一处不合法，插件就不该跑起来。
import path from 'node:path';
import { normalizeConfigSchema } from './config-schema.mjs';
import { PROMPT_TAGS } from '../runtime/prompt-vocab.mjs';
import { PROMPT_BLOCK_ID_RE, PROMPT_BLOCK_PROFILES, PROMPT_BLOCK_TIMINGS } from './prompt-blocks.mjs';

export const API_VERSION = 1;

export const KNOWN_PERMISSIONS = Object.freeze(['state', 'persona:provide', 'prompt:provide', 'memory:provide', 'task-type:provide', 'send:message', 'net:http', 'commands', 'inbound:filter', 'adapters:provide', 'transport:provide', 'agent-provider:provide']);

/**
 * 旧权限名 → 正式名。
 *
 * `send:qq` 是 0.1.x 的名字：插件是外部产物，硬切会让已装的插件在升级后直接
 * 变成「未申请权限、ctx.qq 不存在」。所以旧名按别名接受，只在日志里提示改一次。
 */
export const PERMISSION_ALIASES = Object.freeze({ 'send:qq': 'send:message' });

// 钩子只做「通知与改造」；往提示词里加内容一律走 prompt 段（块 / 修饰 / 覆盖），
// 因为只有那三样能被单独关掉、单独限额、随卸载撤销。
export const KNOWN_HOOKS = Object.freeze(['onInbound', 'onReplyDecorate', 'onAfterSend', 'onOutbound', 'onShutdown']);

// 插件的提示词声明能写多少字。上限是「一块」的量级，不是整份提示词。
export const PROMPT_BLOCK_MAX_CHARS_LIMIT = 20000;

// 插件对一个块内容的处置方式：默认什么都不许，声明后才能用。
export const PROMPT_TAG_POLICIES = Object.freeze(['deny', 'allow-tool-syntax', 'allow-brackets']);

/**
 * 声明侧校验：`prompt` 段只描述「这个插件会动哪些块」，具体怎么动在代码里。
 * 与注册的一致性校验在内核里做（那时才知道注册了什么）。
 */
function normalizePromptSection(raw, fail) {
  if (raw === undefined) return Object.freeze({ blocks: [], decorates: [], overrides: [], tagPolicy: 'deny' });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('prompt 必须是对象');
    return Object.freeze({ blocks: [], decorates: [], overrides: [], tagPolicy: 'deny' });
  }
  const blocks = [];
  const decorates = [];
  const overrides = [];
  const tagPolicy = raw.tagPolicy === undefined ? 'deny' : raw.tagPolicy;
  if (!PROMPT_TAG_POLICIES.includes(tagPolicy)) {
    fail(`prompt.tagPolicy 只能是 ${PROMPT_TAG_POLICIES.join(' / ')}`);
  }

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
    if (!PROMPT_TAGS.includes(item.tag)) fail(`${at}.tag 必须是 ${PROMPT_TAGS.join(' / ')} 之一`);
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
    if (hasTag && !PROMPT_TAGS.includes(target.tag)) fail(`${at}.target.tag 必须是 ${PROMPT_TAGS.join(' / ')} 之一`);
    if (item.order !== undefined && !Number.isFinite(item.order)) fail(`${at}.order 必须是数字`);
    for (const key of ['before', 'after']) {
      if (item[key] !== undefined && typeof item[key] !== 'string') fail(`${at}.${key} 必须是字符串`);
    }
    if (item.before === undefined && item.after === undefined) {
      // 声明里能表达的就这两样；transform 是代码，不需要也不能在这里声明。
      fail(`${at} 至少要声明 before 或 after`);
    }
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

  return Object.freeze({ blocks: Object.freeze(blocks), decorates: Object.freeze(decorates), overrides: Object.freeze(overrides), tagPolicy });
}

// id 同时是目录名与审计里的标识，限制得窄一点：避免大小写不敏感文件系统上的歧义。
export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;

const VERSION_RE = /^\d+\.\d+\.\d+$/;

/**
 * @param {unknown} raw    plugin.json 解析后的对象
 * @param {string} dirName 插件目录名（必须与 id 一致）
 * @returns {{ ok: true, errors: string[], deprecations: string[], manifest: object } | { ok: false, errors: string[], deprecations: string[], manifest: null }}
 */
export function validateManifest(raw, dirName) {
  const errors = [];
  // 被别名接受、但应当改写的声明。调用方（内核）负责打一次日志。
  const deprecations = [];
  const fail = (message) => errors.push(message);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['plugin.json 必须是 JSON 对象'], manifest: null };
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PLUGIN_ID_RE.test(id)) {
    fail('id 必须是 2–40 位小写字母/数字/连字符，且以字母开头');
  } else if (id !== dirName) {
    fail(`id "${id}" 与目录名 "${dirName}" 不一致`);
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 60) fail('name 必须是 1–60 字符');

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!VERSION_RE.test(version)) fail('version 必须是 x.y.z');

  const main = typeof raw.main === 'string' ? raw.main.trim() : '';
  if (!main) {
    fail('main 不能为空');
  } else if (path.isAbsolute(main) || main.split(/[\\/]+/).includes('..')) {
    fail('main 必须是插件目录内的相对路径');
  } else if (!/\.(mjs|js)$/i.test(main)) {
    fail('main 必须是 .mjs 或 .js');
  }

  if (raw.apiVersion !== API_VERSION) fail(`apiVersion 只接受 ${API_VERSION}`);

  const permissions = raw.permissions;
  if (!Array.isArray(permissions)) {
    fail('permissions 必须是数组');
  } else {
    for (const permission of permissions) {
      const mapped = PERMISSION_ALIASES[permission] ?? permission;
      if (!KNOWN_PERMISSIONS.includes(mapped)) {
        fail(`未知权限 "${permission}"`);
      } else if (mapped !== permission) {
        deprecations.push(`权限 "${permission}" 已改名为 "${mapped}"（旧名仍被接受，请更新 plugin.json）`);
      }
    }
  }

  const hooks = raw.hooks === undefined ? [] : raw.hooks;
  if (!Array.isArray(hooks)) {
    fail('hooks 必须是数组');
  } else {
    for (const hook of hooks) {
      if (!KNOWN_HOOKS.includes(hook)) fail(`未知钩子 "${hook}"`);
    }
  }

  const description = raw.description === undefined ? '' : raw.description;
  if (typeof description !== 'string' || description.length > 200) {
    fail('description 必须是不超过 200 字符的字符串');
  }

  const prompt = normalizePromptSection(raw.prompt, fail);
  const declaresPrompt = prompt.blocks.length > 0 || prompt.decorates.length > 0 || prompt.overrides.length > 0;
  if (declaresPrompt && Array.isArray(permissions) && !permissions.map((item) => PERMISSION_ALIASES[item] ?? item).includes('prompt:provide')) {
    fail('prompt 段声明了块，但没有申请 prompt:provide 权限');
  }
  const unknownTopLevel = Object.keys(raw).filter((key) => !['id', 'name', 'version', 'main', 'apiVersion', 'permissions', 'hooks', 'description', 'configSchema', 'prompt'].includes(key));
  for (const key of unknownTopLevel) fail(`未知字段 "${key}"`);

  const schemaResult = normalizeConfigSchema(raw.configSchema);
  if (!schemaResult.ok) {
    for (const error of schemaResult.errors) fail(`configSchema.${error}`);
  }

  if (errors.length) return { ok: false, errors, manifest: null, deprecations };

  return {
    ok: true,
    errors: [],
    deprecations,
    manifest: Object.freeze({
      id,
      name,
      version,
      main,
      apiVersion: API_VERSION,
      // 存正式名：内核后面只认正式名，别名在清单边界处就归一掉。
      permissions: Object.freeze([...new Set(permissions.map((item) => PERMISSION_ALIASES[item] ?? item))]),
      hooks: Object.freeze([...new Set(hooks)]),
      description,
      configSchema: schemaResult.schema,
      prompt,
    }),
  };
}

/** 把清单里的 main 解析成绝对路径，并保证它没有越出插件目录。 */
export function resolveMainPath(pluginDir, main) {
  const absolute = path.resolve(pluginDir, main);
  const relative = path.relative(pluginDir, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`main 越出插件目录: ${main}`);
  }
  return absolute;
}
