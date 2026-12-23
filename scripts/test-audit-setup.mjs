// Offline integration tests. Every setup invocation receives its own repository and DSH_HOME.
// QQ_BRIDGE_TEST_YAML_ROOT is only useful when auditing with an intentionally read-only
// node_modules tree; normal installs resolve the declared yaml dependency directly.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parserRoot = process.env.QQ_BRIDGE_TEST_YAML_ROOT || path.dirname(require.resolve('yaml/package.json'));
const yamlModule = await import(pathToFileURL(path.join(parserRoot, 'dist/index.js')).href);
const { parse: parseYaml } = yamlModule.default ?? yamlModule;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-audit-setup-'));
let failures = 0;

function fixture(name, patch = '') {
  const base = path.join(sandbox, name);
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  // P1 起 setup-dsh.mjs 只是转发壳，真正的构建/安装调度与平台适配器必须一起进夹具：
  //   setup-dsh → install-agent-platform → build-artifacts + agent-platform-adapters
  //   平台细节在 profiles/agent-platforms/dsh/adapters/（随下面的 profiles 整棵拷贝）
  for (const name of [
    'setup-dsh.mjs', 'install-agent-platform.mjs', 'build-artifacts.mjs', 'agent-platform-adapters.mjs',
  ]) {
    fs.copyFileSync(path.join(root, 'scripts', name), path.join(repo, 'scripts', name));
  }
  // 生成器依赖 src/runtime 的提示词组装（P9.2 起）与平台目录的读取（C2b 起：
  // 提示词变量来自 platform.yml，少了这份读取 build.mjs 就 import 不过来）。
  // 夹具只拷这几份，避免整棵 src 进来。
  fs.mkdirSync(path.join(repo, 'src/runtime'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/runtime/prompt-compose.mjs'), path.join(repo, 'src/runtime/prompt-compose.mjs'));
  fs.mkdirSync(path.join(repo, 'src/platforms'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/platforms/index.mjs'), path.join(repo, 'src/platforms/index.mjs'));
  fs.mkdirSync(path.join(repo, 'src/config'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/config/platforms.mjs'), path.join(repo, 'src/config/platforms.mjs'));
  // 安装适配器要读当前平台；夹具只带平台选择，不复制仓库里的账号凭据。
  const activePlatforms = JSON.parse(fs.readFileSync(path.join(root, 'config.example.json'), 'utf8')).platforms.active;
  fs.writeFileSync(path.join(repo, 'config.json'), JSON.stringify({ platforms: { active: activePlatforms } }));
  // 适配器与产物链的本地依赖；夹具只拷这几份，避免整棵 src 进来。
  for (const rel of ['src/profiles/paths.mjs', 'src/profiles/factory.mjs']) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.copyFileSync(path.join(root, rel), path.join(repo, rel));
  }
  // 权威源：profiles/（平台、Agent 平台、能力、方案）+ artifacts/dsh（生成 patch 的产物）。
  fs.cpSync(path.join(root, 'profiles'), path.join(repo, 'profiles'), { recursive: true });
  fs.cpSync(path.join(root, 'artifacts/dsh'), path.join(repo, 'artifacts/dsh'), { recursive: true });
  fs.cpSync(parserRoot, path.join(repo, 'node_modules/yaml'), { recursive: true });
  fs.mkdirSync(path.join(home, 'profiles/web'), { recursive: true });
  const patchFile = path.join(home, 'profiles/web/cordis.patch.yml');
  fs.writeFileSync(patchFile, patch);
  fs.writeFileSync(path.join(home, 'profiles/web/package.json'), JSON.stringify({
    name: 'fixture-profile', dependencies: { existing: '1.0.0' },
    dsh: { profile: { bundles: ['existing'] } },
  }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  Object.assign(env, { PATH: path.dirname(process.execPath), DSH_HOME: home, HOME: home, USERPROFILE: home, QQ_BRIDGE_SKIP_DSH_INSTALL: '1' });
  const run = (profile = 'web', extraEnv = {}) => spawnSync(process.execPath, [path.join(repo, 'scripts/setup-dsh.mjs'), profile], {
    env: { ...env, ...extraEnv }, cwd: repo, encoding: 'utf8', timeout: 15000,
  });
  return { repo, home, patchFile, run };
}

function test(name, fn) {
  try { fn(); console.log(`PASS ${name}`); }
  catch (error) { failures++; console.error(`FAIL ${name}: ${error.message}`); }
}

try {
  test('shared inserts, quoted IDs, flow YAML and unrelated nested arrays survive repeat setup', () => {
    const source = `# user patch\n- insert:\n    - id: mcp-bridge\n      name: old\n    - id: custom\n      name: custom-plugin\n      config:\n        empty:\n          []\n        nested:\n          - id: mcp-platform\n            value: keep\n- insert:\n    - id: 'mcp-platform' # user entry\n      name: old\n- {insert: [{id: mcp-bridge, name: old}]}\n`;
    const f = fixture('structured', source);
    const originalCustom = parseYaml(source)[0].insert[1];
    for (let i = 0; i < 2; i++) {
      const result = f.run();
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      const doc = parseYaml(fs.readFileSync(f.patchFile, 'utf8'));
      const entries = doc.flatMap((op) => op.insert || []);
      assert.deepEqual(entries.find((entry) => entry.id === 'custom'), originalCustom, '无关条目必须原样保留');
      for (const id of ['mcp-bridge', 'mcp-platform']) {
        assert.equal(entries.filter((entry) => entry.id === id).length, 1, `${id} 重复`);
      }
      const platformEntry = entries.find((entry) => entry.id === 'mcp-platform');
      assert.equal(platformEntry.config.toolCallTimeoutMs, 725000, 'mcp-platform 必须带长超时');
      assert.equal(platformEntry.config.serverName, 'qq', 'mcp-platform 的 serverName 必须等于活跃平台 id（工具前缀才对得上）');
      assert.equal(path.basename(entries.find((entry) => entry.id === 'mcp-bridge').config.args[0]), 'bridge.mjs', 'mcp-bridge 必须指向 bridge.mjs');
      assert.equal(path.basename(platformEntry.config.args[0]), 'platform.mjs', 'mcp-platform 必须指向 platform.mjs');
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(f.home, 'profiles/web/package.json')));
    assert.equal(pkg.dependencies.existing, '1.0.0');
    assert.deepEqual(pkg.dsh.profile.bundles, ['existing', 'qq-agent-presets']);
  });

  test('legacy root [] is repaired without altering literal strings', () => {
    const f = fixture('legacy', `[]\n- insert:\n    - id: custom\n      name: custom\n      config:\n        text: |\n          []\n          keep me\n`);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parseYaml(fs.readFileSync(f.patchFile, 'utf8'))[0].insert[0].config.text, '[]\nkeep me\n');
  });

  test('malformed patch fails before replacing user configuration or presets', () => {
    const source = '- insert: [broken\n';
    const f = fixture('malformed', source);
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.equal(fs.readFileSync(f.patchFile, 'utf8'), source);
    assert.equal(fs.existsSync(path.join(f.home, '.agent-presets')), false);
  });

  test('profile traversal is rejected before filesystem changes', () => {
    const f = fixture('traversal');
    const result = f.run('../../escape');
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(f.home, 'escape')), false);
    assert.equal(fs.existsSync(path.join(f.home, '.agent-presets')), false);
  });

  test('existing session state, DSH settings and non-link plugin directory remain untouched', () => {
    const f = fixture('preserve', '[]\n');
    fs.mkdirSync(path.join(f.repo, 'state'), { recursive: true });
    const stateFile = path.join(f.repo, 'state/sessions.json');
    const sessions = '{"sessions":{"qq:group:1":"sid-1"},"sessionPolicies":{}}\n';
    fs.writeFileSync(stateFile, sessions);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), sessions);
    const blocker = fixture('plugin-conflict', '[]\n');
    fs.mkdirSync(path.join(blocker.home, 'plugins/qq-agent-presets'), { recursive: true });
    fs.writeFileSync(path.join(blocker.home, 'plugins/qq-agent-presets/keep.txt'), 'keep');
    assert.notEqual(blocker.run().status, 0);
    assert.equal(fs.readFileSync(path.join(blocker.home, 'plugins/qq-agent-presets/keep.txt'), 'utf8'), 'keep');
  });

  if (process.platform === 'win32') test('Windows runs the npm .cmd shim with literal profile arguments', () => {
    const f = fixture('windows-cli');
    const bin = path.join(f.repo, 'bin');
    fs.mkdirSync(bin);
    const capture = path.join(bin, 'called.json');
    const cli = path.join(bin, 'fake-dsh.mjs');
    fs.writeFileSync(cli, `import fs from 'node:fs'; fs.writeFileSync(process.env.QQ_TEST_CAPTURE, JSON.stringify({args: process.argv.slice(2), home: process.env.DSH_HOME}));\n`);
    fs.writeFileSync(path.join(bin, 'dsh.cmd'), `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`);
    const profile = 'test&name%CD%!';
    const result = f.run(profile, {
      PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
      QQ_BRIDGE_SKIP_DSH_INSTALL: '0', QQ_TEST_CAPTURE: capture,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(capture), `CLI was not invoked: ${result.stdout}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(capture)), { args: ['plugin', '--profile', profile, 'install'], home: f.home });
  });
} finally {
  // Resolve the exact fixture root before removing this test's temporary files.
  assert.equal(path.dirname(path.resolve(sandbox)), path.resolve(os.tmpdir()));
  fs.rmSync(sandbox, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
