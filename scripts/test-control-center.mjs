// 控制中心离线测试：SnowLuma 目录识别 / 数据迁移 / 更新检查 / HTTP 鉴权 / 子进程管理 / 合规不变量。
// 全部在临时目录里用假的 SnowLuma 目录和假的桥接脚本完成：不启动真实桥接、不启动真实 SnowLuma、不联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { inspectSnowLumaDir, migrateSnowLumaData, checkSnowLumaUpdate, snowlumaLaunchSpec, migrationWarning, snowlumaDataSummary } from '../src/launcher/snowluma-install.mjs';
import { compareVersions } from '../src/lib/version.mjs';
import { once } from 'node:events';
import { prepareSuccessor, RESTART_EXIT, restartMode } from '../src/lib/bridge-restart.mjs';
import { createLogStore } from '../src/observability/log-store.mjs';
import { startStandalone } from '../src/launcher/standalone.mjs';
import { createManagedProcess } from '../src/launcher/managed-process.mjs';
import { startControlCenter } from '../src/launcher/control-center.mjs';
import { CONFIG_VERSION } from '../src/config/platforms.mjs';
// 不碰真实 NapCat 目录（macOS 上读 QQ 沙盒容器会弹授权窗并卡住测试）
process.env.QQ_BRIDGE_NAPCAT_HOME ||= path.join(os.tmpdir(), 'qq-bridge-test-no-napcat');

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-cc-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 拿一个「刚才还空着」的端口：绑 0 再关掉。用来构造「SnowLuma 没在跑」的目录，
 *  避免测试受本机真实 SnowLuma 占用默认 6099 的影响（那会让迁移守卫误判 409）。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeSnowLuma(dir, version, { full = true, files = {} } = {}) {  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@snowluma/runtime', version }));
  fs.writeFileSync(path.join(dir, 'index.mjs'), '');
  fs.writeFileSync(path.join(dir, 'launcher.bat'), '@echo off\r\necho fake snowluma\r\n');
  if (full) fs.writeFileSync(path.join(dir, 'node.exe'), '');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

test('识别 SnowLuma 目录：版本、完整版/Lite、WebUI 端口、已配置账号；非 SnowLuma 目录拒绝', () => {
  const d = tmp();
  const full = fakeSnowLuma(path.join(d, 'full'), '1.14.22', { files: { 'config/runtime.json': JSON.stringify({ webuiPort: 6001 }), 'config/onebot_10001.json': '{}' } });
  const i = inspectSnowLumaDir(full);
  assert.equal(i.ok, true);
  assert.equal(i.version, '1.14.22');
  assert.equal(i.edition, 'full');
  assert.equal(i.webui.port, 6001);
  assert.deepEqual(i.accounts, ['10001']);
  const lite = inspectSnowLumaDir(fakeSnowLuma(path.join(d, 'lite'), '1.14.22', { full: false }));
  assert.equal(lite.edition, 'lite');
  assert.equal(lite.webui.port, 5099);
  fs.mkdirSync(path.join(d, 'other'));
  fs.writeFileSync(path.join(d, 'other', 'package.json'), JSON.stringify({ name: 'something-else' }));
  assert.equal(inspectSnowLumaDir(path.join(d, 'other')).ok, false);
  assert.equal(inspectSnowLumaDir(path.join(d, 'missing')).ok, false);
  assert.equal(inspectSnowLumaDir('').ok, false);
});

test('版本比较', () => {
  assert.equal(compareVersions('1.14.22', '1.14.3'), 1);
  assert.equal(compareVersions('v1.15.0', '1.14.99'), 1);
  assert.equal(compareVersions('1.14.22', '1.14.22'), 0);
  assert.equal(compareVersions('1.14.2', '1.14.22'), -1);
});

test('启动方式：按发行包自带的 launcher.bat 原样运行，不改任何文件', () => {
  const d = fakeSnowLuma(path.join(tmp(), 's'), '1.14.22');
  const spec = snowlumaLaunchSpec(inspectSnowLumaDir(d));
  assert.equal(spec.cwd, d);
  if (process.platform === 'win32') assert.deepEqual(spec.args.slice(-1), ['launcher.bat']);
  assert.ok(snowlumaLaunchSpec({ ok: false, error: 'x' }).error);
});

test('更新数据迁移：先备份，只复制 config/ 与 data/，不碰程序文件；新目录已有的数据改名保留', () => {
  const d = tmp();
  const from = fakeSnowLuma(path.join(d, 'old'), '1.14.22', { files: {
    'config/onebot_10001.json': '{"token":"fake"}', 'config/webui.json': '{}', 'data/10001/db.bin': 'x', 'logs/a.log': 'l', 'native/snowluma-win32-x64.node': 'OLD-NATIVE',
  } });
  const to = fakeSnowLuma(path.join(d, 'new'), '1.14.23', { files: { 'native/snowluma-win32-x64.node': 'NEW-NATIVE', 'config/runtime.json': '{"webuiPort":5099}' } });
  const r = migrateSnowLumaData({ fromDir: from, toDir: to, backupRoot: path.join(d, 'backups') });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.dirs, ['config', 'data']);
  assert.equal(fs.readFileSync(path.join(to, 'config', 'onebot_10001.json'), 'utf8'), '{"token":"fake"}');
  assert.equal(fs.readFileSync(path.join(to, 'data', '10001', 'db.bin'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(to, 'native', 'snowluma-win32-x64.node'), 'utf8'), 'NEW-NATIVE', '新版本的程序文件不被覆盖');
  assert.ok(!fs.existsSync(path.join(to, 'logs')), '默认不迁移 logs');
  assert.ok(fs.existsSync(path.join(r.backupDir, 'config', 'onebot_10001.json')), '已备份');
  assert.ok(r.keptInNewDir.some((n) => n.startsWith('config.before-migrate-')), '新目录原有 config 改名保留');
  assert.ok(fs.existsSync(path.join(from, 'config', 'onebot_10001.json')), '旧目录原样保留');
});

test('更新数据迁移：拒绝降级、拒绝同一目录、拒绝无效目录', () => {
  const d = tmp();
  const a = fakeSnowLuma(path.join(d, 'a'), '1.14.22', { files: { 'config/x.json': '{}' } });
  const b = fakeSnowLuma(path.join(d, 'b'), '1.14.10');
  assert.match(migrateSnowLumaData({ fromDir: a, toDir: b, backupRoot: d }).error, /低于/);
  assert.match(migrateSnowLumaData({ fromDir: a, toDir: a, backupRoot: d }).error, /同一个/);
  assert.match(migrateSnowLumaData({ fromDir: a, toDir: path.join(d, 'nope'), backupRoot: d }).error, /新目录无效/);
});

test('检查更新：只读 GitHub 的 latest release，给出该下载的完整版文件名', async () => {
  const fakeFetch = async () => ({ ok: true, json: async () => ({ tag_name: 'v1.15.0', html_url: 'https://github.com/SnowLuma/SnowLuma/releases/tag/v1.15.0', published_at: '2026-11-01T00:00:00Z', body: 'notes', assets: [{ name: 'SnowLuma-v1.15.0-win-x64-lite.zip' }, { name: 'SnowLuma-v1.15.0-win-x64.zip' }] }) });
  // 这个用例只有 Windows 的发行包：按 Windows 断言（Linux / 按架构的建议见 test-linux-support.mjs）
  const r = await checkSnowLumaUpdate('1.14.22', { fetchImpl: fakeFetch, platform: 'win32', arch: 'x64' });
  assert.equal(r.updateAvailable, true);
  assert.equal(r.latest, '1.15.0');
  assert.equal(r.suggestedAsset, 'SnowLuma-v1.15.0-win-x64.zip', '推荐完整版而不是 Lite');
});

test('独立启动的桥接在旧进程释放 IPC 后才接管，入口加载失败保留旧进程', async () => {
  assert.equal(restartMode({ parent: 123 }), 'standalone');
  assert.equal(restartMode({ supervisor: 'batch' }), 'managed');
  assert.equal(restartMode({ supervisor: 'control' }), 'managed');
  assert.equal(restartMode({ parent: 42, lock: { pid: 42 }, settings: { autoRestartBridge: true } }), 'managed');
  const d = tmp();
  const entry = path.join(d, 'next.mjs');
  const next = path.join(d, 'active');
  try {
    await assert.rejects(prepareSuccessor(entry, d));
    const lib = new URL('../src/lib/bridge-restart.mjs', import.meta.url).href;
    fs.writeFileSync(entry, `import { waitForPredecessor } from ${JSON.stringify(lib)};
      import fs from 'node:fs';
      await waitForPredecessor();
      fs.writeFileSync('active', String(process.pid));`);
    const child = await prepareSuccessor(entry, d);
    const done = once(child, 'exit');
    assert.equal(fs.existsSync(next), false);
    child.disconnect();
    assert.equal((await done)[0], 0);
    assert.equal(Number(fs.readFileSync(next)), child.pid);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('托管进程显式重启不依赖故障恢复开关，不增加崩溃计数', async () => {
  const d = tmp();
  const entry = path.join(d, 'managed.mjs');
  let starts = 0;
  fs.writeFileSync(entry, 'if (process.argv[2] === "1") process.exit(' + RESTART_EXIT + '); setInterval(() => {}, 500);');
  const service = createManagedProcess({
    name: 'bridge', store:createLogStore({root:path.join(d,'logs'),control:true}), requestedRestartCode: RESTART_EXIT,
    resolveLaunch: () => ({ command: process.execPath, args: [entry, String(++starts)], cwd: d }),
  });
  try {
    service.setAutoRestart(false);
    const first = service.start();
    assert.equal(first.ok, true);
    for (let i = 0; i < 80 && starts < 2; i++) await sleep(50);
    assert.equal(starts, 2);
    assert.ok(service.running);
    assert.notEqual(service.snapshot().pid, first.pid);
    assert.equal(service.snapshot().restarts, 0);
  } finally {
    await service.stop();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('子进程管理：捕获输出、脱敏、按需自动重启、停止', async () => {
  const d = tmp();
  const script = path.join(d, 'child.mjs');
  fs.writeFileSync(script, "console.log('hello password=hunter2'); console.error('oops'); setTimeout(() => process.exit(Number(process.env.CODE ?? 0)), 150);");
  let code = '3';
  const store = createLogStore({ root:path.join(d,'logs'), control:true });
  const p = createManagedProcess({
    name: 't', store,
    redact: (s) => s.replace(/password=\S+/, 'password=***'),
    resolveLaunch: () => ({ command: process.execPath, args: [script], cwd: d, env: { CODE: code } }),
    shouldRestart: ({ code: c }) => c !== 0,
  });
  assert.equal(p.start().ok, true);
  assert.equal(p.start().ok, false, '不重复启动');
  await sleep(700);
  const lines = (await store.query()).rows.map(l => l.channel+':'+l.message);
  assert.ok(lines.includes('stdout:hello password=***'), lines.join('|'));
  assert.ok(lines.includes('stderr:oops'));
  assert.ok(p.snapshot().restartPending, '非零退出后排队自动重启');
  code = '0';
  await p.stop();
  assert.equal(p.snapshot().restartPending, false, 'stop 取消待重启');
  assert.ok(fs.readdirSync(path.join(d, 'logs')).length >= 1, '日志落盘');
  // 长时间运行的进程可以被停止
  fs.writeFileSync(script, 'setInterval(() => {}, 1000);');
  p.start();
  await sleep(300);
  assert.equal(p.running, true);
  const s = await p.stop();
  assert.equal(s.ok, true);
  assert.equal(p.running, false);
});

test('采集保留原行与来源时间，未知级别不能按通道判断', async () => {
  const d = tmp();
  const script = path.join(d, 'clock.mjs');
  fs.writeFileSync(script, [
    "console.log('12:34:56 [bridge] hello');",
    "console.log('12:34:56 你好，今天吃什么');",
    'console.error(\'12:35:01 [bridge] 出错了\');',
    "console.log(JSON.stringify({ pl: 1, seq: 1, time: 1796400021381, level: 'warn', msg: '上游连接失败' }));",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const store = createLogStore({ root:path.join(d,'logs'), control:true });
  const p = createManagedProcess({ name: 'clock', store, resolveLaunch: () => ({ command: process.execPath, args: [script], cwd: d }) });
  assert.equal(p.start().ok, true);
  await sleep(800);
  p.note('启动完成');
  try {
    const {rows} = await store.query({source:'clock'});
    const item = rows.find(row=>row.message === '[bridge] hello');
    assert.equal(item.raw,'12:34:56 [bridge] hello');
    assert.equal(new Date(item.time).toTimeString().slice(0,8),'12:34:56');
    assert.ok(rows.some(row=>row.message === '12:34:56 你好，今天吃什么'));
    const json = rows.find(row=>row.message==='上游连接失败');
    assert.equal(Date.parse(json.time),1796400021381);
    assert.equal(json.level,'WARN');
    assert.equal(rows.find(row=>row.channel==='stderr').level,'UNKNOWN');
  } finally { await p.stop(); await store.close(); }
  const history = createLogStore({root:path.join(d,'logs'),control:true});
  assert.equal((await history.query({source:'clock'})).rows.filter(row=>row.raw?.includes('[bridge] hello')).length,1);
  await history.close();
});

// ── 控制中心 HTTP（临时项目根目录 + 假桥接）──────────────────────────────────

function req(port, method, route, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request({ host: '127.0.0.1', port, path: route, method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: res.statusCode, body: j, text: b, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(data);
  });
}

/** 控制中心测试的最小 config.json：平台段必须存在（读侧只认当前形状）。 */
const BASE_CONFIG = {
  platforms: {
    active: { user: 'qq', agent: 'dsh' },
    users: { qq: { account: '10001', transport: { wsUrl: 'ws://127.0.0.1:3001' }, options: {} } },
    agents: { dsh: { endpoint: { baseUrl: 'http://127.0.0.1:19387', authToken: 'test' }, options: {} } },
  },
};

function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergeConfig(base[key] ?? {}, value)
      : value;
  }
  return out;
}

async function withCenter(fn, { config = null } = {}) {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ version: '9.9.9-test' }));
  fs.mkdirSync(path.join(d, 'node_modules'));
  if (config) fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(mergeConfig(BASE_CONFIG, config)));
  const fake = path.join(d, 'fake-bridge.mjs');
  fs.writeFileSync(fake, "console.log('fake bridge up'); if (process.env.QQ_BRIDGE_SUPERVISED) process.exit(9); setInterval(() => {}, 1000);");
  const cc = await startControlCenter({ open: false, port: 0, root: d, bridgeEntry: fake, installSignalHandlers: false, exitOnShutdown: false, log: () => {} });
  const T = { 'x-control-token': cc.token };
  try { await fn({ cc, d, T, port: cc.port }); } finally { await cc.shutdown('test'); }
}

test('控制中心：启动时不会启动桥接或 SnowLuma；页面无需令牌、接口需要令牌', async () => {
  await withCenter(async ({ cc, port, T }) => {
    assert.equal(cc.bridge.running, false);
    assert.equal(cc.snowluma.running, false);
    const page = await req(port, 'GET', '/');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('qq-bridge 控制中心'));
    assert.equal((await req(port, 'GET', '/api/state')).status, 401);
    assert.equal((await req(port, 'GET', '/api/state', { headers: { 'x-control-token': 'wrong' } })).status, 401);
    const st = await req(port, 'GET', '/api/state', { headers: T });
    assert.equal(st.status, 200);
    assert.equal(st.body.health.config.exists, false, '未部署也能打开');
  });
});

test('控制中心：与控制台共用 /shared/tokens.css 与 theme-boot.js（同一份文件，不是拷贝）', async () => {
  await withCenter(async ({ port }) => {
    const css = await req(port, 'GET', '/shared/tokens.css');
    assert.equal(css.status, 200);
    assert.match(css.headers['content-type'], /^text\/css/);
    assert.equal(css.text, fs.readFileSync(path.join(root, 'public', 'console', 'css', 'tokens.css'), 'utf8'));

    const visited = new Set();
    async function checkModule(pathname) {
      if (visited.has(pathname)) return;
      visited.add(pathname);
      const asset = await req(port, 'GET', pathname);
      assert.equal(asset.status, 200, pathname);
      assert.match(asset.headers['content-type'], /javascript/);
      for (const [,dep] of asset.text.matchAll(/^import .* from ['"](.+?)['"]/gm)) {
        await checkModule(new URL(dep,'http://localhost'+pathname).pathname);
      }
    }
    await checkModule('/control-center/app.js');
    assert.ok(visited.has('/shared/components/terminal/terminal.js'));
    const html = await req(port,'GET','/');
    for (const [,href] of html.text.matchAll(/href="(\/shared\/[^"]+\.css)"/g)) {
      assert.equal((await req(port,'GET',href)).status,200,href);
    }
    const boot = await req(port, 'GET', '/shared/theme-boot.js');
    assert.equal(boot.status, 200);
    assert.match(boot.headers['content-type'], /javascript/);
    assert.equal(boot.text, fs.readFileSync(path.join(root, 'public', 'console', 'js', 'theme-boot.js'), 'utf8'));
  });
});

test('控制中心：拒绝外部 Host、跨站 Origin、非 JSON 请求', async () => {
  await withCenter(async ({ port, T }) => {
    assert.equal((await req(port, 'GET', '/api/state', { headers: { ...T, host: 'evil.example:80' } })).status, 403);
    assert.equal((await req(port, 'POST', '/api/bridge/start', { body: {}, headers: { ...T, origin: 'http://evil.example' } })).status, 403);
    const nonJson = await new Promise((resolve) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/api/bridge/start', method: 'POST', headers: { ...T, 'content-type': 'text/plain' } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.end('x');
    });
    assert.equal(nonJson, 415);
  });
});

test('控制中心：没有 config.json 时点「启动桥接」给出原因，不会启动', async () => {
  await withCenter(async ({ cc, port, T }) => {
    const r = await req(port, 'POST', '/api/bridge/start', { body: {}, headers: T });
    assert.equal(r.body.ok, false);
    assert.match(r.body.error, /config\.json/);
    assert.equal(cc.bridge.running, false);
  });
});

test('控制中心：有配置时启动/停止桥接，日志可读', async () => {
  await withCenter(async ({ cc, port, T }) => {
    const s = await req(port, 'POST', '/api/bridge/start', { body: {}, headers: T });
    assert.equal(s.body.ok, true, JSON.stringify(s.body));
    await sleep(500);
    const logs = await req(port, 'POST', '/api/ops/logs/query', { headers:T, body:{} });
    assert.ok(logs.body.rows.some((l) => l.message === 'fake bridge up'), JSON.stringify(logs.body.rows.map((l) => l.message)));
    const stop = await req(port, 'POST', '/api/bridge/stop', { body: {}, headers: T });
    assert.equal(stop.body.ok, true);
    assert.equal(cc.bridge.running, false);
  }, { config: { consolePort: 1 } });
});

test('控制中心：命令行是固定命令集，不能执行任意程序', async () => {
  await withCenter(async ({ cc, d, port, T }) => {
    const marker = path.join(d, 'pwned.txt');
    for (const text of [`pwsh -c "New-Item ${marker}"`, `cmd /c echo x > ${marker}`, 'node -e "process.exit()"', '$(whoami)']) {
      const r = await req(port, 'POST', '/api/command', { body: { text }, headers: T });
      assert.equal(r.body.result.ok, false, text);
    }
    assert.equal(fs.existsSync(marker), false);
    await req(port, 'POST', '/api/command', { body: { text: 'help' }, headers: T });
    const logs = await req(port, 'POST', '/api/ops/logs/query', { headers:T, body:{} });
    assert.ok(logs.body.rows.some((l) => l.message.includes('不是系统终端')));
    assert.ok(logs.body.rows.some((l) => l.message.includes('未知命令')));
    assert.equal(cc.bridge.running, false);
  });
});

test('控制中心：选择 SnowLuma 目录不会启动它；无效目录拒绝；运行中不能迁移', async () => {
  await withCenter(async ({ cc, d, port, T }) => {
    const bad = await req(port, 'POST', '/api/snowluma/select', { body: { dir: path.join(d, 'nothing') }, headers: T });
    assert.equal(bad.status, 400);
    const sl = fakeSnowLuma(path.join(d, 'SnowLuma'), '1.14.22', { files: { 'config/runtime.json': JSON.stringify({ webuiPort: 1 }) } });
    const ok = await req(port, 'POST', '/api/snowluma/select', { body: { dir: sl }, headers: T });
    assert.equal(ok.body.ok, true);
    assert.equal(cc.snowluma.running, false, '选择目录不等于启动');
    const st = await req(port, 'GET', '/api/state', { headers: T });
    assert.equal(st.body.snowluma.info.version, '1.14.22');
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'state', 'control-center.json'), 'utf8')).snowlumaDir, sl);
  });
});

test('控制中心：选择目录时同步 config.json 的用户侧平台 homeDir（落成当前配置版本、保留其他字段）', async () => {
  await withCenter(async ({ d, port, T }) => {
    const sl = fakeSnowLuma(path.join(d, 'SnowLuma'), '1.14.22', { files: { 'config/runtime.json': JSON.stringify({ webuiPort: 1 }) } });
    const r = await req(port, 'POST', '/api/snowluma/select', { body: { dir: sl }, headers: T });
    assert.equal(r.body.homeDirSynced, true);
    const cfg = JSON.parse(fs.readFileSync(path.join(d, 'config.json'), 'utf8'));
    // 夹具是当前形状：控制中心写回时只补 homeDir，其它字段一律不动。
    assert.equal(cfg.configVersion, CONFIG_VERSION);
    assert.equal(cfg.snowluma, undefined, '不出现顶层 snowluma 键');
    assert.deepEqual(cfg.platforms.active, { user: 'qq', agent: 'dsh' });
    assert.equal(cfg.platforms.users.qq.transport.homeDir, sl);
    assert.equal(cfg.platforms.users.qq.transport.wsUrl, 'ws://127.0.0.1:3001');
    // owner 的写法是输入自由：写回不改写用户写的裸号，归一化发生在读取时。
    assert.equal(cfg.owner, 12345678);
  }, { config: { owner: 12345678, platforms: { users: { qq: { transport: { wsUrl: 'ws://127.0.0.1:3001' } } } } } });
});

// ── 合规不变量（SnowLuma EULA v1.1 §5.4）─────────────────────────────────────
test('L6：AI 可达的代码里没有 SnowLuma 进程控制；控制中心不下载/不解压/不自动启动 SnowLuma', () => {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const code = (p) => read(p).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  for (const f of ['src/bridge-runtime.js', 'src/mcp/bridge.mjs', 'src/mcp/platform.mjs', 'src/bridge-extensions.js']) {
    const c = code(f);
    for (const bad of ['launcher.bat', 'snowlumaLaunchSpec', 'launcher/', 'start_snowluma', 'stop_snowluma', 'napcatLaunchSpec', 'napcat-launch', '--no-sandbox']) {
      assert.ok(!c.includes(bad), `${f} 不得包含「${bad}」（AI 可达路径不得控制 SnowLuma 进程）`);
    }
  }
  const install = code('src/launcher/snowluma-install.mjs');
  for (const bad of ['browser_download_url', 'Expand-Archive', 'unzip', "'tar'", 'createWriteStream']) {
    assert.ok(!install.includes(bad), `snowluma-install.mjs 不得包含「${bad}」（不下载/不解压 SnowLuma 发行包）`);
  }
  const cc = code('src/launcher/control-center.mjs');
  // 启动 SnowLuma 只能出现在 HTTP 处理（/api/snowluma/start）与固定命令 snowluma start 里。
  // 第三处是「接入后端开启卡」（/api/backends/snowluma/on，同样只由用户点击触发）
  const starts = cc.split('\n').filter((l) => l.includes('snowluma.start('));
  assert.equal(starts.length, 3, starts.join('\n'));
  assert.ok(cc.includes('shouldRestart: () => false, // 不自动拉起 NapCat'), 'NapCat 崩溃后不自动重启');
  const napStarts = cc.split('\n').filter((l) => l.includes('napcat.start('));
  assert.equal(napStarts.length, 3, `NapCat 只能经 /api/napcat/start、固定命令、开启卡启动：\n${napStarts.join('\n')}`);
  assert.ok(cc.includes("shouldRestart: () => false, // 不自动拉起 SnowLuma"), 'SnowLuma 崩溃后不自动重启');
});

test('控制中心：「打开桥接控制台」在桥接卡片里（启停与重启之后），令牌只经鉴权的 POST 交给页面', async () => {
  const html = fs.readFileSync(path.join(root, 'public', 'control-center', 'index.html'), 'utf8') + '\n' + fs.readFileSync(path.join(root, 'public', 'control-center', 'app.js'), 'utf8');
  const head = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.ok(!head.includes('打开桥接控制台'), '顶栏不再放这个按钮');
  const iToggle = html.indexOf('id="bridgeToggle"'); const iRestart = html.indexOf('id="bridgeRestart"'); const iOpen = html.indexOf('id="consoleOpen"');
  assert.ok(iToggle > 0 && iToggle < iRestart && iRestart < iOpen, '按钮顺序：启动/停止 → 重启 → 打开桥接控制台');
  assert.ok(!html.includes('id="bridgeStart"') && !html.includes('id="bridgeStop"'), '启停合并成一个按钮，不再有两个 id');
  assert.ok(html.includes('id="consoleManual"'), '保留手动输入令牌的入口');
  assert.ok(!/localStorage\.setItem\([^)]*console/i.test(html), '控制中心页面不保存桥接令牌');
  await withCenter(async ({ port, T }) => {
    assert.equal((await req(port, 'POST', '/api/bridge/console-link', { body: {} })).status, 401, '没有控制中心令牌拿不到');
    assert.equal((await req(port, 'GET', '/api/bridge/console-link', { headers: T })).body?.url, undefined, 'GET 不给令牌');
    const r = await req(port, 'POST', '/api/bridge/console-link', { body: {}, headers: T });
    assert.equal(r.body.ok, true);
    assert.equal(r.body.url, 'http://127.0.0.1:3456/?token=fake-console-token-0123456789');
    assert.equal(r.body.auto, true);
  }, { config: { consolePort: 3456, consoleToken: 'fake-console-token-0123456789' } });
  await withCenter(async ({ port, T }) => {
    const r = await req(port, 'POST', '/api/bridge/console-link', { body: {}, headers: T });
    assert.equal(r.body.auto, false, '没有令牌时退回手动输入');
    assert.equal(r.body.url, 'http://127.0.0.1:3100/');
  }, { config: {} });
});

test('桥接控制台 401 门页：public/console/gate/ 整页文档、外链脚本、保留 hash、支持手动入口', () => {
  const gateDir = path.join(root, 'public', 'console', 'gate');
  const page = fs.readFileSync(path.join(gateDir, 'index.html'), 'utf8');
  assert.match(page, /<title>[^<]*需要令牌[^<]*<\/title>/);
  assert.ok(/^<!doctype html>/i.test(page.trim()), '门页是完整文档（不是控制台片段）');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(page), '门页不内联脚本（CSP 无 unsafe-inline）');
  assert.match(page, /<script src="\/console\/gate\/gate\.js"><\/script>/, '门页脚本外链且与页面同目录');
  assert.match(page, /href="\/console\/css\/tokens\.css"/, '门页复用控制台色板');
  assert.match(page, /href="\/console\/gate\/gate\.css"/, '门页私有样式与页面同目录');
  const js = fs.readFileSync(path.join(gateDir, 'gate.js'), 'utf8');
  assert.match(js, /location\.hash/, '记住上一页 hash');
  assert.match(js, /'\/\?token=' \+ encodeURIComponent\(value\) \+ hash/, '令牌拼回 URL 时带上 hash');
  assert.ok(!/localStorage/.test(js), '门页不保存令牌（浏览器只靠 HttpOnly cookie）');
  assert.ok(!/reauth/.test(js), '没有 reauth 中转（前端不再自带令牌，也就不存在令牌失效循环）');
  assert.match(js, /history\.replaceState/, '失效令牌从地址栏抹掉（hash 保留）');
  const src = fs.readFileSync(path.join(root, 'src', 'bridge-runtime.js'), 'utf8');
  assert.ok(!src.includes('<title>需要令牌</title>'), 'bridge.js 不再内联登录页 HTML');
  assert.match(src, /'console', 'gate', 'index\.html'/, '401 读取静态门页');
  assert.match(src, /Set-Cookie/, '鉴权成功后种 cookie（刷新不再回门页）');
  assert.match(src, /HttpOnly; SameSite=Strict/, 'cookie 脚本读不到、跨站不带');
  assert.match(src, /Max-Age=2592000/, 'cookie 30 天滑动续期');
  assert.ok(!src.includes('forceGate'), '没有「强制回门页」分支：令牌只有 cookie 与请求头两个来源');
  assert.match(src, /const cookieToken = readConsoleCookie\(\);/, 'cookie 对页面与同源 API 一视同仁');
  assert.match(js, /令牌无效或已更换/, '门页说明令牌为什么不可用');
  const apiSrc = fs.readFileSync(path.join(root, 'public', 'console', 'js', 'api.js'), 'utf8');
  assert.ok(!/prompt\(/.test(apiSrc), '控制台不再用原生 prompt 要令牌（与门页重复）');
  assert.ok(!/localStorage/.test(apiSrc), '前端不保存令牌');
  assert.match(apiSrc, /location\.replace\('\/' \+/, 'API 401 统一回门页');
});

test('NapCat 自动登录设置：读 webui.json 的 autoLoginAccount，结果缓存 10 分钟（避免反复触发 macOS「访问其他 App 的数据」）', async () => {
  const { napcatAutoLoginAccount } = await import('../src/launcher/napcat-launch.mjs');
  const home = tmp();
  let reads = 0;
  const read = () => { reads += 1; return JSON.stringify({ autoLoginAccount: '10001' }); };
  assert.equal(napcatAutoLoginAccount({ napcatHome: home }, { now: 0, read }), '10001');
  assert.equal(napcatAutoLoginAccount({ napcatHome: home }, { now: 60_000, read }), '10001');
  assert.equal(reads, 1, '10 分钟内只读一次');
  assert.equal(napcatAutoLoginAccount({ napcatHome: home }, { now: 11 * 60_000, read: () => { reads += 1; throw Object.assign(new Error('x'), { code: 'EPERM' }); } }), '', '读不了就当没设置');
  assert.equal(reads, 2);
});

test('换 SnowLuma 目录前的迁移提醒：旧目录有账号配置或 WebUI 密码、新目录两样都没有时才提醒', () => {
  const d = tmp();
  const old = fakeSnowLuma(path.join(d, 'old'), '1.14.22', { files: { 'config/onebot_10001.json': '{}', 'config/webui.json': '{}', 'data/10001/x': 'x' } });
  const fresh = fakeSnowLuma(path.join(d, 'new'), '2.0.3');
  assert.deepEqual(snowlumaDataSummary(old), { accounts: ['10001'], webui: true, data: true });
  assert.deepEqual(snowlumaDataSummary(fresh), { accounts: [], webui: false, data: false });
  const w = migrationWarning({ oldDir: old, newDir: fresh });
  assert.ok(w, '新目录是空的：要提醒');
  assert.match(w.text, /1 个账号的 OneBot 配置、WebUI 登录密码、运行数据/);
  assert.match(w.text, /更新助手/);
  assert.equal(migrationWarning({ oldDir: old, newDir: old }), null, '同一个目录不提醒');
  assert.equal(migrationWarning({ oldDir: '', newDir: fresh }), null, '第一次选目录不提醒');
  assert.equal(migrationWarning({ oldDir: path.join(d, 'gone'), newDir: fresh }), null, '旧目录已不存在不提醒');
  const emptyOld = fakeSnowLuma(path.join(d, 'emptyOld'), '1.14.22');
  assert.equal(migrationWarning({ oldDir: emptyOld, newDir: fresh }), null, '旧目录本来就没数据不提醒');
  const migrated = fakeSnowLuma(path.join(d, 'migrated'), '2.0.3', { files: { 'config/webui.json': '{}' } });
  assert.equal(migrationWarning({ oldDir: old, newDir: migrated }), null, '新目录已经有 WebUI 密码（已迁移过）不提醒');
  const onlyWebui = fakeSnowLuma(path.join(d, 'onlyWebui'), '1.14.22', { files: { 'config/webui.json': '{}' } });
  assert.ok(migrationWarning({ oldDir: onlyWebui, newDir: fresh }), '旧目录只有密码也要提醒');
});

test('控制中心：选择缺数据的新目录时先不切换、返回迁移提醒；确认「仍然切换」（force）后才切换；迁移后数据带着 WebUI 密码过去', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ version: '9.9.9-test' }));
  fs.mkdirSync(path.join(d, 'node_modules'));
  // 旧目录的 WebUI 端口显式指向一个刚空出来的端口：迁移守卫会看「该端口是否在监听」，
  // 用默认 6099 的话，本机真的开着 SnowLuma 时这里会误判成「运行中」而 409。
  const oldPort = await freePort();
  const old = fakeSnowLuma(path.join(d, 'sl-old'), '1.14.22', { files: { 'config/onebot_10001.json': '{}', 'config/webui.json': '{"passwordHash":"fake"}', 'config/runtime.json': JSON.stringify({ webuiPort: oldPort }) } });
  const fresh = fakeSnowLuma(path.join(d, 'sl-new'), '2.0.3');
  fs.mkdirSync(path.join(d, 'state'), { recursive: true });
  fs.writeFileSync(path.join(d, 'state', 'control-center.json'), JSON.stringify({ snowlumaDir: old }));
  const cc = await startControlCenter({ open: false, port: 0, root: d, bridgeEntry: path.join(d, 'nope.mjs'), installSignalHandlers: false, exitOnShutdown: false, log: () => {} });
  const T = { 'x-control-token': cc.token };
  const saved = () => JSON.parse(fs.readFileSync(path.join(d, 'state', 'control-center.json'), 'utf8')).snowlumaDir;
  try {
    const r1 = await req(cc.port, 'POST', '/api/snowluma/select', { body: { dir: fresh }, headers: T });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.needMigrate, true);
    assert.equal(r1.body.switched, false);
    assert.match(r1.body.warning, /新的随机 WebUI 密码/);
    assert.equal(path.resolve(saved()), path.resolve(old), '提醒时不切换');
    const mig = await req(cc.port, 'POST', '/api/snowluma/migrate', { body: { toDir: fresh }, headers: T });
    assert.equal(mig.body.ok, true, JSON.stringify(mig.body));
    assert.equal(fs.readFileSync(path.join(fresh, 'config', 'webui.json'), 'utf8'), '{"passwordHash":"fake"}', '迁移把 WebUI 密码一起带过去');
    assert.equal(path.resolve(saved()), path.resolve(fresh), '迁移后切到新目录');
    const another = fakeSnowLuma(path.join(d, 'sl-another'), '2.0.3');
    const r2 = await req(cc.port, 'POST', '/api/snowluma/select', { body: { dir: another }, headers: T });
    assert.equal(r2.body.needMigrate, true);
    const r3 = await req(cc.port, 'POST', '/api/snowluma/select', { body: { dir: another, force: true }, headers: T });
    assert.equal(r3.body.switched, true, '确认后照样可以直接切换');
    assert.equal(path.resolve(saved()), path.resolve(another));
  } finally { await cc.shutdown('test'); }
});

test('页面：选择目录收到迁移提醒时，先建议「去迁移」（填好新目录、打开更新助手），不迁移要再确认一次才带 force 切换', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'control-center', 'index.html'), 'utf8') + '\n' + fs.readFileSync(path.join(root, 'public', 'control-center', 'app.js'), 'utf8');
  const fn = html.slice(html.indexOf("$('snowUse').onclick"), html.indexOf("$('snowChange').onclick"));
  assert.match(fn, /if \(r\?\.needMigrate\)/);
  assert.match(fn, /'去迁移（推荐）'/);
  assert.match(fn, /\$\('migrateDir'\)\.value = r\.newDir/);
  assert.match(fn, /'仍然切换'/);
  assert.match(fn, /\{ dir, force: true \}/);
  assert.ok(fn.indexOf("'仍然切换'") < fn.indexOf('force: true'), '先确认再强制切换');
});

test('控制中心：服务注册表通用化（内置四项自动补齐、自定义服务可增删启停、日志与快照统一）', async () => {
  await withCenter(async ({ d, port, T }) => {
    const list = await req(port, 'GET', '/api/services', { headers: T });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.services.map((s) => s.id), ['bridge', 'platform', 'snowluma', 'napcat']);
    assert.ok(list.body.services.every((s) => s.builtin === true && s.kind && s.kindLabel));
    const saved = JSON.parse(fs.readFileSync(path.join(d, 'state', 'control-center.json'), 'utf8'));
    assert.equal(saved.services.length, 4, '内置服务写回设置，之后按配置走');

    const created = await req(port, 'POST', '/api/services', {
      headers: T,
      body: { id: 'zz-svc', name: '冒烟服务', command: process.execPath, args: ['-e', 'console.log("svc-hello"); setInterval(()=>{},1000)'], cwd: '.' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.services.length, 5);

    const started = await req(port, 'POST', '/api/services/zz-svc/start', { headers: T, body: {} });
    assert.equal(started.body.ok, true, JSON.stringify(started.body));
    await sleep(700);
    const st = await req(port, 'GET', '/api/state', { headers: T });
    const svc = st.body.services.find((s) => s.id === 'zz-svc');
    assert.equal(svc.running, true);
    assert.ok(svc.pid > 0 && svc.kindLabel === '自定义服务');
    const logs = await req(port, 'POST', '/api/ops/logs/query', { headers:T, body:{source:'service-zz-svc'} });
    assert.match(logs.body.rows.map((l) => l.message).join('\n'), /svc-hello/);

    const stopped = await req(port, 'POST', '/api/services/zz-svc/stop', { headers: T, body: {} });
    assert.equal(stopped.body.ok, true);
    const renamed = await req(port, 'POST', '/api/services/zz-svc/save', { headers: T, body: { name: '改名后' } });
    assert.equal(renamed.body.service.name, '改名后');
    assert.equal(renamed.body.service.command, process.execPath, '没提交的字段保持原值');

    const bad = await req(port, 'POST', '/api/services/snowluma/delete', { headers: T, body: {} });
    assert.equal(bad.status, 400, '内置服务不能删除');
    const del = await req(port, 'POST', '/api/services/zz-svc/delete', { headers: T, body: {} });
    assert.equal(del.body.ok, true);
    const after = await req(port, 'GET', '/api/services', { headers: T });
    assert.equal(after.body.services.length, 4);

    const dup = await req(port, 'POST', '/api/services', { headers: T, body: { id: 'bridge', command: 'x' } });
    assert.equal(dup.status, 400, '内置 ID 不能占用');
    const badId = await req(port, 'POST', '/api/services', { headers: T, body: { id: 'Bad ID', command: 'x' } });
    assert.equal(badId.status, 400);
    const noCmd = await req(port, 'POST', '/api/services', { headers: T, body: { id: 'zz-x' } });
    assert.equal(noCmd.status, 400);
  });
});

test('启动日志：始终只给令牌文件位置', async () => {
  const d = tmp();
  const first = [];
  const cc1 = await startControlCenter({ open: false, port: 0, root: d, installSignalHandlers: false, exitOnShutdown: false, log: (m) => first.push(m) });
  const token = cc1.token;
  await cc1.shutdown('test');
  const firstText = first.join('\n');
  assert.match(firstText, /^WebUI 地址：\\n\t内网：http:\/\/127\.0\.0\.1:\d+$/m, '地址块只有地址行');
  assert.ok(!firstText.includes('\t令牌：'), '令牌不得混进地址块');
  assert.ok(firstText.includes('控制台令牌保存在 state/control-center-token'));
  assert.ok(!firstText.includes(token));

  const second = [];
  const cc2 = await startControlCenter({ open: false, port: 0, root: d, installSignalHandlers: false, exitOnShutdown: false, log: (m) => second.push(m) });
  await cc2.shutdown('test');
  const secondText = second.join('\n');
  assert.ok(secondText.includes('控制台令牌保存在 state/control-center-token'), '之后只说存放位置');
  assert.ok(!secondText.includes(token), '之后不得再出现令牌原文');
});

test('控制中心：多行输出的制表符按终端制表位展开（正文独立成块，tab-size 8）', () => {
  const app = fs.readFileSync(path.join(root, 'public', 'control-center', 'app.js'), 'utf8');
  assert.match(app,/logViewer\(/);
  for (const name of ['plTerm','snowTerm','napTerm','svcTerm']) assert.ok(app.includes("attachLog('"+name+"'"));
  const reader = fs.readFileSync(path.join(root,'public','console','components','terminal','log-reader.js'),'utf8');
  assert.match(reader, /terminalLineHtml\(/, '统一使用终端行组件');
  const css = fs.readFileSync(path.join(root, 'public', 'console', 'components', 'terminal', 'terminal.css'), 'utf8');
  assert.match(css, /tab-size:\s*8/, '制表位要和真实终端一致（8 列）');
  assert.match(css, /\.terminal-line\s*\{[^}]*display:\s*flex/, '日志行要分成时间列与正文列');
  assert.match(css, /\.terminal-text[^{]*\{[^}]*white-space:\s*pre-wrap/, '正文自己保留换行');
});

test('不复存在的东西不留残迹：QQ_BRIDGE_SUPERVISED 已从启动链里彻底删除', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return /\.(mjs|js)$/.test(e.name) ? [p] : [];
  });
  const self = fileURLToPath(import.meta.url);
  const hits = ['src', 'public', 'scripts']
    .flatMap((d) => walk(path.join(root, d)))
    .filter((f) => f !== self)
    .filter((f) => fs.readFileSync(f, 'utf8').includes('QQ_BRIDGE_SUPERVISED'));
  assert.deepEqual(hits, [], `还有文件引用已删除的变量：${hits.join('、')}`);
});

test('独立入口在业务模块加载前采集双流、IPC 事件及退出尾行', async t => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const entry = path.join(dir,'fake.mjs');
  fs.writeFileSync(entry, [
    "process.stdout.write('独立启动中\\n')",
    "process.send({kind:'nexus-log',event:{event:'check',message:'业务就绪',level:'INFO'}})",
    "process.stderr.write('无换行的结尾')",
  ].join('\n'));
  assert.equal(await startStandalone({root:dir,entry,output:()=>true}),0);
  const reader = createLogStore({root:path.join(dir,'state','logs')});
  const {rows} = await reader.query();
  for (const msg of ['独立启动中','业务就绪','无换行的结尾']) {
    assert.equal(rows.filter(row=>row.message===msg).length,1);
  }
  await reader.close();
});
