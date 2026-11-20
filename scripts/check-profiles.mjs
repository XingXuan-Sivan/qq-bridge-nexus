#!/usr/bin/env node
// profiles/ 资源契约自检：平台、行为引擎、行为类型、行为档案、Agent 平台单预设。
//
// 统一契约在这里变成可执行的门禁：
//   1. `<dir>/<id>.yml` 与 `<dir>/.defaults/<id>.yml` 成对：副本存在即内置，副本悬空即失败；
//   2. 出厂副本只放内容：行为副本不写 config；
//   3. 字段表与默认值只有引擎定义一份，行为类型只写按名覆盖；
//   4. 行为档案写全量快照（config 键集 = 引擎字段集）；
//   5. 工具面只住平台声明（tools.yml）；
//   6. Agent 平台的 render.yml 只有一份预设：`preset` + `rows` + `compaction` + 静态 `persona.header`；
//   7. 行里的 `persona` 与 `qq-tool-restrict` 不允许缺失，行 id 必须唯一，插件说明符必须是裸包名；
//   8. 渲染层能把这套声明编译成行：写得出声明，产物才装得上；
//   9. 平台话术与工具面双向对账：话术里只写中立工具名，且只能点本平台装得出的那些；
//  10. 平台话术按 resident / boot / ondemand 三层分段，结构坏了或空层即失败。
// 用法：node scripts/check-profiles.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';
import {
  listPlatforms, loadPlatform, readPlatformTools, readAgentPlatformTools, PLATFORM_TOOL_RISKS,
} from '../src/platforms/index.mjs';
import { PLATFORM_TOOLS, TOOL_GROUPS, opNamesOf } from '../src/tools/catalog.mjs';
import { EFFECT_LABELS } from '../src/platforms/labels.mjs';
import { loadBehaviorProfiles, validateBehaviorText } from '../src/behaviors/index.mjs';
import { loadBehaviorTypes, typeFields } from '../src/behaviors/types.mjs';
import { flattenConfig, getEngine, listEngines } from '../src/behaviors/engines.mjs';
import { factoryDir, listFactoryIds, readFactoryText } from '../src/profiles/factory.mjs';
import { PLATFORMS_ROOT, AGENT_PLATFORMS_ROOT } from '../src/profiles/paths.mjs';
import { parsePlatformPrompt, PROMPT_SECTIONS } from '../src/user-side/prompt.mjs';

const problems = [];
const warnings = [];
const note = (message) => problems.push(message);

function dirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function ymlFiles(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function readYaml(file) {
  return YAML.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) ?? {};
}

/** 出厂副本与生效文件成对：副本存在即内置，所以副本必须有对应的生效文件。 */
function checkFactoryPairs(dir, label) {
  const target = factoryDir(dir);
  if (!fs.existsSync(target)) return;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      note(`${label} 的 .defaults/ 里不应有子目录：${entry.name}`);
      continue;
    }
    if (!/\.ya?ml$/i.test(entry.name)) continue;
    const id = entry.name.replace(/\.ya?ml$/i, '');
    if (!fs.existsSync(path.join(dir, `${id}.yml`))) note(`${label} 的出厂副本 ${id} 没有生效文件（${id}.yml）`);
  }
}

const BEHAVIOR_TYPE_KEYS = new Set(['label', 'platform', 'engine', 'fields']);
const BEHAVIOR_FACTORY_KEYS = new Set(['version', 'platform', 'kind', 'label', 'description', 'prompt']);

// 0) 行为引擎定义：字段清单与默认值的唯一来源
try {
  const engines = listEngines();
  if (!engines.length) note('profiles/behavior-engines 里没有任何引擎定义');
} catch (error) {
  note(`行为引擎定义加载失败：${error?.message ?? error}`);
}

/** 模型看得到的工具名只有两种：中立工具组（8 个）与组内 op；宿主名只用于解析旧名。 */
const TOOL_GROUP_IDS = new Set(TOOL_GROUPS.map((group) => group.id));
const HOST_TOOL_NAMES = new Set(TOOL_GROUPS.flatMap((group) => group.names));
const ALL_TOOL_OPS = new Set(TOOL_GROUPS.flatMap((group) => group.ops.flatMap((op) => opNamesOf(op))));

/** 话术里被点到的名字：`名字（` / `名字(` 是调用，`op=名字` 是组内动作。 */
function calledNames(text) {
  const raw = String(text ?? '');
  return {
    tools: new Set([...raw.matchAll(/(?<![a-z0-9_])([a-z][a-z0-9_]*)\s*[（(]/g)].map((m) => m[1])),
    ops: new Set([...raw.matchAll(/op=([a-z][a-z0-9_]*)/g)].map((m) => m[1])),
  };
}

// 1) 平台：platform.yml / tools.yml / prompt.md / prompt.default.md / behavior-types / behaviors
const platforms = listPlatforms({ root: PLATFORMS_ROOT });
if (platforms.length === 0) note('profiles/platforms 为空');
for (const platform of platforms) {
  const dir = path.join(PLATFORMS_ROOT, platform.id);
  for (const name of ['platform.yml', 'tools.yml', 'prompt.md', 'prompt.default.md']) {
    if (!fs.existsSync(path.join(dir, name))) note(`平台 ${platform.id} 缺 ${name}`);
  }
  const tools = readPlatformTools({ root: PLATFORMS_ROOT, id: platform.id });
  if (tools.length === 0) note(`平台 ${platform.id} 的 tools.yml 为空`);
  for (const tool of tools) {
    if (!tool.flag || !tool.label) note(`平台 ${platform.id} 工具缺少 flag/label：${JSON.stringify(tool)}`);
    if (!PLATFORM_TOOL_RISKS.includes(tool.risk)) note(`平台 ${platform.id} 工具 ${tool.flag} 风险值不合法：${tool.risk}`);
    // 声明是工具面的唯一源：写了目录里没有的 flag 会让注册面与目录漂移。
    if (!PLATFORM_TOOLS.some((item) => item.flag === tool.flag)) note(`平台 ${platform.id} 的工具 ${tool.flag} 不在目录里（src/tools/catalog.mjs）`);
  }
  for (const tool of PLATFORM_TOOLS) {
    if (!tools.some((item) => item.flag === tool.flag)) note(`平台 ${platform.id} 的 tools.yml 缺 ${tool.flag}（工具面必须显式写全）`);
  }
  // 话术里点的东西必须本平台装得出来；且不得写模型看不见的宿主名（qq_*）。
  const declared = new Set(tools.map((tool) => tool.flag));
  const unusable = new Map(TOOL_GROUPS
    .map((group) => [group.id, group.covers.filter((flag) => !declared.has(flag))])
    .filter(([, missing]) => missing.length > 0));
  const usableOps = new Set(TOOL_GROUPS
    .flatMap((group) => group.ops.filter((op) => declared.has(op.flag)).flatMap((op) => opNamesOf(op))));
  for (const name of ['prompt.md', 'prompt.default.md']) {
    const { tools: called, ops } = calledNames(fs.readFileSync(path.join(dir, name), 'utf8'));
    for (const tool of called) {
      if (HOST_TOOL_NAMES.has(tool)) {
        note(`平台 ${platform.id} 的 ${name} 写了宿主工具名 ${tool}：模型只看得见中立工具（${[...TOOL_GROUP_IDS].join(' / ')}）`);
      } else if (unusable.has(tool)) {
        note(`平台 ${platform.id} 的 ${name} 点了 ${tool}，但该组要求 tools.yml 声明 ${unusable.get(tool).join(' / ')}`);
      }
    }
    for (const op of ops) {
      if (ALL_TOOL_OPS.has(op) && !usableOps.has(op)) note(`平台 ${platform.id} 的 ${name} 用了 op=${op}，但承担它的工具没在 tools.yml 声明`);
    }
  }
  // 分段：唤醒提示只带 resident + boot，ondemand 靠 admin（op=get_prompt）(section=ondemand) 现取。
  // 结构坏了（未闭合、重名、顺序错、空层）读的时候就只能降级成全文，省 token 的效果静默消失，所以在这里判死。
  for (const name of ['prompt.md', 'prompt.default.md']) {
    const parsed = parsePlatformPrompt(fs.readFileSync(path.join(dir, name), 'utf8'));
    for (const problem of parsed.problems) note(`平台 ${platform.id} 的 ${name} 分段不合法：${problem}`);
    if (!parsed.segmented) {
      note(`平台 ${platform.id} 的 ${name} 缺少分层标记，需要 <!-- section: ${PROMPT_SECTIONS.join(' --> / <!-- section: ')} -->`);
    }
  }

  const typesDir = path.join(dir, 'behavior-types');
  let types = [];
  for (const name of ymlFiles(typesDir)) {
    const raw = readYaml(path.join(typesDir, name));
    for (const key of Object.keys(raw)) {
      if (!BEHAVIOR_TYPE_KEYS.has(key)) note(`行为类型 ${name} 含未知字段 ${key}（字段表归引擎定义，类型只写 label/platform/engine/fields）`);
    }
  }
  try {
    types = loadBehaviorTypes({ root: dir });
    if (types.length === 0) note(`平台 ${platform.id} 没有 behavior-types/`);
    for (const type of types) {
      try {
        getEngine(type.engine);
      } catch (error) {
        note(`行为类型 ${type.id} 的引擎无法解析：${error?.message ?? error}`);
        continue;
      }
      try {
        typeFields(type);
      } catch (error) {
        note(`行为类型 ${type.id} 的字段覆盖无效：${error?.message ?? error}`);
      }
    }
  } catch (error) {
    note(`平台 ${platform.id} 行为类型加载失败：${error?.message ?? error}`);
  }

  const behaviorsRoot = path.join(dir, 'behaviors');
  if (!fs.existsSync(behaviorsRoot)) {
    note(`平台 ${platform.id} 缺 behaviors/ 目录`);
  } else {
    // 实例档案是「默认值 + 覆盖」的全量快照：文件里缺键就说明表单写回还在跳过默认值。
    for (const name of ymlFiles(behaviorsRoot)) {
      const id = name.replace(/\.ya?ml$/i, '');
      const raw = readYaml(path.join(behaviorsRoot, name));
      const type = types.find((entry) => entry.id === String(raw?.kind ?? ''));
      if (!type) continue;
      try {
        const fields = typeFields(type);
        const written = Object.keys(flattenConfig(raw?.config ?? {}, fields));
        const total = fields.filter((field) => field?.name).length;
        if (written.length !== total) note(`行为档案 ${id} 的 config 不是全量快照：写入 ${written.length}/${total} 个字段（保存会补齐）`);
      } catch (error) {
        note(`行为档案 ${id} 的 config 校验失败：${error?.message ?? error}`);
      }
    }
    try {
      const behaviors = loadBehaviorProfiles({ root: behaviorsRoot });
      for (const behavior of behaviors.values()) {
        if (behavior.platform !== platform.id) note(`行为档案 ${behavior.id} 的 platform=${behavior.platform} 与目录 ${platform.id} 不一致`);
        if (!types.some((type) => type.id === behavior.kind)) note(`行为档案 ${behavior.id} 的 kind=${behavior.kind} 没有对应的行为类型`);
      }
    } catch (error) {
      note(`平台 ${platform.id} 行为档案加载失败：${error?.message ?? error}`);
    }
    // 出厂副本只放文案：config 是实例的事，默认值在引擎定义里。
    for (const id of listFactoryIds(behaviorsRoot)) {
      const text = readFactoryText(behaviorsRoot, id);
      for (const key of Object.keys(readYaml(path.join(factoryDir(behaviorsRoot), `${id}.yml`)))) {
        if (!BEHAVIOR_FACTORY_KEYS.has(key)) note(`行为出厂副本 ${id} 只能放文案（多出 ${key}）`);
      }
      try {
        validateBehaviorText({ id, text });
      } catch (error) {
        note(`行为出厂副本 ${id} 校验失败：${error?.message ?? error}`);
      }
    }
    checkFactoryPairs(behaviorsRoot, `平台 ${platform.id} 的 behaviors`);
  }

  // 平台装载入口本身也要能跑通（缺 platform.yml 字段会在这里抛）。
  try { loadPlatform({ root: PLATFORMS_ROOT, id: platform.id }); }
  catch (error) { note(`平台 ${platform.id} 装载失败：${error?.message ?? error}`); }
}

// 2) Agent 平台：agent-platform.yml / tools.yml / render.yml（一份预设）
const agentPlatformIds = dirs(AGENT_PLATFORMS_ROOT);
const RENDER_KEYS = new Set(['version', 'preset', 'rows', 'compaction', 'persona']);
const REQUIRED_ROW_IDS = ['persona', 'qq-tool-restrict'];
for (const id of agentPlatformIds) {
  const dir = path.join(AGENT_PLATFORMS_ROOT, id);
  // render.yml 只在有构建适配器时需要：不注入预设的执行体（ACP）没有行要编译。
  const required = ['agent-platform.yml', 'tools.yml'];
  if (fs.existsSync(path.join(dir, 'adapters', 'build.mjs'))) required.push('render.yml');
  for (const name of required) {
    if (!fs.existsSync(path.join(dir, name))) note(`Agent 平台 ${id} 缺 ${name}`);
  }
  if (fs.existsSync(path.join(dir, 'capabilities'))) {
    note(`Agent 平台 ${id} 还留着 capabilities/（预设只注入一份，权限条目由执行体自带）`);
  }
  if (fs.existsSync(path.join(dir, 'agents'))) {
    note(`Agent 平台 ${id} 还留着 agents/（预设正文只由 adapters/build.mjs 渲染）`);
  }
  // 模块声明本身要合法：readAgentPlatformTools 会静默丢掉非法条目，所以这里读原文对账。
  const rawModules = readYaml(path.join(dir, 'tools.yml')).modules;
  if (!Array.isArray(rawModules)) {
    note(`Agent 平台 ${id} 的 tools.yml 缺 modules（没有模块也要显式写 modules: []）`);
  } else {
    for (const module of rawModules) {
      const moduleId = String(module?.id ?? '').trim();
      if (!moduleId) { note(`Agent 平台 ${id} 的 modules 里有一条没有 id`); continue; }
      if (!PLATFORM_TOOL_RISKS.includes(String(module?.risk ?? 'read'))) {
        note(`Agent 平台 ${id} 的模块 ${moduleId} 风险值不合法：${module.risk}`);
      }
      if (!Array.isArray(module?.effects) || module.effects.length === 0) {
        note(`Agent 平台 ${id} 的模块 ${moduleId} 必须声明它承担的效果（effects）`);
      }
      for (const effect of module?.effects ?? []) {
        if (!(effect in EFFECT_LABELS)) note(`Agent 平台 ${id} 的模块 ${moduleId} 声明了不认识的效果 ${effect}（见 src/platforms/labels.mjs）`);
      }
    }
  }

  // render.yml 是单预设声明：多余的段（旧 presets / effects / structure / order / permissions）一律判死。
  const renderFile = path.join(dir, 'render.yml');
  if (!fs.existsSync(renderFile)) continue;
  const renderCfg = readYaml(renderFile);
  for (const key of Object.keys(renderCfg)) {
    if (!RENDER_KEYS.has(key)) note(`render.yml（${id}）含未知段 ${key}（单预设只认 preset / rows / compaction / persona）`);
  }
  if (!String(renderCfg.preset?.name ?? '').trim()) note(`render.yml（${id}）缺 preset.name`);
  const rows = Array.isArray(renderCfg.rows) ? renderCfg.rows : [];
  if (rows.length === 0) note(`render.yml（${id}）的 rows 为空`);
  const rowIds = new Set();
  for (const row of rows) {
    const rowId = String(row?.id ?? '').trim();
    if (!rowId) { note(`render.yml（${id}）有一行没有 id`); continue; }
    if (rowIds.has(rowId)) note(`render.yml（${id}）的行 id 重复：${rowId}`);
    rowIds.add(rowId);
    const plugin = String(row?.module ?? '').trim();
    if (!plugin) note(`render.yml（${id}）的行 ${rowId} 缺 module`);
    else if (plugin.startsWith('.') || path.isAbsolute(plugin)) note(`render.yml（${id}）的行 ${rowId} 用了相对/绝对路径 ${plugin}（必须是裸说明符）`);
  }
  for (const required of REQUIRED_ROW_IDS) {
    if (!rowIds.has(required)) note(`render.yml（${id}）缺 ${required} 行（人行与安全边界不允许缺失）`);
  }
  if (!String(renderCfg.persona?.header ?? '').trim()) note(`render.yml（${id}）缺 persona.header`);
  for (const key of ['thresholdChars', 'headChars', 'tailChars']) {
    if (!Number.isInteger(renderCfg.compaction?.[key])) note(`render.yml（${id}）的 compaction.${key} 必须是整数`);
  }
  // 声明写得出来，产物才装得上：用适配器自己的渲染函数再编译一次。
  const render = await import(pathToFileURL(path.join(dir, 'adapters', 'render.mjs')).href);
  try {
    const compiled = render.renderPresetRows(renderCfg);
    if (!compiled.rows.length) note(`render.yml（${id}）编译不出任何行`);
  } catch (error) {
    note(`render.yml（${id}）编译失败：${error?.message ?? error}`);
  }
  try {
    render.renderPresetMeta(renderCfg);
  } catch (error) {
    note(`render.yml（${id}）的预设元信息不合法：${error?.message ?? error}`);
  }
}

// 3) 引用面：Agent 平台不再声明默认档位，声明面里不得出现这些键。
await import('../src/agent-side/builtin.mjs');
for (const id of agentPlatformIds) {
  const raw = readYaml(path.join(AGENT_PLATFORMS_ROOT, id, 'agent-platform.yml'));
  for (const key of ['defaultCapability', 'capabilities']) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      note(`Agent 平台 ${id} 的 agent-platform.yml 还声明 ${key}（已不再支持）`);
    }
  }
}

// 4) 旧目录残留：绕过 profiles/ 的第二套数据源必须不存在
for (const legacy of ['config/behaviors', 'config/platform', 'dsh/agent-presets', 'profiles/capabilities']) {
  if (fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', legacy))) {
    note(`检测到旧数据目录 ${legacy}（三层模型只认 profiles/）`);
  }
}

if (problems.length) {
  console.error(`❌ profiles 自检失败（${problems.length} 项）：`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
if (warnings.length) {
  console.warn(`⚠️ profiles 自检提示（${warnings.length} 项，不阻断）：`);
  for (const warning of warnings) console.warn(`  - ${warning}`);
}
console.log(`✅ profiles 自检通过：${platforms.length} 个平台、${agentPlatformIds.length} 个 Agent 平台（单预设）。`);
