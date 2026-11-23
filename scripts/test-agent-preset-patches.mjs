// 钉住 DSH preset 装配的「防漂移」契约（纯离线，不需要 DSH 在跑）：
//   1. bundle patch（artifacts/dsh/qq-agent-presets/presets/<id>.patch.yml）与 render.yml
//      编译的结果逐字一致（声明是源，产物是纯生成物）；
//   2. patch 的形状符合新机制：insert 一条 @deepseek-ai/dsh-agent-preset 行，
//      config 里带 id/name/description/order/plugins；
//   3. 守卫行只能用「从 profile 目录可解析」的引用方式（裸说明符），
//      不允许任何相对/绝对路径子行名 —— 那正是 0.1.7 下静默装不上的坑；
//   4. 安全边界（qq-tool-restrict 的 fail-closed 白名单）就一份实现在 bundle 里。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  GUARD_SPECIFIER,
  PRESET_ID,
  bundleDir,
  patchFileFor,
  planArtifacts,
  presetRowId,
  renderPreset,
} from '../profiles/agent-platforms/dsh/adapters/build.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_DIR = bundleDir(REPO_ROOT);
const PATCH_FILE = patchFileFor(REPO_ROOT);
const read = (p) => fs.readFileSync(p, 'utf8');
const load = (p) => parseYaml(read(p));

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
}

console.log('## 1. 产物与源不漂移（--check 语义）');
{
  const { files } = planArtifacts({ repoRoot: REPO_ROOT });
  ok(files.length === 1, `只产出一个 patch 文件（实际 ${files.length} 个）`);
  for (const { path: file, content } of files) {
    const current = fs.existsSync(file) ? read(file) : null;
    ok(current === content, `${path.relative(REPO_ROOT, file)} 与源一致（不一致请跑 node scripts/build-artifacts.mjs dsh）`);
  }
}

console.log('## 2. patch 形状符合 DSH 的 preset 机制');
{
  ok(fs.existsSync(PATCH_FILE), `${path.relative(REPO_ROOT, PATCH_FILE)} 存在`);
  const doc = load(PATCH_FILE);
  ok(Array.isArray(doc) && doc.length === 1 && Array.isArray(doc[0]?.insert), '顶层是 [ { insert: [...] } ]');
  const row = doc[0].insert[0];
  ok(row.id === presetRowId(), `行 id = ${presetRowId()}（非 preset 名，便于按行定位）`);
  ok(row.name === '@deepseek-ai/dsh-agent-preset', '行 name = @deepseek-ai/dsh-agent-preset');
  ok(row.config?.id === PRESET_ID, `config.id = ${PRESET_ID}（桥接按这个 id 解析 preset）`);
  const { meta } = renderPreset(REPO_ROOT);
  ok(row.config.name === meta.name && row.config.description === meta.description && row.config.order === meta.order,
    'render.yml 的 preset 元信息原样带进 config');
  ok(Array.isArray(row.config.plugins) && row.config.plugins.length > 0, 'config.plugins 非空（新机制里必填）');

  // 与渲染结果逐字对比：render.yml 写声明，行由渲染层编译，产物不再有第二份源。
  const { rows: source } = renderPreset(REPO_ROOT);
  assert.deepEqual(row.config.plugins, source, 'config.plugins 必须与渲染层编译结果完全一致');
  ok(true, `config.plugins 与渲染结果逐字一致（${source.length} 行）`);

  // 人格正文是产品本体：单独再钉一次，防止「顺手改写/截断」。
  const srcPersona = source.find((r) => r.id === 'persona');
  const patchPersona = row.config.plugins.find((r) => r.id === 'persona');
  ok(typeof srcPersona?.config?.prefix === 'string' && srcPersona.config.prefix === patchPersona?.config?.prefix,
    `persona.prefix 逐字一致（${srcPersona?.config?.prefix?.length ?? 0} 字符）`);
  ok(row.config.plugins.some((r) => r.id === 'qq-tool-restrict'), 'config.plugins 里带 qq-tool-restrict 安全边界行');
}

console.log('## 3. 守卫行引用方式：只用「profile 目录可解析」的裸说明符');
{
  const row = load(PATCH_FILE)[0].insert[0];
  const guard = row.config.plugins.find((r) => r.id === 'qq-tool-restrict');
  ok(guard !== undefined, '有 qq-tool-restrict 守卫行');
  ok(guard?.name === GUARD_SPECIFIER, `守卫行 name = ${GUARD_SPECIFIER}`);
  const bad = row.config.plugins.filter((r) => typeof r.name === 'string' && (r.name.startsWith('.') || path.isAbsolute(r.name)));
  ok(bad.length === 0, `没有任何相对/绝对路径子行名（0.1.7 下会按 profile 目录解析而装不上）${bad.length ? `：${bad.map((r) => r.name).join(', ')}` : ''}`);
  const guardFile = path.join(BUNDLE_DIR, GUARD_SPECIFIER.slice('qq-agent-presets/'.length));
  ok(fs.existsSync(guardFile), `守卫实现存在（${path.relative(REPO_ROOT, guardFile)}）`);
}

console.log('## 4. bundle 声明与安全边界');
{
  const pkg = JSON.parse(read(path.join(BUNDLE_DIR, 'package.json')));
  const patches = pkg.dsh?.bundle?.patch;
  ok(Array.isArray(patches), 'qq-agent-presets 的 dsh.bundle.patch 是数组（一个 bundle 可带多层 patch）');
  const declared = `./presets/${PRESET_ID}.patch.yml`;
  ok(patches?.includes(declared), `bundle 列出了 ${declared}`);
  ok(fs.existsSync(path.join(BUNDLE_DIR, declared)), `${declared} 存在`);

  const canonical = path.join(BUNDLE_DIR, 'qq-tool-restrict.mjs');
  const canonicalText = read(canonical);
  for (const needle of ["const SAFE_PREFIXES", "const SAFE_SET", "'mcp__snowluma__'", "'mcp__web-search-safe__'", 'return `工具']) {
    ok(canonicalText.includes(needle), `权威守卫包含 ${needle}`);
  }
  const canonicalMod = await import(pathToFileURL(canonical).href);
  assert.equal(canonicalMod.name, 'qq-tool-restrict');
  assert.deepEqual(canonicalMod.inject, ['tools', 'sessions', 'sandboxPolicy']);
  ok(true, '权威守卫导出 name/inject/apply');

  // fail-closed 复检（详见 test-audit-setup-guards.mjs 的完整矩阵）。
  let guardFn;
  const restricted = [];
  const chatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-chat-ws-'));
  fs.writeFileSync(path.join(chatRoot, '.qq-bridge-chat-workspace'), '', 'utf8');
  const session = { id: 's1', header: { version: 1, id: 's1', createdAt: 0, cwd: chatRoot, isSeeded: false } };
  canonicalMod.apply({
    tools: { restrict: ({ deny }) => restricted.push(...deny), guard: (fn) => { guardFn = fn; } },
    sessions: { get: (id) => (id === 's1' ? session : undefined) },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: chatRoot }) },
  });
  const call = (name) => guardFn({ name, agent: { id: 's1' } });
  ok(restricted.includes('dev_install_package') && restricted.includes('workflow'),
    'restrict 名单含开发注入器与跨会话/编排工具');
  for (const name of ['ask_user_question', 'todo_write', 'mcp__snowluma__qq_send_message', 'mcp__web-search-safe__web_fetch']) {
    assert.equal(call(name), undefined, `白名单应放行 ${name}`);
  }
  ok(true, '白名单放行 QQ MCP 与无害模型侧工具');
  let deniedAll = true;
  for (const name of ['bash', 'write', 'dev_future_unknown_tool', '', null, undefined, 123]) {
    if (typeof call(name) !== 'string') deniedAll = false;
  }
  ok(deniedAll, '群聊临时目录里的本地执行面与非法/空工具名一律拒绝（fail-closed）');
}

console.log(failures === 0 ? '\n✅ agent preset patch 契约通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
