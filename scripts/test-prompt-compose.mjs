#!/usr/bin/env node
// 平台提示词渲染：占位符、变量白名单，以及「产物与 render.yml 声明逐字一致」。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizePromptVars, renderPlatformPrompt } from '../src/runtime/prompt-compose.mjs';
import { PRESET_ID, planArtifacts } from '../profiles/agent-platforms/dsh/adapters/build.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('占位符：认识的替换、不认识的保留', () => {
  assert.equal(renderPlatformPrompt('你在 {platform} 上叫 {displayName}。', { platform: 'QQ', displayName: 'QQ' }), '你在 QQ 上叫 QQ。');
  assert.equal(renderPlatformPrompt('{platform}/{qq?}', { platform: 'B站' }), 'B站/{qq?}');
  assert.equal(renderPlatformPrompt('', {}), '');
  assert.equal(renderPlatformPrompt(null), '');
  // 平台名没有代码级默认值：缺 vars 时占位符原样保留，免得被悄悄写成某一个平台。
  assert.equal(renderPlatformPrompt('你在 {platform} 上。'), '你在 {platform} 上。');
  // 与平台无关的默认值仍然保留。
  assert.equal(renderPlatformPrompt('{owner}', {}), '管理员');
});

test('变量白名单：只留三个键，空值丢掉、超长截断', () => {
  assert.deepEqual(
    normalizePromptVars({ platform: 'QQ', displayName: '', owner: ' 老张 ', 额外: 'x' }),
    { platform: 'QQ', owner: '老张' },
  );
  assert.deepEqual(normalizePromptVars(null), {});
  assert.deepEqual(normalizePromptVars(['QQ']), {});
  assert.equal(normalizePromptVars({ platform: 'x'.repeat(300) }).platform.length, 200);
});

test('唯一预设：生成的 patch 与仓库产物逐字一致', () => {
  const { files } = planArtifacts({ repoRoot: REPO_ROOT });
  assert.equal(files.length, 1, '一个 Agent 平台只产出一份 preset patch');
  const [{ path: file, content }] = files;
  assert.equal(path.basename(file), `${PRESET_ID}.patch.yml`);
  assert.equal(fs.readFileSync(file, 'utf8'), content, `${path.relative(REPO_ROOT, file)} 与源不一致`);
});
