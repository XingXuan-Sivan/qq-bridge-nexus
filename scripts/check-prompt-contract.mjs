#!/usr/bin/env node
// 平台提示词资产的契约闸门：出厂副本必须满足平台自己声明的 `prompt.contract`。
//
// 这里只查「出厂资产」，不查用户改过的现用文件——现用文件缺小节是提醒，不是错，
// 判断在控制台表单与运行期告警里做。出厂副本缺了，说明仓库里的契约与资产已经对不上。
// 用法：node scripts/check-prompt-contract.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { parsePlatformPrompt, PLATFORM_PROMPT_FORMAT } from '../src/user-side/prompt.mjs';
import { checkContract, mergeContract } from '../src/runtime/prompt-contract.mjs';
import { PROMPT_TAGS } from '../src/runtime/prompt-vocab.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLATFORMS_ROOT = path.join(ROOT, 'profiles', 'platforms');

const problems = [];
const known = new Set();
const note = (message) => problems.push(message);

for (const id of fs.readdirSync(PLATFORMS_ROOT)) {
  const dir = path.join(PLATFORMS_ROOT, id);
  if (!fs.statSync(dir).isDirectory()) continue;
  const file = path.join(dir, 'platform.yml');
  if (!fs.existsSync(file)) continue;
  const rel = `profiles/platforms/${id}`;
  const meta = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  const spec = meta.prompt ?? {};
  if (spec.format !== PLATFORM_PROMPT_FORMAT) {
    note(`${rel}/platform.yml 的 prompt.format 必须是 ${PLATFORM_PROMPT_FORMAT}（收到 ${JSON.stringify(spec.format)}）`);
    continue;
  }
  const contract = mergeContract(spec.contract);
  const shipped = [
    { kind: 'mechanics', file: spec.default },
    { kind: 'style', file: String(meta.behavior?.prompt ?? 'style.md').replace(/\.md$/, '.default.md') },
  ];
  for (const { kind, file: name } of shipped) {
    if (!name) {
      note(`${rel} 缺 ${kind} 的出厂副本声明`);
      continue;
    }
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) {
      note(`${rel}/${name} 不存在`);
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    const parsed = parsePlatformPrompt(text);
    if (parsed.problems.length) {
      note(`${rel}/${name} 结构不合法：${parsed.problems.map((item) => item.message ?? item.code).join('；')}`);
      continue;
    }
    if (!parsed.sections.resident) note(`${rel}/${name} 的 <resident> 是空的`);
    const checked = checkContract(text, contract[kind]);
    if (checked.missing.length) note(`${rel}/${name} 缺必须说明的：${checked.missing.join(' / ')}`);
    if (checked.malformed.length) note(`${rel}/${name} 契约解析出错：${checked.malformed.join(' / ')}`);
    for (const tag of checked.unknown) {
      known.add(`${rel}/${name} <${tag}>`);
    }
    // 分节已经由标签承担：正文里再出现中文方括号标题就是漏改。
    if (text.includes('【')) note(`${rel}/${name} 里还有中文方括号分节标题，分节由标签承担`);
    // 装配层标签不该出现在资产里——它们由装配器写在成品上。
    for (const name of Object.keys(parsed.tags)) {
      for (const tag of parsed.tags[name]) {
        if (PROMPT_TAGS.includes(tag)) note(`${rel}/${name} 用了装配层标签 <${tag}>，资产只写语义标签`);
      }
    }
  }
}

if (problems.length) {
  console.error(`❌ 平台提示词契约自检失败（${problems.length} 项）：`);
  for (const message of problems) console.error(`  - ${message}`);
  process.exit(1);
}
if (known.size) {
  // 契约外的标签不是错：平台可以写自己的小节，只是没人给它兜底。
  for (const message of known) console.warn(`⚠️ 契约外的标签：${message}`);
}
console.log(`✅ 平台提示词契约自检通过：${fs.readdirSync(PLATFORMS_ROOT).length} 个平台目录`);
