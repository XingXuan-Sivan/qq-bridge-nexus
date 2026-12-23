#!/usr/bin/env node
// qq-bridge 控制中心：一个只监听本机回环的小网页。页面顶部两个大标签：「桥接」与「接口平台」（仓库内的 interface-platform/），
// 切换只改变显示，不启停任何模块；SnowLuma 的目录/启停/更新在「接口平台 → 接入实例」里。
// 接口平台是仓库里的独立子目录（interface-platform/，自己的 package.json 与 state/），控制中心只经它的 HTTP 管理接口通信。
//
// 用法：双击仓库根目录的 control-center.bat（有窗口）或 control-center-hidden.vbs（无窗口），
//      或 `npm run control-center`。启动后自动打开浏览器（--no-open 关闭）。
//
// 设计要点：
//   · 控制中心是**外壳进程**：桥接、接口平台与 SnowLuma 都是它的子进程。任一个崩溃或被停止时，页面仍然可用。
//   · 接口平台和桥接相互独立：停止桥接不影响平台和账号在线；停止平台不会停止外部运行的 SnowLuma。
//   · 启动控制中心**不会**启动桥接，更**不会**启动 SnowLuma —— 两者都只在用户点击按钮时启动。
//     SnowLuma 崩溃后也不自动重启（自动拉起 = 自动启动，违背「只由用户点击」）。
//   · 不下载、不安装、不修改 SnowLuma 的任何程序文件；更新只做「检查版本 + 打开下载页 + 迁移用户数据」
//     （SnowLuma EULA v1.1 §5.4，见 snowluma-install.mjs 头注释）。
//   · 页面令牌：state/control-center-token（首次启动生成）。浏览器通过地址的 #t=… 片段拿到令牌
//     （片段不会发给服务器、不进日志），之后每个请求带 x-control-token 头。只接受本机 Host、JSON、同源请求。
//   · 左侧的「命令」是**固定命令集**（status / mode / panic …），不是 shell —— 不能执行任意程序。
//   · 退出控制中心会先优雅停止它启动的子进程（子进程的输出管道依附于控制中心）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RESTART_EXIT } from '../lib/bridge-restart.mjs';
import { createLogStore } from '../observability/log-store.mjs';
import { terminalWriter } from '../observability/log-format.mjs';
import { handleLogRequest } from '../observability/log-http.mjs';
import { operations } from '../observability/log-channel.mjs';
import { createAuditLog } from '../admin/audit-log.js';
import { createManagedProcess } from './managed-process.mjs';
import { inspectSnowLumaDir, snowlumaLaunchSpec, checkSnowLumaUpdate, migrateSnowLumaData, pickFolderDialog, migrationWarning, SNOWLUMA_RELEASES_PAGE } from './snowluma-install.mjs';
import { redactCredentials, redactKnown } from '../lib/redact.mjs';
import { inspectNapCat, napcatLaunchSpec, napcatDefaultHome, NAPCAT_DEFAULT_WEBUI_PORT, napcatFileVersion, napcatRuntimeVersion, checkNapCatUpdate, validateNapCatSettings, NAPCAT_RELEASES_PAGE, NAPCAT_MAC_INSTALLER_PAGE, napcatQrStatus, readNapCatQr, napcatLoggedIn } from './napcat-launch.mjs';
import { pickDialog } from './pick-dialog.mjs';
// NapCat 是否已在别处运行：看它的 WebUI 端口（默认 6099，可在设置 napcatWebuiPort 改）
import { atomicWriteJsonFile, readJsonFile } from '../lib/json-store.js';
// 配置 v2：控制中心改的是同一份 config.json，读写口径必须与桥接完全一致。
import { CONFIG_VERSION, platformViews, platformsForWrite, readPlatforms, resolveConfig } from '../config/platforms.mjs';
import { agentRuntime } from '../agent-side/runtime.mjs';
// 静态资源守卫与控制台共用一套：解码一次、拒绝穿越/盘符/符号链接/白名单外扩展名。
import { resolveStaticPath, serveStaticFile } from '../http/static.mjs';
import { addressFor, HSTS_HEADER, hostAllowed, originAllowed, publicOrigins, readAccessConfig } from '../http/access.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// 路径都按「项目根目录」计算；离线测试可以传入临时根目录（见 scripts/test-control-center.mjs）。
let ROOT = DEFAULT_ROOT;
let STATE_DIR, SETTINGS_FILE, TOKEN_FILE, LOCK_FILE, LOG_DIR, PAGE_FILE, VERSION, PLATFORM_ADMIN_TOKEN_FILE, LINK_BACKUP;
function setRoot(root) {
  ROOT = path.resolve(root);
  STATE_DIR = path.join(ROOT, 'state');
  SETTINGS_FILE = path.join(STATE_DIR, 'control-center.json');
  TOKEN_FILE = path.join(STATE_DIR, 'control-center-token');
  LOCK_FILE = path.join(STATE_DIR, 'control-center.lock');
  LOG_DIR = path.join(STATE_DIR, 'logs');
  PAGE_FILE = path.join(DEFAULT_ROOT, 'public', 'control-center', 'index.html');
  PLATFORM_ADMIN_TOKEN_FILE = path.join(STATE_DIR, 'platform-admin-token');
  LINK_BACKUP = path.join(STATE_DIR, 'platform-link-backup.json');
  VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return 'unknown'; } })();
}
setRoot(DEFAULT_ROOT);

// 控制中心与控制台共用设计令牌与主题引导：页面里的 /shared/* 固定映射到 console 的源文件，
// 不复制、不参数化路径。控制中心不启动桥接也能独立读到（文件在磁盘上）。
const SHARED_FILES = new Map([
  ['/shared/tokens.css', { file: path.join(DEFAULT_ROOT, 'public', 'console', 'css', 'tokens.css'), type: 'text/css; charset=utf-8' }],
  ...[
    'components/modal/modal.js', 'components/modal/modal.css', 'components/terminal/log-reader.js', 'components/terminal/log-dialogs.js', 'components/terminal/terminal.js', 'js/ui.js',
    'components/message/message.js', 'components/collapse/collapse.js', 'components/alert/alert.js',
    'components/card/card.js', 'components/card/card.css', 'components/collapse/collapse.css',
    'components/key-value/key-value.js', 'components/form/form.js', 'components/table/table.js',
    'css/grid.css', 'components/form/form.css', 'components/key-value/key-value.css',
    'components/table/table.css', 'components/search-box/search-box.css',
  ].map(file => ['/shared/' + file, {
    file: path.join(DEFAULT_ROOT, 'public', 'console', file),
    type: file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
  }]),
  ['/shared/terminal.css', { file: path.join(DEFAULT_ROOT, 'public', 'console', 'components', 'terminal', 'terminal.css'), type: 'text/css; charset=utf-8' }],
  ['/shared/theme-boot.js', { file: path.join(DEFAULT_ROOT, 'public', 'console', 'js', 'theme-boot.js'), type: 'text/javascript; charset=utf-8' }],
]);

// ── 小工具 ────────────────────────────────────────────────────────────────────

function readJson(file, fallback = null) {
  const r = readJsonFile(file);
  return r.ok ? r.value : fallback;
}
function readText(file) { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } }
function tokenEq(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
function portOpen(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function openBrowser(url) {
  if (process.platform === 'win32') {
    // 用 url.dll 的协议处理器打开默认浏览器：不经过 cmd 的引号/元字符解析。
    execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

// ── 设置与令牌 ────────────────────────────────────────────────────────────────

function loadSettings() {
  // services：服务注册表。内置四个固定项（bridge/platform/snowluma/napcat）在启动时自动补齐，
  // 其余是用户在「服务」页添加的普通进程，只存描述，进程仍由 createManagedProcess 托管。
  return { port: 3099, snowlumaDir: '', autoRestartBridge: true, autoRestartPlatform: true, platformDir: '', platformPort: 3120, napcatCommand: '', napcatQQApp: '', napcatHome: '', napcatWebuiPort: 0, napcatQuickLogin: '', services: [], ...(readJson(SETTINGS_FILE, {}) ?? {}) };
}
function saveSettings(s) { atomicWriteJsonFile(SETTINGS_FILE, s); }
function loadOrCreateToken() {
  const t = readText(TOKEN_FILE);
  if (/^[a-f0-9]{48}$/.test(t)) return t;
  const n = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, n, { mode: 0o600 });
  return n;
}

// ── 桥接配置（可能还不存在：未部署时也要能打开控制中心）────────────────────────

function bridgeConfig() {
  const r = readJsonFile(path.join(ROOT, 'config.json'));
  if (r.missing) return { exists: false, valid: false, error: '还没有 config.json（尚未部署）。部署时会从 config.example.json 复制并填写；见 docs/guides/DSH_DEPLOYMENT.md 第 7 节。' };
  if (!r.ok || !r.value || typeof r.value !== 'object') return { exists: true, valid: false, error: `config.json 无法解析：${r.error?.message ?? r.error}` };
  return { exists: true, valid: true, value: r.value };
}
function consoleToken(cfg) {
  const fromCfg = String(cfg?.consoleToken ?? '').trim();
  return fromCfg || readText(path.join(STATE_DIR, 'console-token'));
}
function consolePort(cfg) { return Number(cfg?.consolePort) > 0 ? Number(cfg.consolePort) : 3100; }

/**
 * config.json 的平台段（配置 v2）。
 *
 * 控制中心可能比桥接先跑，读到的文件形状不一定被桥接校验过。
 * 所以这里先统一走一次 `resolveConfig()` —— 形状不对当场报错，别把半新半旧的文件写回去；
 * 形状对了再切段、拍平。
 */
function platformConfigOf(value) {
  const file = resolveConfig(value ?? {});
  const platforms = readPlatforms(file);
  return { file, platforms, views: platformViews(platforms) };
}

/** 写回平台段（连带 configVersion），其它顶层键原样保留。 */
function savePlatforms(file, platforms) {
  atomicWriteJsonFile(path.join(ROOT, 'config.json'), {
    ...file,
    configVersion: CONFIG_VERSION,
    platforms: platformsForWrite(platforms),
  });
}

/**
 * 改写**当前用户侧平台**的 transport（连接参数）。`null` / `undefined` 表示删掉该键，
 * 这样「恢复出厂」不需要把默认值硬编码进配置（读侧自带兜底）。
 */
function patchUserPlatform(file, platforms, patch) {
  const id = platforms.active.user;
  const entry = platforms.users[id] ?? { account: '', transport: {}, options: {} };
  const transport = { ...entry.transport, ...patch };
  for (const [key, value] of Object.entries(transport)) {
    if (value === null || value === undefined) delete transport[key];
  }
  platforms.users[id] = { ...entry, transport };
  savePlatforms(file, platforms);
  return platforms.users[id];
}

async function bridgeApi(route, { method = 'GET', body } = {}) {
  const cfg = bridgeConfig();
  if (!cfg.valid) throw new Error(cfg.error);
  const token = consoleToken(cfg.value);
  if (!token) throw new Error('还没有控制台令牌（桥接首次启动后生成 state/console-token）');
  const res = await fetch(`http://127.0.0.1:${consolePort(cfg.value)}${route}`, {
    method,
    headers: { 'x-console-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && data?.ok !== false) throw new Error(`HTTP ${res.status}`);
  return data;
}

function dshVersion() {
  // 桌面版 DSH：%USERPROFILE%\.dsh\dsh-runtimes\*\runtime.json 的 desktopVersion（只读这个文件，不碰凭据）。
  const base = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-runtimes');
  try {
    for (const d of fs.readdirSync(base)) {
      const v = readJson(path.join(base, d, 'runtime.json'))?.desktopVersion;
      if (v) return `${v}（桌面版）`;
    }
  } catch {}
  // macOS 桌面版没有 dsh-runtimes：读 App 包的 Info.plist 版本号（只读这一个字段）
  if (process.platform === 'darwin') {
    try {
      const plist = fs.readFileSync(path.join(process.env.DSH_DESKTOP_APP || '/Applications/DeepSeek Harness.app', 'Contents', 'Info.plist'), 'utf8');
      const v = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
      if (v) return `${v}（桌面版）`;
    } catch {}
  }
  return null;
}

// ── 接口平台（仓库内的独立子目录 interface-platform/）──────────────────────────────
// 默认位置：仓库内的 interface-platform/；旧布局（与桥接目录平行的 ../interface-platform）在仓库内没有时仍然认。
function defaultPlatformDir() {
  const inRepo = path.join(ROOT, 'interface-platform');
  const legacy = path.join(ROOT, '..', 'interface-platform');
  return !fs.existsSync(path.join(inRepo, 'src', 'index.mjs')) && fs.existsSync(path.join(legacy, 'src', 'index.mjs')) ? legacy : inRepo;
}
// 边界：控制中心**只经平台的 HTTP 管理接口**与它通信 —— 不导入平台的模块，不读写平台数据目录里的任何文件。
//   · 管理令牌由控制中心自己生成并保管（state/platform-admin-token），启动平台时经环境变量交给它；
//   · 桥接要用的数据令牌与兼容入口地址，经 GET /v1/admin/bridge-link 向平台要；
//   · 平台目录与端口是控制中心自己的设置（state/control-center.json 的 platformDir / platformPort）。

const PLATFORM_DEFAULT_PORT = 3120;
let platformSettings = { dir: '', port: PLATFORM_DEFAULT_PORT };

function platformPort() { return platformSettings.port; }
function platformAdminToken() {
  const t = readText(PLATFORM_ADMIN_TOKEN_FILE);
  if (/^[a-f0-9]{48}$/.test(t)) return t;
  const n = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(PLATFORM_ADMIN_TOKEN_FILE, n, { mode: 0o600 });
  return n;
}

async function platformApi(route, { method = 'GET', body, timeoutMs = 4000 } = {}) {
  const res = await fetch(`http://127.0.0.1:${platformPort()}${route}`, {
    method,
    headers: { 'x-platform-admin-token': platformAdminToken(), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) throw Object.assign(new Error(res.status === 401 ? '接口平台不认控制中心的管理令牌（它不是由控制中心启动的）' : (data?.error?.message ?? `HTTP ${res.status}`)), { status: res.status });
  return data;
}

/** 桥接 config.json 当前是否经平台连接。 */
function bridgeLinkState() {
  const cfg = bridgeConfig();
  const sl = cfg.valid ? platformConfigOf(cfg.value).views.userPlatform : {};
  return { viaPlatform: sl.viaPlatform === true, wsUrl: sl.wsUrl ?? null, httpUrl: sl.httpUrl ?? null, backup: fs.existsSync(LINK_BACKUP) };
}

// ── 主程序 ────────────────────────────────────────────────────────────────────

export async function startControlCenter({ open = true, port: portOverride = null, root = null, bridgeEntry = null, platformEntry = null, installSignalHandlers = true, exitOnShutdown = true, log: onLog } = {}) {
  if (root) setRoot(root);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const settings = loadSettings();
  // portOverride=0：由系统分配空闲端口（离线测试用）。
  const port = portOverride === 0 ? 0 : (Number(portOverride ?? process.env.QQ_BRIDGE_CONTROL_PORT ?? settings.port) || 3099);
  const token = loadOrCreateToken();
  platformSettings = {
    dir: path.resolve(process.env.QQ_BRIDGE_PLATFORM_DIR || settings.platformDir || defaultPlatformDir()),
    port: Number(settings.platformPort) > 0 ? Number(settings.platformPort) : PLATFORM_DEFAULT_PORT,
  };
  const platformKey = platformAdminToken();
  let secrets = [], refreshAt = 0;
  const redact = line => {
    if (Date.now() >= refreshAt) {
      const cfg = bridgeConfig();
      const views = cfg.valid ? platformConfigOf(cfg.value).views : null;
      secrets = [token, consoleToken(cfg.value), views?.userPlatform.accessToken, views?.agentPlatform.authToken, platformKey].filter(Boolean);
      refreshAt = Date.now()+5000;
    }
    return redactCredentials(redactKnown(line,secrets));
  };
  const store = createLogStore({ root:LOG_DIR, control:true, redact,
    registered:()=> (settings.services ?? []).map(s => s.builtin ? (s.id === 'bridge' ? 'nexus' : s.id) : 'service-'+s.id),
    activeBridge:()=>bridge.running, output:onLog ? row=>{ onLog(row.message); return true; } : terminalWriter() });
  const self = store.run('control-center');
  const audit = createAuditLog({ file:path.join(LOG_DIR,'audit','control-center','audit.jsonl') });
  const requestLogs = operations(store);
  function log(message, fields = {}) {
    self.append({ level:/失败|异常/.test(message) ? 'ERROR' : /⚠|重启/.test(message) ? 'WARN' : 'INFO',
      event:fields.serviceId ? 'service.lifecycle' : 'control', component:fields.serviceId || 'launcher',
      message, attributes:fields });
  }
  const pageUrl = `http://127.0.0.1:${port}/#t=${token}`;

  // 单实例：已有控制中心在跑就直接打开它的页面。
  const lock = readJson(LOCK_FILE);
  if (lock?.pid && lock.pid !== process.pid && pidAlive(lock.pid) && await portOpen(lock.port || port)) {
    log(`控制中心已在运行（PID ${lock.pid}），直接打开页面`);
    if (open) openBrowser(`http://127.0.0.1:${lock.port || port}/#t=${token}`);
    await store.close();
    return { alreadyRunning: true };
  }


  let snowInfo = settings.snowlumaDir ? inspectSnowLumaDir(settings.snowlumaDir) : { ok: false, error: '未选择 SnowLuma 目录' };
  let updateInfo = null;
  let lastMigration = null;
  let napcatUpdate = null;

  const bridge = createManagedProcess({
    name: 'bridge', bridgeChannel:!bridgeEntry,
    requestedRestartCode: RESTART_EXIT,
    store, lifecycle:log,
    resolveLaunch: () => {
      const cfg = bridgeConfig();
      if (!cfg.valid) return { error: cfg.error };
      if (!fs.existsSync(path.join(ROOT, 'node_modules'))) return { error: '还没有安装依赖：请在项目目录运行 npm ci' };
      return { command: process.execPath, args: [bridgeEntry ?? path.join(ROOT, 'src', 'bridge-runtime.js')], cwd: ROOT, env: { NEXUS_BRIDGE_SUPERVISOR: 'control' }, display: 'node src/bridge.js' };
    },
    // 退出码 2 = 已有另一个桥接实例（锁文件），1 且无配置 = 配置问题：重启也没用。
    shouldRestart: ({ code }) => code !== 0 && code !== 2 && bridgeConfig().valid,
    gracefulStop: async () => { try { await bridgeApi('/api/admin/shutdown', { method: 'POST', body: {} }); return true; } catch { return false; } },
  });
  bridge.setAutoRestart(settings.autoRestartBridge !== false);

  const snowluma = createManagedProcess({
    name: 'snowluma',
    store, lifecycle:log,
    resolveLaunch: () => {
      snowInfo = settings.snowlumaDir ? inspectSnowLumaDir(settings.snowlumaDir) : { ok: false, error: '未选择 SnowLuma 目录' };
      return snowlumaLaunchSpec(snowInfo);
    },
    shouldRestart: () => false, // 不自动拉起 SnowLuma
  });

  const napcatWebuiPort = () => Number(settings.napcatWebuiPort) > 0 ? Number(settings.napcatWebuiPort) : NAPCAT_DEFAULT_WEBUI_PORT;
  // NapCat：和 SnowLuma 一样只在用户点击时启停，崩溃后不自动拉起
  const napcat = createManagedProcess({
    name: 'napcat',
    store, lifecycle:log,
    resolveLaunch: () => napcatLaunchSpec(inspectNapCat(settings)),
    shouldRestart: () => false, // 不自动拉起 NapCat
  });

  const platform = createManagedProcess({
    name: 'platform',
    store, lifecycle:log,
    resolveLaunch: () => {
      const entry = platformEntry ?? path.join(platformSettings.dir, 'src', 'index.mjs');
      if (!fs.existsSync(entry)) return { error: `找不到接口平台：${entry}。接口平台默认在仓库里的 interface-platform/（旧版放在桥接目录的同级也认）；也可以在 state/control-center.json 里设 "platformDir"，或设环境变量 QQ_BRIDGE_PLATFORM_DIR` };
      return { command: process.execPath, args: [entry, '--port', String(platformPort())], cwd: path.dirname(path.dirname(entry)), env: { INTERFACE_PLATFORM_ADMIN_TOKEN: platformKey }, display: `node ${path.join('interface-platform', 'src', 'index.mjs')} --port ${platformPort()}` };
    },
    // 退出码 3 = 启动失败（配置错误 / 端口被占用），重启也没用
    shouldRestart: ({ code }) => code !== 0 && code !== 3,
    gracefulStop: async () => { try { await platformApi('/v1/admin/shutdown', { method: 'POST', body: {} }); return true; } catch { return false; } },
  });
  platform.setAutoRestart(settings.autoRestartPlatform !== false);

  // ── 服务注册表 ──────────────────────────────────────────────────────────────
  // 内置四项与自定义服务用同一套结构（id/name/kind/builtin/autoRestart + 运行时快照），
  // 页面只认这个结构，所以「实例概览」「服务」两处都不再写死具体后端。
  const BUILTIN_SERVICES = {
    bridge: { name: '桥接', kind: 'bridge' },
    platform: { name: '接口平台', kind: 'platform' },
    snowluma: { name: 'SnowLuma', kind: 'snowluma' },
    napcat: { name: 'NapCat', kind: 'napcat' },
  };
  const BUILTIN_PROCS = { bridge, platform, snowluma, napcat };
  const SERVICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
  const KIND_LABELS = { bridge: '桥接', platform: '接口平台', snowluma: 'SnowLuma', napcat: 'NapCat', process: '自定义服务' };
  const customProcs = new Map();
  const svcError = (message, status = 400) => Object.assign(new Error(message), { status });

  function builtinService(id) {
    const meta = BUILTIN_SERVICES[id];
    const auto = id === 'bridge' ? settings.autoRestartBridge !== false : id === 'platform' ? settings.autoRestartPlatform !== false : false;
    return { id, name: meta.name, kind: meta.kind, builtin: true, autoRestart: auto };
  }
  function seedServices() {
    if (!Array.isArray(settings.services)) settings.services = [];
    let dirty = false;
    for (const id of Object.keys(BUILTIN_SERVICES)) {
      const cur = settings.services.find((s) => s?.id === id);
      if (!cur) { settings.services.push(builtinService(id)); dirty = true; }
      else if (cur.name !== BUILTIN_SERVICES[id].name || cur.kind !== BUILTIN_SERVICES[id].kind || cur.builtin !== true) {
        Object.assign(cur, { name: BUILTIN_SERVICES[id].name, kind: BUILTIN_SERVICES[id].kind, builtin: true });
        dirty = true;
      }
    }
    if (dirty) saveSettings(settings);
  }
  seedServices();

  const findService = (id) => settings.services.find((s) => s?.id === id) ?? null;
  function syncLegacyAutoRestart(service) {
    if (!service.builtin) return;
    if (service.kind === 'bridge') settings.autoRestartBridge = service.autoRestart !== false;
    if (service.kind === 'platform') settings.autoRestartPlatform = service.autoRestart !== false;
    BUILTIN_PROCS[service.id]?.setAutoRestart(service.autoRestart !== false);
  }
  function sanitizeService(input, existing = null) {
    const id = String(input?.id ?? existing?.id ?? '').trim();
    if (!SERVICE_ID_RE.test(id)) throw svcError('服务 ID 只能用小写字母、数字与连字符（最长 32 个字符），例如 my-service');
    const name = String(input?.name ?? existing?.name ?? '').trim() || id;
    const command = String(input?.command ?? existing?.command ?? '').trim();
    if (!command) throw svcError('请填写启动命令（例如 node，或可执行文件的完整路径）');
    const args = Array.isArray(input?.args) ? input.args.map((a) => String(a)) : Array.isArray(existing?.args) ? existing.args : [];
    const cwd = String(input?.cwd ?? existing?.cwd ?? '').trim() || '.';
    const env = {};
    const rawEnv = input?.env ?? existing?.env ?? {};
    for (const [k, v] of Object.entries(rawEnv)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
    const port = Number(input?.port ?? existing?.port ?? 0) || 0;
    if (port && (port < 1 || port > 65535)) throw svcError('端口要在 1–65535 之间');
    const healthUrl = String(input?.healthUrl ?? existing?.healthUrl ?? '').trim();
    if (healthUrl && !/^https?:\/\//i.test(healthUrl)) throw svcError('健康检查地址要以 http:// 或 https:// 开头');
    const autoRestart = input?.autoRestart === undefined ? existing?.autoRestart !== false : !!input.autoRestart;
    return { id, name, kind: 'process', builtin: false, command, args, cwd, env, port, healthUrl, autoRestart };
  }
  function customProcess(service) {
    let proc = customProcs.get(service.id);
    if (proc) return proc;
    proc = createManagedProcess({
      name: `service-${service.id}`,
      store, lifecycle:log,
      resolveLaunch: () => {
        const cwd = path.resolve(ROOT, service.cwd || '.');
        if (!fs.existsSync(cwd)) return { error: `工作目录不存在：${cwd}` };
        if (service.kind !== 'process') return { error: `未知的服务类型：${service.kind}` };
        return { command: service.command, args: service.args ?? [], cwd, env: service.env ?? {}, display: [service.command, ...(service.args ?? [])].join(' ') };
      },
      shouldRestart: () => service.autoRestart !== false,
    });
    proc.setAutoRestart(service.autoRestart !== false);
    customProcs.set(service.id, proc);
    return proc;
  }
  const procOf = (service) => (service.builtin ? BUILTIN_PROCS[service.id] : customProcess(service));

  async function serviceState(service) {
    const proc = procOf(service);
    // 先铺运行时快照再铺服务描述：managed process 的 snapshot 里也有一个 name（进程名），
    // 不能用它覆盖服务显示名。
    const out = { ...(proc ? proc.snapshot() : { running: false }), ...service, kindLabel: KIND_LABELS[service.kind] ?? KIND_LABELS.process };
    if (service.kind === 'snowluma') { out.dir = settings.snowlumaDir || ''; out.port = snowInfo?.ok ? snowInfo.webui?.port ?? 0 : 0; }
    if (service.kind === 'napcat') { out.dir = napcatDefaultHome(settings) || ''; out.port = Number(settings.napcatWebuiPort) || 0; }
    if (service.kind === 'bridge') { const cfg = bridgeConfig(); out.port = cfg.valid ? consolePort(cfg.value) : 0; out.dir = ROOT; }
    if (service.kind === 'platform') out.port = platformPort();
    if (Number(out.port) > 0) out.reachable = await portOpen(Number(out.port));
    if (service.healthUrl) {
      try { const r = await fetch(service.healthUrl, { signal: AbortSignal.timeout(1500) }); out.health = { ok: r.ok, status: r.status }; }
      catch (e) { out.health = { ok: false, error: String(e?.message ?? e) }; }
    }
    return out;
  }
  async function platformProviders() {
    try { const r = await platformApi('/v1/admin/providers'); return Array.isArray(r?.providers) ? r.providers : []; } catch { return []; }
  }

  async function platformState() {
    const out = { ...platform.snapshot(), port: platformPort(), dir: platformSettings.dir, installed: fs.existsSync(path.join(platformSettings.dir, 'src', 'index.mjs')) || !!platformEntry, link: bridgeLinkState() };
    out.reachable = await portOpen(out.port);
    out.external = out.reachable && !platform.running;
    out.overview = null;
    if (out.reachable) {
      try { out.overview = await platformApi('/v1/admin/overview', { timeoutMs: 1500 }); delete out.overview.ok; } catch (e) { out.overviewError = String(e?.message ?? e); }
    }
    await autoFillSnowLumaHome(out.overview);
    return out;
  }

  // 平台里默认生成的 SnowLuma 实例（例如从 v0.4.x 升级、平台第一次启动时建的 snowluma-main）既没有目录也没有令牌，
  // 连不上、在页面上标红。控制中心已经知道 SnowLuma 目录时，替它补上目录，让连接器按账号自己读令牌。
  // 只补「完全没配置」的实例（目录为空且没有令牌）：用户自己填了 WS 地址 + 令牌的实例不动。每个实例只自动补一次。
  const autoFilledHome = new Set();
  async function autoFillSnowLumaHome(ov) {
    if (!ov || !snowInfo.ok) return;
    const inst = (ov.instances ?? []).find((i) => i.provider === 'snowluma' && !i.upstream?.homeDir && !i.upstream?.hasToken);
    if (!inst || autoFilledHome.has(inst.id)) return;
    autoFilledHome.add(inst.id);
    try {
      await platformApi(`/v1/admin/instances/${inst.id}`, { method: 'POST', body: { upstream: { homeDir: snowInfo.dir } } });
      platform.note(`接口平台的 ${inst.id} 实例没有配置 SnowLuma 目录和令牌：已自动补上目录 ${snowInfo.dir}（连接器会按账号读取令牌）`);
    } catch (e) {
      platform.note(`给接口平台的 ${inst.id} 实例补 SnowLuma 目录失败：${e?.message ?? e}`);
    }
  }

  /** 把后端目录同步给平台里该提供方的实例 —— 只经管理接口；平台没运行就不同步（返回 false，页面会提示）。 */
  async function syncPlatformHomeDir(dir, provider = 'snowluma') {
    if (!await portOpen(platformPort())) return false;
    try {
      const ov = await platformApi('/v1/admin/overview', { timeoutMs: 1500 });
      const inst = ov.instances.find((i) => i.provider === provider);
      if (!inst || inst.upstream.homeDir === dir) return false;
      await platformApi(`/v1/admin/instances/${inst.id}`, { method: 'POST', body: { upstream: { homeDir: dir } } });
      return true;
    } catch { return false; }
  }

  /**
   * 接入桥接：把桥接的 OneBot 网关端点改成接口平台的兼容入口（先备份原值）；
   * enabled=false 时按备份还原。
   *
   * 配置 v2 起端点住在 `platforms.users.<active>.transport`，不再有 `snowluma` 段；
   * 备份文件同时兼容旧形状（旧版写的是 `snowluma` 键，升级后仍要能一键还原）。
   */
  async function linkBridge(enabled) {
    const cfg = bridgeConfig();
    if (!cfg.valid) throw new Error(cfg.error);
    const { file: base, platforms, views } = platformConfigOf(cfg.value);
    const sl = views.userPlatform;
    if (enabled) {
      if (sl.viaPlatform === true) return { ok: true, already: true };
      const oldToken = sl.accessToken ?? '';
      // 凭据由平台经管理接口交来：平台必须在运行
      let creds;
      try { creds = await platformApi('/v1/admin/bridge-link'); } catch (e) { throw Object.assign(new Error(`接入桥接需要接口平台正在运行且由控制中心管理：${e.message}`), { status: 409 }); }
      atomicWriteJsonFile(LINK_BACKUP, {
        savedAt: Date.now(),
        platformId: platforms.active.user,
        userPlatform: {
          wsUrl: sl.wsUrl ?? null,
          httpUrl: sl.httpUrl ?? null,
          accessToken: oldToken,
          followDiscoveredEndpoint: sl.followDiscoveredEndpoint ?? null,
          viaPlatform: sl.viaPlatform ?? null,
        },
      });
      const { dataToken, wsUrl, httpUrl } = creds;
      patchUserPlatform(base, platforms, { wsUrl, httpUrl, accessToken: dataToken, followDiscoveredEndpoint: false, viaPlatform: true });
      return { ok: true };
    }
    const b = readJson(LINK_BACKUP);
    // 备份只有一种形状（本文件写的那一种）：`{ savedAt, platformId, userPlatform }`。
    const prev = b?.userPlatform ?? null;
    if (!prev) {
      // 没有备份（或备份不可用）：回到出厂值，而不是把 viaPlatform 留在 true 上。
      patchUserPlatform(base, platforms, {
        viaPlatform: false,
        followDiscoveredEndpoint: null,
        wsUrl: 'ws://127.0.0.1:3001',
        httpUrl: 'http://127.0.0.1:3000',
        accessToken: '',
      });
      try { fs.unlinkSync(LINK_BACKUP); } catch {}
      return { ok: true, restoredFromBackup: false };
    }
    const patch = {};
    for (const k of ['wsUrl', 'httpUrl', 'accessToken', 'followDiscoveredEndpoint', 'viaPlatform']) {
      patch[k] = prev[k] === undefined ? null : prev[k];
    }
    patchUserPlatform(base, platforms, patch);
    try { fs.unlinkSync(LINK_BACKUP); } catch {}
    return { ok: true, restoredFromBackup: true };
  }

  // ── 接入后端开启卡：点「开启」= 确保接口平台在运行 → 启动该后端程序（能启动时）→ 确保平台里有它的实例并已连接 ──
  //    各后端互相独立，可以同时开启；「关闭」只断开该后端的实例，并停止由控制中心启动的那个程序。
  async function ensurePlatformUp(steps) {
    if (await portOpen(platformPort())) return;
    if (!platform.running) {
      platform.resetRestarts();
      const r = platform.start();
      if (!r.ok) throw Object.assign(new Error(`无法启动接口平台：${r.error}`), { status: 409 });
      steps.push('已启动接口平台');
    }
    for (let i = 0; i < 50; i++) { if (await portOpen(platformPort())) return; await new Promise((r) => setTimeout(r, 200)); }
    throw Object.assign(new Error('接口平台没有在 10 秒内就绪，请看「接口平台 → 日志」'), { status: 503 });
  }

  async function backendOn(provider) {
    const steps = [];
    await ensurePlatformUp(steps);
    if (provider === 'snowluma') {
      if (snowluma.running) steps.push('SnowLuma 已在运行');
      else if (!snowInfo.ok) steps.push('还没有选择 SnowLuma 目录：只连接已在运行的 SnowLuma（目录在「接入实例」里选）');
      else if (await portOpen(snowInfo.webui.port)) steps.push('SnowLuma 已在别处运行，直接连接');
      else { const r = snowluma.start(); steps.push(r.ok ? '已启动 SnowLuma' : `SnowLuma 启动失败：${r.error}`); }
    } else if (provider === 'napcat') {
      if (napcat.running) steps.push('NapCat 已在运行');
      else if (await portOpen(napcatWebuiPort())) steps.push('NapCat 已在别处运行（不是由控制中心启动的），直接连接');
      else {
        const info = inspectNapCat(settings);
        if (!info.ok) steps.push(`没有启动 NapCat：${info.error}`);
        else { const r = napcat.start(); steps.push(r.ok ? '已启动 NapCat（首次登录请在 NapCat 程序区顶部扫码）' : `NapCat 启动失败：${r.error}`); }
      }
    } else {
      throw Object.assign(new Error(`未知后端：${provider}`), { status: 400 });
    }
    const ov = await platformApi('/v1/admin/overview');
    const inst = ov.instances.find((i) => i.provider === provider);
    if (!inst) {
      const homeDir = provider === 'napcat' ? napcatDefaultHome(settings) : (snowInfo.ok ? snowInfo.dir : '');
      await platformApi('/v1/admin/instances', { method: 'POST', body: { id: `${provider}-main`, provider, management: 'external', upstream: { homeDir } } });
      steps.push(`已在接口平台新建实例 ${provider}-main${homeDir ? '（按目录发现账号）' : ''}`);
    } else if (!inst.connected) {
      await platformApi(`/v1/admin/instances/${inst.id}/connect`, { method: 'POST', body: {} });
      steps.push(`已连接实例 ${inst.id}`);
    } else {
      steps.push(`实例 ${inst.id} 已连接`);
    }
    return steps;
  }

  async function backendOff(provider) {
    const steps = [];
    if (await portOpen(platformPort())) {
      try {
        const ov = await platformApi('/v1/admin/overview');
        for (const i of ov.instances.filter((x) => x.provider === provider && x.connected)) {
          await platformApi(`/v1/admin/instances/${i.id}/disconnect`, { method: 'POST', body: {} });
          steps.push(`已断开实例 ${i.id}`);
        }
      } catch (e) { steps.push(`断开实例失败：${e.message}`); }
    }
    const proc = provider === 'snowluma' ? snowluma : provider === 'napcat' ? napcat : null;
    if (!proc) throw Object.assign(new Error(`未知后端：${provider}`), { status: 400 });
    if (proc.running) { await proc.stop(); steps.push(`已停止由控制中心启动的 ${provider === 'snowluma' ? 'SnowLuma' : 'NapCat'}`); }
    else steps.push('程序不是由控制中心启动的，保持原样');
    return steps;
  }

  async function health() {
    const cfg = bridgeConfig();
    const out = { config: { exists: cfg.exists, valid: cfg.valid, error: cfg.error ?? null } };
    out.bridgeApi = null;
    if (cfg.valid) {
      try { out.bridgeApi = await bridgeApi('/api/status'); } catch (e) { out.bridgeApiError = String(e?.message ?? e); }
    }
    // Agent 底座地址留空 = 自动识别；配置 v2 里地址在 platforms.agents.<active>.endpoint.baseUrl。
    // 怎么找地址属于连接层（stdio 执行体没有地址），启动器不自己猜端口；找不到就留空。
    let dshUrl = '';
    try {
      const agentConfig = platformConfigOf(cfg.value).views.agentPlatform;
      dshUrl = String((await agentRuntime({ config: agentConfig }).prepareEndpoint(agentConfig)).baseUrl ?? '');
    } catch { /* 连接层不可用时照常画其余卡片 */ }
    try {
      const u = new URL(dshUrl);
      out.dsh = { url: dshUrl, reachable: await portOpen(Number(u.port) || 80, u.hostname === 'localhost' ? '127.0.0.1' : u.hostname) };
    } catch { out.dsh = { url: dshUrl, reachable: false }; }
    out.dsh.version = dshVersion();
    out.consolePort = consolePort(cfg.value);
    // SnowLuma：自己启动的看进程；用户在外面自己开的看 WebUI 端口。
    out.snowlumaPort = snowInfo.ok ? await portOpen(snowInfo.webui.port) : false;
    out.bridgeExternal = !bridge.running && consoleToken(cfg.value) ? await portOpen(consolePort(cfg.value)) : false;
    return out;
  }

  // 登录二维码：只在 NapCat 由控制中心启动、还没登录时才去看文件
  function qrInfo(pl) {
    const snap = napcat.snapshot();
    const q = napcatQrStatus(settings, { running: snap.running, startedAt: snap.startedAt, loggedIn: napcatLoggedIn(pl?.overview) });
    return { waiting: q.waiting, updatedAt: q.updatedAt };
  }

  async function stateSnapshot() {
    const h = await health();
    const pl = await platformState();
    return {
      version: VERSION,
      node: process.versions.node,
      os: process.platform, // 注意：platform 键是接口平台的状态，操作系统放在 os
      root: ROOT,
      bridge: { ...bridge.snapshot() },
      snowluma: { ...snowluma.snapshot(), dir: settings.snowlumaDir || null, info: snowInfo, update: updateInfo, lastMigration, releasesPage: SNOWLUMA_RELEASES_PAGE },
      platform: { ...pl, providers: await platformProviders() },
      services: await Promise.all(settings.services.map(serviceState)),
      napcat: {
        ...napcat.snapshot(), info: inspectNapCat(settings), external: !napcat.running && await portOpen(napcatWebuiPort()), home: napcatDefaultHome(settings),
        // 版本：运行中的以后端自报为准（经接口平台）；Windows 上不运行时也能从启动文件旁的 package.json 读到
        version: { runtime: napcatRuntimeVersion(pl.overview), file: napcatFileVersion(settings) },
        update: napcatUpdate,
        qr: qrInfo(pl),
        settings: { qqApp: settings.napcatQQApp || '', home: settings.napcatHome || '', command: settings.napcatCommand || '', quickLogin: settings.napcatQuickLogin || '' },
        releasesPage: process.platform === 'darwin' ? NAPCAT_MAC_INSTALLER_PAGE : NAPCAT_RELEASES_PAGE,
      },
      health: h,
    };
  }

  // ── 固定命令集 ──────────────────────────────────────────────────────────────
  const HELP = [
    '可用命令（不是系统终端，只能执行下面这些）：',
    '  status                     桥接运行概览、DSH/SnowLuma 连通情况',
    '  panic                      紧急关闭：全部会话降为只读',
    '  approvals                  查看待审批',
    '  audit [条数]               最近的管理审计记录',
    '  bridge start|stop|restart  启停桥接',
    '  platform start|stop|restart  启停接口平台',
    '  snowluma start|stop        启停 SnowLuma',
    '  napcat start|stop          启停 NapCat',
    '  clear                      清空本页面的显示（不删除日志文件）',
  ].join('\n');

  async function runCommand(text) {
    const parts = String(text ?? '').trim().split(/\s+/).filter(Boolean);
    const [cmd, a1, a2, a3] = parts;
    const say = (m) => bridge.note(`> ${parts.join(' ')}\n${m}`);
    switch ((cmd ?? '').toLowerCase()) {
      case '': return { ok: true };
      case 'help': case '?': say(HELP); return { ok: true };
      case 'clear': return { ok: true, clear: true };
      case 'status': {
        const s = await bridgeApi('/api/admin/status').catch((e) => ({ text: `桥接接口不可用：${e.message}` }));
        say(s.text ?? JSON.stringify(s));
        return { ok: true };
      }
      case 'panic': {
        const r = await bridgeApi('/api/admin/panic', { method: 'POST', body: {} }).catch((e) => ({ ok: false, error: e.message }));
        say(r.ok ? '已紧急关闭：全部会话降为只读' : `失败：${r.error}`);
        return { ok: !!r.ok };
      }
      case 'approvals': {
        const r = await bridgeApi('/api/admin/status').catch((e) => ({ approvals: [], error: e.message }));
        say(r.error ? r.error : (r.approvals?.length ? r.approvals.map((x) => `#${x.id} ${x.key} ${x.toolName}`).join('\n') : '没有待审批（可用控制台「会话与审批」页或 QQ 回复「通过 #编号」）'));
        return { ok: true };
      }
      case 'audit': {
        const n = Math.max(1, Math.min(100, Number(a1) || 20));
        const r = await bridgeApi(`/api/admin/audit?limit=${n}`).catch((e) => ({ entries: [], error: e.message }));
        say(r.error ? r.error : [`哈希链：${r.chain?.ok ? '完整' : '不一致'}`, ...r.entries.map((x) => `${x.time} ${x.event} ${x.source ?? ''}`)].join('\n'));
        return { ok: true };
      }
      case 'bridge': {
        if (a1 === 'start') { const r = bridge.start(); return r; }
        if (a1 === 'stop') return bridge.stop();
        if (a1 === 'restart') { await bridge.stop(); return bridge.start(); }
        say('用法：bridge start|stop|restart'); return { ok: false };
      }
      case 'platform': {
        if (a1 === 'start') return platform.start();
        if (a1 === 'stop') return platform.stop();
        if (a1 === 'restart') { await platform.stop(); return platform.start(); }
        say('用法：platform start|stop|restart'); return { ok: false };
      }
      case 'napcat': {
        if (a1 === 'start') return napcat.start();
        if (a1 === 'stop') return napcat.stop();
        say('用法：napcat start|stop'); return { ok: false };
      }
      case 'snowluma': {
        if (a1 === 'start') return snowluma.start();
        if (a1 === 'stop') return snowluma.stop();
        say('用法：snowluma start|stop'); return { ok: false };
      }
      default:
        say(`未知命令「${cmd}」。输入 help 查看可用命令。`);
        return { ok: false };
    }
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────
  const SEC = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  // 访问边界与控制台共用一份 config.access：默认只认回环，登记 publicHosts 后放行公网域名。
  const accessOf = () => {
    const cfg = bridgeConfig();
    return readAccessConfig(cfg.valid ? cfg.value?.access : undefined);
  };
  const boundPortOf = () => server.address()?.port ?? port;
  const hostOk = (host) => hostAllowed(host, { boundPort: boundPortOf(), access: accessOf() });
  const originOk = (origin) => originAllowed(origin, { boundPort: boundPortOf(), access: accessOf() });

  async function readBody(req) {
    const chunks = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > 256 * 1024) throw Object.assign(new Error('请求体过大'), { status: 413 }); chunks.push(c); }
    const t = Buffer.concat(chunks).toString('utf8');
    if (!t.trim()) return {};
    const v = JSON.parse(t);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 });
    return v;
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, obj, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type, ...SEC });
      res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
    };
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (!hostOk(String(req.headers.host ?? ''))) return send(403, { ok: false, error: 'Host 不被允许：如需公网访问，请在 config.json 的 access.publicHosts 里登记该域名' });
      // https 部署（穿透侧终结 TLS）时下发 HSTS，与控制台保持一致。
      if (accessOf().publicScheme === 'https') res.setHeader('Strict-Transport-Security', HSTS_HEADER['Strict-Transport-Security']);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        let html;
        try { html = fs.readFileSync(PAGE_FILE, 'utf8'); } catch { return send(500, '控制中心页面缺失：public/control-center/index.html', 'text/plain; charset=utf-8'); }
        return send(200, html, 'text/html; charset=utf-8');
      }
      // 与控制台共用的设计令牌/主题引导：固定文件，无路径参数，不经过 resolveStaticPath。
      if (req.method === 'GET' && SHARED_FILES.has(url.pathname)) {
        const shared = SHARED_FILES.get(url.pathname);
        let buf;
        try { buf = fs.readFileSync(shared.file); } catch { return send(500, `共享资源缺失：${path.relative(DEFAULT_ROOT, shared.file)}`, 'text/plain; charset=utf-8'); }
        res.writeHead(200, { 'content-type': shared.type, 'content-length': buf.length, ...SEC });
        return res.end(buf);
      }
      // 控制中心自己的静态资源（css / js / favicon）：只放行这一层目录，走与桥接控制台同一套路径守卫。
      if (req.method === 'GET' && url.pathname.startsWith('/control-center/')) {
        const resolved = resolveStaticPath(path.join(DEFAULT_ROOT, 'public', 'control-center'), url.pathname, { prefix: '/control-center/' });
        if (!resolved.ok) return send(404, { ok: false, error: '不存在' });
        return serveStaticFile(res, resolved);
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204, SEC); return res.end(); }
      if (!url.pathname.startsWith('/api/')) return send(404, { ok: false, error: '不存在' });
      if (!tokenEq(req.headers['x-control-token'], token)) return send(401, { ok: false, error: '需要控制中心令牌（见 state/control-center-token）' });
      if (req.method !== 'GET') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) return send(415, { ok: false, error: '请求必须是 application/json' });
        const origin = req.headers.origin;
        if (origin && !originOk(origin)) return send(403, { ok: false, error: '跨站请求被拒绝' });
      }
      const body = req.method === 'POST' ? await readBody(req) : {};
      const p = url.pathname;

      if (req.method === 'GET' && p === '/api/state') return send(200, { ok: true, ...(await stateSnapshot()) });
      // NapCat 登录二维码：只在等扫码时给；文件位置固定（不接受路径参数），必须是 PNG
      if (req.method === 'GET' && p === '/api/napcat/qrcode') {
        const snap = napcat.snapshot();
        const q = napcatQrStatus(settings, { running: snap.running, startedAt: snap.startedAt, loggedIn: napcatLoggedIn((await platformState()).overview) });
        const buf = q.waiting ? readNapCatQr(q.file) : null;
        if (!buf) return send(404, { ok: false, error: '现在没有需要扫的二维码（NapCat 没在等扫码登录）' });
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length, ...SEC });
        return res.end(buf);
      }
      if (p.startsWith('/api/ops/logs/')) {
        const registry = () => {
          const installed = (folder,manifest) => {
            const dir = path.join(ROOT,folder);
            if (!fs.existsSync(dir)) return [];
            return fs.readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory() &&
              fs.existsSync(path.join(dir,entry.name,manifest))).map(entry=>entry.name);
          };
          return { platforms:installed('profiles/platforms','platform.yml'),
            plugins:[...installed('builtin-plugins','plugin.json'),...installed('plugins','plugin.json')] };
        };
        return await handleLogRequest({ req,res,pathname:p,body,request:requestLogs,audit,send,registry });
      }
      // 打开桥接控制台：把桥接控制台令牌交给（已通过控制中心令牌鉴权的）本页，由页面带 ?token= 打开一次；
      // 桥接收到后把它换成 HttpOnly cookie，令牌随即从地址栏抹掉。用 POST，令牌不进任何 GET 地址。
      if (req.method === 'POST' && p === '/api/bridge/console-link') {
        const cfg = bridgeConfig();
        const port = consolePort(cfg.valid ? cfg.value : {});
        const tok = cfg.valid ? consoleToken(cfg.value) : '';
        // 从哪进来就回哪去：本机访问给回环地址，经公网入口进来给公网地址。
        // 以前是「只要登记过公网域名就一律给公网」，隧道一失效，本地入口也被跳到打不开的域名上。
        const access = readAccessConfig(cfg.valid ? cfg.value?.access : undefined);
        const base = addressFor(String(req.headers.host ?? ''), { boundPort: port, access }).origin;
        if (!tok) return send(200, { ok: true, url: `${base}/`, auto: false, note: '还没有桥接控制台令牌（桥接首次启动后生成），打开后需要手动输入' });
        return send(200, { ok: true, url: `${base}/?token=${encodeURIComponent(tok)}`, auto: true });
      }
      if (req.method === 'POST' && p === '/api/bridge/start') { bridge.resetRestarts(); return send(200, bridge.start()); }
      if (req.method === 'POST' && p === '/api/bridge/stop') return send(200, await bridge.stop());
      if (req.method === 'POST' && p === '/api/bridge/restart') { await bridge.stop(); bridge.resetRestarts(); return send(200, bridge.start()); }
      if (req.method === 'POST' && p === '/api/bridge/auto-restart') {
        settings.autoRestartBridge = body.enabled === true;
        bridge.setAutoRestart(settings.autoRestartBridge);
        saveSettings(settings);
        return send(200, { ok: true, autoRestart: settings.autoRestartBridge });
      }
      // ── 接口平台 ──
      if (req.method === 'POST' && p === '/api/platform/start') {
        if (!platform.running && await portOpen(platformPort())) return send(409, { ok: false, error: `端口 ${platformPort()} 已被占用：接口平台可能已经在别处运行（不是由控制中心启动的，这里不会接管它）。` });
        platform.resetRestarts();
        return send(200, platform.start());
      }
      if (req.method === 'POST' && p === '/api/platform/stop') return send(200, await platform.stop());
      if (req.method === 'POST' && p === '/api/platform/restart') { await platform.stop(); platform.resetRestarts(); return send(200, platform.start()); }
      if (req.method === 'POST' && p === '/api/platform/auto-restart') {
        settings.autoRestartPlatform = body.enabled === true;
        platform.setAutoRestart(settings.autoRestartPlatform);
        saveSettings(settings);
        return send(200, { ok: true, autoRestart: settings.autoRestartPlatform });
      }
      if (req.method === 'POST' && p === '/api/platform/link-bridge') {
        const r = await linkBridge(body.enabled === true);
        bridge.note(body.enabled === true ? '已把桥接的 SnowLuma 端点改为接口平台的 OneBot 兼容入口（原值已备份）。重启桥接后生效。' : '已恢复桥接直连 SnowLuma 的原配置。重启桥接后生效。');
        return send(200, { ...r, link: bridgeLinkState(), restartNeeded: bridge.running });
      }
      if (req.method === 'GET' && p === '/api/platform/providers') {
        try { return send(200, await platformApi('/v1/admin/providers')); } catch (e) { return send(503, { ok: false, error: `接口平台未运行或不可达：${e.message}` }); }
      }
      // 管理操作只转发这几类，不提供任意转发
      {
        const m = /^\/api\/platform\/(instances(?:\/[a-z0-9-]+(?:\/(?:connect|disconnect))?)?|accounts\/[^/]+\/bridge)$/.exec(p);
        if (m && req.method === 'POST') {
          try { return send(200, await platformApi(`/v1/admin/${m[1]}`, { method: 'POST', body })); } catch (e) { return send(e.status && e.status < 500 ? e.status : 503, { ok: false, error: e.message }); }
        }
      }
      if (req.method === 'POST' && p === '/api/command') {
        const r = await runCommand(body.text);
        return send(200, { ok: true, result: r });
      }
      if (req.method === 'POST' && p === '/api/snowluma/pick') {
        const picked = await pickFolderDialog({ initialDir: settings.snowlumaDir || ROOT });
        return send(200, { ok: true, dir: picked });
      }
      // 通用「浏览…」：只接受固定的用途（标题、种类、初始目录由这里决定，页面不能传任意参数）
      if (req.method === 'POST' && p === '/api/pick') {
        const mac = process.platform === 'darwin';
        const PURPOSES = {
          'napcat-home': { kind: 'folder', title: '选择 NapCat 的目录（含 config/onebot11_<QQ号>.json）', initialDir: napcatDefaultHome(settings) },
          'napcat-qqapp': { kind: 'app', title: '选择已切换为 NapCat 入口的 QQ.app', initialDir: '/Applications' },
          'napcat-command': process.platform === 'linux'
            ? { kind: 'file', title: '选择 NapCat 启动文件（.sh 脚本或可执行文件）', initialDir: settings.napcatCommand ? path.dirname(settings.napcatCommand) : '', extensions: [] }
            : { kind: 'file', title: '选择 NapCat 启动文件（NapCat.Shell 里的 .bat / .exe）', initialDir: settings.napcatCommand ? path.dirname(settings.napcatCommand) : '', extensions: ['bat', 'cmd', 'exe'] },
          'snowluma-dir': { kind: 'folder', title: '选择 SnowLuma 的解压目录（含 launcher.bat 的那一层）', initialDir: settings.snowlumaDir || ROOT },
        };
        const spec = PURPOSES[String(body.purpose ?? '')];
        if (!spec) return send(400, { ok: false, error: '不支持的选择用途' });
        if (spec.kind === 'app' && !mac) return send(400, { ok: false, error: '只有 macOS 需要选择 QQ.app' });
        return send(200, { ok: true, path: await pickDialog(spec) });
      }
      if (req.method === 'POST' && p === '/api/napcat/settings') {
        const v = validateNapCatSettings(body);
        if (!v.ok) return send(400, { ok: false, error: v.error });
        const before = napcatDefaultHome(settings);
        Object.assign(settings, v.patch);
        saveSettings(settings);
        const steps = [...v.notes];
        const after = napcatDefaultHome(settings);
        if (after !== before) steps.push(await syncPlatformHomeDir(after, 'napcat') ? '已同步给接口平台的 NapCat 实例' : '接口平台没运行或还没有 NapCat 实例：之后开启 NapCat 时会按新目录建实例');
        if (napcat.running && ('qqApp' in body || 'command' in body || 'quickLogin' in body)) steps.push('NapCat 正在运行：启动方式的改动在下次启动时生效');
        napcatUpdate = null;
        napcat.note(`NapCat 设置已保存${steps.length ? `：${steps.join('；')}` : ''}`);
        return send(200, { ok: true, steps, settings: { qqApp: settings.napcatQQApp || '', home: settings.napcatHome || '', command: settings.napcatCommand || '', quickLogin: settings.napcatQuickLogin || '' } });
      }
      if (req.method === 'POST' && p === '/api/napcat/check-update') {
        const pl = await platformState();
        const current = napcatRuntimeVersion(pl.overview) || napcatFileVersion(settings);
        try {
          napcatUpdate = { ...(await checkNapCatUpdate(current)), checkedAt: Date.now() };
          return send(200, { ok: true, update: napcatUpdate });
        } catch (e) {
          return send(502, { ok: false, error: `检查更新失败：${e?.message ?? e}` });
        }
      }
      if (req.method === 'POST' && p === '/api/napcat/open-download') {
        openBrowser(napcatUpdate?.pageUrl || (process.platform === 'darwin' ? NAPCAT_MAC_INSTALLER_PAGE : NAPCAT_RELEASES_PAGE));
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/snowluma/inspect') {
        return send(200, { ok: true, info: inspectSnowLumaDir(body.dir) });
      }
      if (req.method === 'POST' && p === '/api/snowluma/select') {
        if (snowluma.running) return send(409, { ok: false, error: '请先停止 SnowLuma 再更换目录' });
        const info = inspectSnowLumaDir(body.dir);
        if (!info.ok) return send(400, { ok: false, error: info.error });
        // 新目录缺账号配置和 WebUI 密码、旧目录却有：先不切换，提醒用「更新助手」迁移（用户确认「仍然切换」时带 force: true）
        const warn = body.force === true ? null : migrationWarning({ oldDir: settings.snowlumaDir, newDir: info.dir });
        if (warn) return send(200, { ok: true, switched: false, needMigrate: true, warning: warn.text, oldDir: warn.oldDir, newDir: warn.newDir, old: warn.old, info });
        settings.snowlumaDir = info.dir;
        saveSettings(settings);
        snowInfo = info;
        updateInfo = null;
        // 顺手把桥接配置里的用户侧平台 homeDir 对齐（token 自愈要从它的 config/onebot_<QQ>.json 读）。
        let homeDirSynced = false;
        const cfg = bridgeConfig();
        const platformCfg = cfg.valid ? platformConfigOf(cfg.value) : null;
        // 桥接经平台连接时不写桥接的 homeDir（它会被忽略）；平台的 SnowLuma 实例总是同步。
        const platformSynced = await syncPlatformHomeDir(info.dir);
        if (platformCfg && body.syncBridgeHomeDir !== false && platformCfg.views.userPlatform.viaPlatform !== true && platformCfg.views.userPlatform.homeDir !== info.dir) {
          try {
            patchUserPlatform(platformCfg.file, platformCfg.platforms, { homeDir: info.dir });
            homeDirSynced = true;
          } catch {}
        }
        snowluma.note(`已选择 SnowLuma 目录：${info.dir}（${info.version}，${info.edition === 'full' ? '完整版' : 'Lite 版'}）${homeDirSynced ? '；已同步 config.json 的 platforms.users.<当前平台>.transport.homeDir（重启桥接后生效）' : ''}${platformSynced ? '；已同步给接口平台的 SnowLuma 实例' : ''}`);
        return send(200, { ok: true, switched: true, info, homeDirSynced, platformSynced });
      }
      if (req.method === 'POST' && p === '/api/snowluma/start') {
        if (!snowluma.running && snowInfo.ok && await portOpen(snowInfo.webui.port)) {
          return send(409, { ok: false, error: `端口 ${snowInfo.webui.port} 已被占用：SnowLuma 可能已经在别处运行（例如你手动双击了 launcher.bat）。请先关掉那个，再从这里启动。` });
        }
        return send(200, snowluma.start());
      }
      if (req.method === 'POST' && p === '/api/snowluma/stop') return send(200, await snowluma.stop());
      if (req.method === 'POST' && p === '/api/napcat/start') {
        if (!napcat.running && await portOpen(napcatWebuiPort())) return send(409, { ok: false, error: `端口 ${napcatWebuiPort()} 已被占用：NapCat（QQ）可能已经在别处运行。请先完全退出那个 QQ，再从这里启动。` });
        return send(200, napcat.start());
      }
      if (req.method === 'POST' && p === '/api/napcat/stop') return send(200, await napcat.stop());
      {
        const m = /^\/api\/backends\/(snowluma|napcat)\/(on|off)$/.exec(p);
        if (m && req.method === 'POST') {
          const steps = m[2] === 'on' ? await backendOn(m[1]) : await backendOff(m[1]);
          for (const t of steps) (m[1] === 'napcat' ? napcat : snowluma).note(`[开启卡] ${t}`);
          return send(200, { ok: true, steps });
        }
      }
      // ── 服务：内置四项 + 用户添加的自定义进程 ─────────────────────────────
      if (req.method === 'GET' && p === '/api/services') {
        return send(200, { ok: true, services: await Promise.all(settings.services.map(serviceState)) });
      }
      if (req.method === 'POST' && p === '/api/services') {
        const svc = sanitizeService(body);
        if (BUILTIN_SERVICES[svc.id]) throw svcError('内置服务的 ID 不能占用');
        if (findService(svc.id)) throw svcError(`服务 ${svc.id} 已经存在`);
        settings.services.push(svc);
        saveSettings(settings);
        customProcess(svc);
        return send(200, { ok: true, services: await Promise.all(settings.services.map(serviceState)) });
      }
      {
        const m = /^\/api\/services\/([a-z0-9][a-z0-9-]{0,31})(?:\/(save|delete|start|stop|restart))?$/.exec(p);
        if (m) {
          const [, id, action = ''] = m;
          const svc = findService(id);
          if (!svc) throw svcError(`没有服务 ${id}`, 404);
          if (req.method !== 'POST') throw svcError('不支持的请求方法', 405);
          if (action === 'save') {
            if (svc.builtin) {
              if (body?.name !== undefined) svc.name = String(body.name).trim() || svc.name;
              if (body?.autoRestart !== undefined) { svc.autoRestart = !!body.autoRestart; syncLegacyAutoRestart(svc); }
            } else {
              Object.assign(svc, sanitizeService(body, svc));
              customProcs.get(id)?.setAutoRestart(svc.autoRestart !== false);
            }
            saveSettings(settings);
            return send(200, { ok: true, service: await serviceState(svc) });
          }
          if (action === 'delete') {
            if (svc.builtin) throw svcError('内置服务不能删除（可以在各自的面板里停用）');
            const proc = customProcs.get(id);
            if (proc) { await proc.stop(); customProcs.delete(id); }
            settings.services = settings.services.filter((s) => s.id !== id);
            saveSettings(settings);
            return send(200, { ok: true });
          }
          const proc = procOf(svc);
          if (!proc) throw svcError(`服务 ${id} 不能启动`);
          if (action === 'start') return send(200, proc.start());
          if (action === 'stop') return send(200, await proc.stop());
          if (action === 'restart') { await proc.stop(); return send(200, proc.start()); }
          throw svcError(`未知操作：${action}`);
        }
      }
      if (req.method === 'POST' && p === '/api/snowluma/check-update') {        if (!snowInfo.ok) return send(400, { ok: false, error: '请先选择 SnowLuma 目录' });
        try {
          updateInfo = { ...(await checkSnowLumaUpdate(snowInfo.version)), checkedAt: Date.now() };
          return send(200, { ok: true, update: updateInfo });
        } catch (e) {
          return send(502, { ok: false, error: `检查更新失败：${e?.message ?? e}` });
        }
      }
      if (req.method === 'POST' && p === '/api/snowluma/open-download') {
        openBrowser(updateInfo?.pageUrl || SNOWLUMA_RELEASES_PAGE);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/snowluma/migrate') {
        if (snowluma.running || (snowInfo.ok && await portOpen(snowInfo.webui.port))) return send(409, { ok: false, error: '迁移前必须先停止 SnowLuma（数据文件在被写入时复制可能不完整）' });
        if (!settings.snowlumaDir) return send(400, { ok: false, error: '还没有选择当前（旧）SnowLuma 目录' });
        const r = migrateSnowLumaData({ fromDir: settings.snowlumaDir, toDir: body.toDir, backupRoot: path.join(STATE_DIR, 'snowluma-backups'), includeLogs: body.includeLogs === true });
        lastMigration = { ...r, at: Date.now() };
        if (r.ok && body.switchTo !== false) {
          const info = inspectSnowLumaDir(body.toDir);
          settings.snowlumaDir = info.dir;
          saveSettings(settings);
          snowInfo = info;
          updateInfo = null;
          const cfg = bridgeConfig();
          if (cfg.valid) {
            try {
              const platformCfg = platformConfigOf(cfg.value);
              patchUserPlatform(platformCfg.file, platformCfg.platforms, { homeDir: info.dir });
            } catch {}
          }
        }
        snowluma.note(r.ok ? `数据迁移完成：${r.from} → ${r.to}，已备份到 ${r.backupDir}` : `数据迁移失败：${r.error}`);
        return send(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/snowluma/open-webui') {
        if (!snowInfo.ok) return send(400, { ok: false, error: '请先选择 SnowLuma 目录' });
        openBrowser(snowInfo.webui.url);
        return send(200, { ok: true, url: snowInfo.webui.url });
      }
      if (req.method === 'POST' && p === '/api/exit') {
        send(200, { ok: true });
        setTimeout(() => { void shutdown('页面上点击了「退出控制中心」'); }, 100);
        return;
      }
      return send(404, { ok: false, error: '不存在的接口' });
    } catch (error) {
      try { send(error?.status ?? 500, { ok: false, error: String(error?.message ?? error) }); } catch {}
    }
  });

  let shuttingDown = false;
  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`正在退出（${reason}）：先停止由控制中心启动的进程…`);
    await Promise.allSettled([bridge, snowluma, napcat, platform, ...customProcs.values()].map((p) => p.stop()));
    try { const l = readJson(LOCK_FILE); if (l?.pid === process.pid) fs.unlinkSync(LOCK_FILE); } catch {}
    await store.close();
    await new Promise(r=>{ server.close(r); server.closeAllConnections(); });
    if (exitOnShutdown) process.exit(0);
  }
  if (installSignalHandlers) {
    process.on('SIGINT', () => { void shutdown('Ctrl+C'); });
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.on('SIGHUP', () => { void shutdown('窗口关闭'); });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, readAccessConfig(bridgeConfig().value?.access).bind, resolve);
  }).catch((error) => {
    if (error?.code === 'EADDRINUSE') throw new Error(`端口 ${port} 被占用。可在 state/control-center.json 里改 "port"，或设置环境变量 QQ_BRIDGE_CONTROL_PORT`);
    throw error;
  });
  atomicWriteJsonFile(LOCK_FILE, { pid: process.pid, port: server.address().port, startedAt: Date.now() });
  bridge.note(`控制中心 v${VERSION} 已启动。桥接尚未启动 —— 点击「启动桥接」（或在下方输入 bridge start）。`);
  if (!bridgeConfig().valid) bridge.note(bridgeConfig().error);
  platform.note('接口平台尚未启动 —— 需要时点击「启动接口平台」。启动后桥接不会自动改道，要经平台收发请在「设置」里点「接入桥接」。');
  snowluma.note(snowInfo.ok ? `SnowLuma 目录：${snowInfo.dir}（${snowInfo.version}）。未启动 —— 需要时点击「启动 SnowLuma」。` : '尚未选择 SnowLuma 目录。');
  const startupAccess = readAccessConfig(bridgeConfig().value?.access);
  const startupPort = server.address().port;
  const startupHost = startupAccess.bind === '0.0.0.0' || startupAccess.bind === '::' ? '127.0.0.1' : startupAccess.bind;
  log(['WebUI 地址：', `\t内网：http://${startupHost}:${startupPort}`, ...publicOrigins(startupAccess).map((origin) => `\t公网：${origin}`)].join('\n'));
  log('控制台令牌保存在 state/control-center-token');
  if (startupAccess.bind !== '127.0.0.1') {
    log(`⚠ 控制中心监听在 ${startupAccess.bind}（不只是本机回环）：任何能到达该端口的人都会看到页面。请确认前面有防火墙或 TLS 反代。`);
  }
  if (open) openBrowser(`http://127.0.0.1:${server.address().port}/#t=${token}`);
  return { server, bridge, snowluma, napcat, platform, token, port: server.address().port, shutdown, runCommand, settings, pageUrl };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startControlCenter({ open: !process.argv.includes('--no-open') }).catch((error) => {
    console.error(`[控制中心] 启动失败：${error?.message ?? error}`);
    process.exit(1);
  });
}
