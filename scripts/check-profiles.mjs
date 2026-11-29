#!/usr/bin/env node
// profiles/ 资源契约自检：平台声明、行为段、提示词、Agent 平台预设。
//
// 这里的每一条都是**现行**契约，不是历史清单：
//   1. `profiles/platforms/<id>/platform.yml` 能解析，`id` 与目录名一致，`label`/`tools` 非空；
//   2. `conversationTypes` 非空，值只能是 group / direct / temp；至少有一个 group 与一个 direct；
//   3. `behavior` 段能通过内核校验（`readPlatformBehavior`：四组字段 + 提示词文件），且提示词文件存在；
//   4. `prompt.format` 为 2；`prompt.active` / `prompt.default` 两个文件都在、都能按标签分层，
//      且满足 `prompt.contract` 承诺的必填小节（缺一条只是提醒，不是硬拒）；
//   5. 平台目录里不再有已删除的旧结构（`behaviors/`、`behavior-types/`），仓库里没有 `profiles/behavior-engines/`；
//   6. Agent 平台的 `render.yml` 只有一份预设：`preset` + `rows` + `compaction` + 静态 `persona.header`，
//      行 id 唯一，`persona` 与 `qq-tool-restrict` 不许缺；
//   7. `profiles/schemas/*.schema.json` 是合法 JSON，并覆盖平台声明需要的字段名。
// 用法：node scripts/check-profiles.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { parsePlatformPrompt, PLATFORM_PROMPT_FORMAT } from '../src/user-side/prompt.mjs';
import { mergeContract, checkContract } from '../src/runtime/prompt-contract.mjs';
import { PLATFORM_GROUP } from '../src/session/behavior.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLATFORMS_ROOT = path.join(ROOT, 'profiles', 'platforms');
const AGENT_PLATFORMS_ROOT = path.join(ROOT, 'profiles', 'agent-platforms');
const SCHEMAS_ROOT = path.join(ROOT, 'profiles', 'schemas');
const SHAPES = new Set(['group', 'direct', 'temp']);

const problems = [];
const note = (message) => problems.push(message);

function dirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function readYaml(file) {
  try {
    return YAML.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    note(`${path.relative(ROOT, file)} 解析失败：${error?.message ?? error}`);
    return null;
  }
}

function checkPlatform(id) {
  const dir = path.join(PLATFORMS_ROOT, id);
  const meta = readYaml(path.join(dir, 'platform.yml'));
  if (!meta) return;
  const rel = `profiles/platforms/${id}`;

  if (meta.id !== id) note(`${rel}/platform.yml 的 id（${meta.id ?? '空'}）与目录名不一致`);
  if (!meta.label) note(`${rel}/platform.yml 缺 label`);
  if (!meta.tools) note(`${rel}/platform.yml 缺 tools`);

  const types = meta.conversationTypes;
  if (!types || typeof types !== 'object' || Array.isArray(types) || Object.keys(types).length === 0) {
    note(`${rel}/platform.yml 缺 conversationTypes（至少一个会话类型）`);
  } else {
    for (const [name, shape] of Object.entries(types)) {
      if (!/^[a-z][a-z0-9_-]{0,23}$/.test(name)) note(`${rel}/platform.yml 的会话类型名不合法：${name}`);
      if (!SHAPES.has(shape)) note(`${rel}/platform.yml 的会话类型 ${name} 形状不合法：${shape}（可选 group / direct / temp）`);
    }
    if (!Object.values(types).includes('group')) note(`${rel}/platform.yml 没有 group 形状的会话类型`);
    if (!Object.values(types).includes('direct')) note(`${rel}/platform.yml 没有 direct 形状的会话类型`);
  }

  const segments = meta.segments ?? {};
  for (const [name, spec] of Object.entries(segments)) {
    if (!spec || typeof spec !== 'object') note(`${rel}/platform.yml 的 segments.${name} 不是对象`);
    else if (!spec.type) note(`${rel}/platform.yml 的 segments.${name} 缺 type`);
  }

  const behavior = meta.behavior;
  if (!behavior || typeof behavior !== 'object' || Array.isArray(behavior)) {
    note(`${rel}/platform.yml 缺 behavior 段（七组字段 + 语感提示词）`);
  } else {
    if (!behavior.prompt) note(`${rel}/platform.yml 的 behavior 段缺 prompt（语感提示词文件名）`);
    else {
      const promptFile = path.join(dir, behavior.prompt);
      if (!fs.existsSync(promptFile)) note(`${rel}/platform.yml 指向的提示词文件不存在：${behavior.prompt}`);
    }
    const known = new Set(['prompt', 'delivery', 'sticker', PLATFORM_GROUP]);
    for (const name of Object.keys(behavior)) {
      if (!known.has(name)) note(`${rel}/platform.yml 的 behavior 段有未知字段：${name}`);
    }
  }

  const promptDecl = meta.prompt ?? {};
  if (promptDecl.format !== PLATFORM_PROMPT_FORMAT) {
    note(`${rel}/platform.yml 的 prompt.format 必须是 ${PLATFORM_PROMPT_FORMAT}（收到 ${JSON.stringify(promptDecl.format)}）`);
  }
  const contract = mergeContract(promptDecl.contract);
  for (const field of ['active', 'default']) {
    const file = promptDecl[field];
    if (!file) {
      note(`${rel}/platform.yml 缺 prompt.${field}`);
      continue;
    }
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) {
      note(`${rel}/platform.yml 的 prompt.${field} 指向的文件不存在：${file}`);
      continue;
    }
    try {
      const text = fs.readFileSync(full, 'utf8');
      const parsed = parsePlatformPrompt(text);
      if (parsed.problems.length) note(`${rel}/${file} 结构不合法：${parsed.problems.map((item) => item.message ?? item.code).join('；')}`);
      const checked = checkContract(text, contract.mechanics);
      if (checked.missing.length) note(`${rel}/${file} 缺少必须说明的：${checked.missing.join(' / ')}`);
      if (checked.unknown.length) note(`${rel}/${file} 有契约外的标签：${checked.unknown.join(' / ')}`);
    } catch (error) {
      note(`${rel}/${file} 结构解析失败：${error?.message ?? error}`);
    }
  }

  for (const legacy of ['behaviors', 'behavior-types']) {
    if (fs.existsSync(path.join(dir, legacy))) note(`${rel}/${legacy}/ 是已删除的结构，不该存在`);
  }
}

function checkAgentPlatform(id) {
  const dir = path.join(AGENT_PLATFORMS_ROOT, id);
  const rel = `profiles/agent-platforms/${id}`;
  const meta = readYaml(path.join(dir, 'agent-platform.yml'));
  if (meta && meta.id !== id) note(`${rel}/agent-platform.yml 的 id（${meta.id ?? '空'}）与目录名不一致`);
  const renderFile = path.join(dir, 'render.yml');
  if (!fs.existsSync(renderFile)) return;
  const render = readYaml(renderFile);
  if (!render) return;
  if (!render.preset) note(`${rel}/render.yml 缺 preset`);
  if (!Array.isArray(render.rows) || render.rows.length === 0) note(`${rel}/render.yml 缺 rows`);
  const ids = new Set();
  for (const row of render.rows ?? []) {
    if (!row?.id) {
      note(`${rel}/render.yml 有一行没有 id`);
      continue;
    }
    if (ids.has(row.id)) note(`${rel}/render.yml 行 id 重复：${row.id}`);
    ids.add(row.id);
    if (!row.module) note(`${rel}/render.yml 行 ${row.id} 缺 module`);
  }
  // 行是「装哪些部件」的清单：人格注入与工具面收紧必须各有一行，否则聊天会话拿不到人格/限制不住工具。
  for (const required of ['persona', 'qq-tool-restrict']) {
    if (!ids.has(required)) note(`${rel}/render.yml 缺 ${required} 行`);
  }
  if (!render.compaction) note(`${rel}/render.yml 缺 compaction`);
  if (!render.persona?.header) note(`${rel}/render.yml 缺静态 persona.header`);
}

function checkSchemas() {
  for (const name of fs.readdirSync(SCHEMAS_ROOT).filter((f) => f.endsWith('.schema.json')).sort()) {
    const file = path.join(SCHEMAS_ROOT, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') note(`profiles/schemas/${name} 不是对象`);
    } catch (error) {
      note(`profiles/schemas/${name} JSON 解析失败：${error?.message ?? error}`);
    }
  }
  const platformSchema = JSON.parse(fs.readFileSync(path.join(SCHEMAS_ROOT, 'platform.schema.json'), 'utf8'));
  for (const field of ['id', 'label', 'tools', 'conversationTypes', 'behavior']) {
    if (!platformSchema.required?.includes(field)) note(`platform.schema.json 的 required 缺 ${field}`);
    if (!platformSchema.properties?.[field]) note(`platform.schema.json 的 properties 缺 ${field}`);
  }
}

const platforms = dirs(PLATFORMS_ROOT);
if (platforms.length === 0) note('profiles/platforms 下没有任何平台声明');
for (const id of platforms) checkPlatform(id);
for (const id of dirs(AGENT_PLATFORMS_ROOT)) checkAgentPlatform(id);
if (fs.existsSync(path.join(ROOT, 'profiles', 'behavior-engines'))) {
  note('profiles/behavior-engines/ 是已删除的结构，不该存在');
}
checkSchemas();

if (problems.length) {
  console.error(`❌ profiles 契约自检失败（${problems.length} 项）：`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`✅ profiles 契约自检通过：${platforms.length} 个平台、${dirs(AGENT_PLATFORMS_ROOT).length} 个 Agent 平台、${fs.readdirSync(SCHEMAS_ROOT).length} 份 schema`);
