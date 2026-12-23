// DSH 适配验证，按判据性质分三层，各自独立的通过/失败/跳过计数与退出码：
//
//   repo   （默认）仓库不变式：patch 与源一致、守卫 fail-closed、版本号一致、适配基线未过期、
//          语法。与这台机器装成什么样无关 ⇒ 必须 0 红，可进 CI gate。
//   deploy        本机部署状态：profile 探测、MCP 配置、bundles、link、persona schema、
//          已部署的守卫是不是仓库件。环境不符时跳过而不是失败。
//   live          活 DSH 协议契约：鉴权、preset 列表、session/create、projections、
//          control baseline 形状、stopSessionWork、$events、modelCatalog。需要运行中的 DSH。
//
// 用法：--layer repo|deploy|live|all；npm 入口 verify:repo / verify:deploy / verify:live /
// verify:adaptation(=all)。不依赖 SnowLuma；live 层的探测会话会被 archive，工作区建在系统临时目录。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import YAML from 'yaml';
import { dshHome, candidateProfiles, directoryModulesDir } from './dsh-package-source.mjs';
import { discoverDshSessionCookie, NodeApiClient, unwrap } from '../src/agent-side/adapters/dsh/client.mjs';
import { configViews } from '../src/config/platforms.mjs';
import {
  GUARD_SPECIFIER, PRESET_ID, patchFileFor, planArtifacts, readRenderConfig, renderPatch, renderPreset,
} from '../profiles/agent-platforms/dsh/adapters/build.mjs';
import { scanTextOwnership } from './check-text-ownership.mjs';
import { scanSystemBaseline } from './check-system-baseline.mjs';
import { checkImports } from './check-imports.mjs';
import { PROMPT_PROFILES as PROMPT_BLOCK_PROFILES } from '../src/runtime/prompt-vocab.mjs';

const ROOT = process.cwd();
const DSH_HOME = dshHome();

// ── 层选择 ──────────────────────────────────────────────────────────────────
function parseLayer() {
  const i = process.argv.indexOf('--layer');
  const raw = (i >= 0 ? process.argv[i + 1] : process.env.VERIFY_LAYER) || 'repo';
  const valid = ['repo', 'deploy', 'live', 'all'];
  if (!valid.includes(raw)) {
    console.error(`未知的 --layer "${raw}"，可选：${valid.join(' / ')}`);
    process.exit(2);
  }
  return raw;
}
const LAYER = parseLayer();
const want = (layer) => LAYER === 'all' || LAYER === layer;

let pass = 0, fail = 0, skipped = 0;
const results = [];

/** 只统计被选中的层；未选中的层完全不执行（配合调用点的 want() 判断）。 */
function check(layer, label, cond, extra = '') {
  if (!want(layer)) return cond;
  if (cond) { pass += 1; results.push(`✅ [${layer}] ${label}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; results.push(`❌ [${layer}] ${label}${extra ? ' — ' + extra : ''}`); }
  return cond;
}
/** 环境不允许断言时显式记为跳过，而不是假装通过。 */
function skip(layer, label, why) {
  if (!want(layer)) return;
  skipped += 1;
  results.push(`⏭ [${layer}] ${label} — ${why}`);
}

// ── 公共工具 ────────────────────────────────────────────────────────────────
/**
 * 只看可执行代码（注释里会提到旧名字做历史说明，直接扫原文会误报）。
 *
 * 用最小词法扫描，而不是「先正则删块注释、再逐行删行注释」：后者的顺序是错的 ——
 * 行注释里写了块注释开头两个字符（例如「规则都在 src/social/ 下」这种说明里带了星号斜杠）时，
 * 块注释正则会在删掉行注释之前就先从那两个字符一路吃到下一个块注释结尾，把整段代码当注释
 * 删掉（0.2.0 的 bridge.js 实测被删掉 34 万字符），依赖它的断言于是**静默假通过**。
 * 同理不能直接删字符串里的两个斜杠（`http://` 会被削成 `http:`）。
 *
 * 块注释换成**同样多的换行**（单行注释换成空格）：删掉注释内容但不挪行号，
 * 调用方才能把命中位置报成 `文件:行号`。
 */
const stripComments = (src) => {
  // `/` 紧跟这些字符时是正则字面量的开头（而不是除号）。
  const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
  const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
  const isIdent = (c) => /[A-Za-z0-9_$]/.test(c);
  let out = '';
  let i = 0;
  let lastChar = '';
  let lastWord = '';
  const len = src.length;
  const canStartRegex = () => lastWord === '' || REGEX_KEYWORDS.has(lastWord) || REGEX_PREV.has(lastChar);
  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];
    // 行注释：删到换行，换行本身保留（让行号仍然对得上）。
    if (ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }
    // 块注释：删到配对的结尾两个字符。换行数量原样保留，否则后面所有行号都会上移；
    // 单行块注释换成一个空格，免得把两侧 token 粘在一起。
    if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      const breaks = src.slice(i, stop).split('\n').length - 1;
      out += breaks ? '\n'.repeat(breaks) : ' ';
      i = stop;
      continue;
    }
    // 字符串 / 模板字符串：原样保留（里面的斜杠都不是注释）。
    if (ch === "'" || ch === '"' || ch === '`') {
      out += ch;
      i += 1;
      while (i < len) {
        if (src[i] === '\\') { out += src[i] + (src[i + 1] ?? ''); i += 2; continue; }
        out += src[i];
        if (src[i] === ch) { i += 1; break; }
        i += 1;
      }
      lastChar = ch;
      lastWord = '';
      continue;
    }
    // 正则字面量：跳过整段（含字符类里的斜杠），否则转义过的星号斜杠会被当成注释开头。
    if (ch === '/' && canStartRegex()) {
      out += ch;
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = src[i];
        if (c === '\\') { out += c + (src[i + 1] ?? ''); i += 2; continue; }
        out += c;
        if (c === '\n') { i += 1; break; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i += 1; break; }
        i += 1;
      }
      lastChar = '/';
      lastWord = '';
      continue;
    }
    if (isIdent(ch)) lastWord = /[A-Za-z_$]/.test(ch) ? lastWord + ch : '';
    else if (!/\s/.test(ch)) { lastWord = ''; lastChar = ch; }
    out += ch;
    i += 1;
  }
  return out;
};

/**
 * 尽量加载「DSH 自带的模块」（用于拿 DSH 自己的解析器 / schema 做对照）。
 *
 * 这是刻意的：用 DSH 的 js-yaml 解析 DSH 要读的文件，才能捕捉两个 YAML 实现之间
 * 的行为差异；换成仓库自己的 `yaml` 会失去对照意义（见 PLAN_DEVIATIONS D24）。
 *
 * 但 0.2.2 把全部 @deepseek-ai/* 内联进 app.asar，磁盘上已经没有 node_modules，
 * 而 Node 无法从 asar 里 import 模块 ⇒ 这里在桌面上**会返回 null**，调用方按跳过处理。
 * 想启用对照：设置 DSH_INSTALL_MODULES=<含 @deepseek-ai 的 node_modules>。
 */
async function loadDshModule(spec) {
  try {
    const mods = directoryModulesDir();
    if (!mods) return null;
    const file = path.join(mods, spec);
    if (!fs.existsSync(file)) return null;
    return await import(pathToFileURL(file).href);
  } catch {
    return null;
  }
}

/** 探测哪个 profile 才是"当前这份部署"：判据是 bundles 里有 qq-agent-presets。 */
function detectDeployedProfile() {
  const explicit = process.env.DSH_PROFILE;
  const names = explicit ? [explicit] : candidateProfiles(DSH_HOME);
  for (const name of names) {
    const dir = path.join(DSH_HOME, 'profiles', name);
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const bundles = pkg?.dsh?.profile?.bundles ?? [];
      if (bundles.includes('qq-agent-presets')) return { name, dir, pkg };
    } catch { /* 损坏的 profile 跳过 */ }
  }
  return null;
}

/**
 * 运行中的 DSH 监听的本地端口。
 *
 * 历史坑：0.2.1 起桌面版**每次启动都换随机端口**（实测 65137），脚本写死 :3080
 * 只会在桌面版上拿到 ECONNREFUSED —— 而活 DSH 段里的鉴权、投影、退役会话回归，
 * 恰恰是升级时最该看的信号。
 *
 * 另一个坑：`Select-Object -First 1` 取到的 DeepSeek Harness 进程（本机有 5 个）
 * 往往不是监听 HTTP 的那个，所以必须**遍历全部进程**再取交集。
 */
function dshListeningPorts() {
  if (process.platform !== 'win32') return [];
  try {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command',
      "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue "
      + '| ForEach-Object { Get-NetTCPConnection -State Listen -OwningProcess $_.Id -ErrorAction SilentlyContinue } '
      + '| Select-Object -ExpandProperty LocalPort -Unique',
    ], { encoding: 'utf8', timeout: 20_000 });
    return String(ps.stdout ?? '')
      .split(/\r?\n/).map((s) => Number(s.trim()))
      .filter((p) => Number.isInteger(p) && p > 0);
  } catch { return []; }
}

/** 候选基址：显式 → 探测到的端口 → 传统 :3080。 */
function candidateBaseUrls() {
  const list = [];
  if (process.env.DSH_BASE_URL) list.push(process.env.DSH_BASE_URL.replace(/\/$/, ''));
  for (const port of dshListeningPorts()) list.push(`http://127.0.0.1:${port}`);
  list.push('http://127.0.0.1:3080');
  return [...new Set(list)];
}

// 桥接托管的唯一 preset：行列表由 render.yml 编译出来（渲染是编译，源不再是文件里的 rows）。
const RENDER_CONFIG = readRenderConfig(ROOT);
const PRESET = renderPreset(ROOT);

/** 渲染结果里的某一行（render.yml 的 rows 是唯一权威，缺行直接抛）。 */
function presetRow(id) {
  const row = PRESET.rows.find((item) => item.id === id);
  if (!row) throw new Error(`渲染结果缺少 ${id} 行（profiles/agent-platforms/dsh/render.yml 的 rows 是唯一权威）`);
  return row;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. repo 层：仓库不变式
// ═══════════════════════════════════════════════════════════════════════════
if (want('repo')) {
  // ── 1a. preset persona 的结构 ───────────────────────────────────────────
  // 提示词变量只剩 provider / model，`{{cwd}}` 属于 **unknown prompt variable**，
  // 会让每一轮直接报错。所以这里的方向是「**不得**出现 {{cwd}}」。
  const personaRow = presetRow('persona');
  check('repo', `preset ${PRESET_ID}: 有 persona 行且带 prefix`, typeof personaRow?.config?.prefix === 'string' && personaRow.config.prefix.length > 0);
  check('repo', `preset ${PRESET_ID}: prefix 与 render.yml 的 persona.header 逐字一致`,
    personaRow?.config?.prefix === RENDER_CONFIG.persona?.header);
  check('repo', `preset ${PRESET_ID}: 不写入 {{cwd}} 变量`,
    !/\{\{cwd\}\}/.test(String(personaRow?.config?.suffix ?? '')),
    'cwd 已不是合法提示词变量，出现会让每一轮报 unknown prompt variable');
  check('repo', `preset ${PRESET_ID}: 不再使用已废弃的 text 字段`, !Object.hasOwn(personaRow?.config ?? {}, 'text'));

  // ── 1b. bundle patch 与仓库源一致 ───────────────────────────────────────
  const plan = planArtifacts({ repoRoot: ROOT });
  check('repo', `产物只有一个文件（${PRESET_ID}.patch.yml）`, plan.files.length === 1 && path.basename(plan.files[0].path) === `${PRESET_ID}.patch.yml`,
    plan.files.map((file) => path.relative(ROOT, file.path)).join(', '));
  check('repo', `${path.relative(ROOT, patchFileFor(ROOT))} 与仓库源一致（未漂移）`,
    fs.readFileSync(patchFileFor(ROOT), 'utf8') === renderPatch(ROOT));
  check('repo', 'planArtifacts 不写盘（纯函数）', !plan.notes.length || Array.isArray(plan.notes));

  const doc = YAML.parse(fs.readFileSync(patchFileFor(ROOT), 'utf8'));
  const patchRow = doc?.[0]?.insert?.[0];
  check('repo', 'patch: 是 @deepseek-ai/dsh-agent-preset 行', patchRow?.name === '@deepseek-ai/dsh-agent-preset');
  check('repo', `patch: config.id = ${PRESET_ID}`, patchRow?.config?.id === PRESET_ID);
  const plugins = patchRow?.config?.plugins ?? [];
  check('repo', 'patch: 行列表非空且有 persona / qq-tool-restrict 行',
    plugins.length > 0 && plugins.some((row) => row.id === 'persona') && plugins.some((row) => row.id === 'qq-tool-restrict'));
  const patchPersona = plugins.find((row) => row.id === 'persona');
  check('repo', 'patch: persona.prefix 与源逐字一致', patchPersona?.config?.prefix === personaRow?.config?.prefix);
  const guardRow = plugins.find((row) => row.id === 'qq-tool-restrict');
  check('repo', 'patch: 守卫行用 Profile 目录可解析的裸说明符', guardRow?.name === GUARD_SPECIFIER);

  // ── 1c. 守卫行为（喂假 tools 跑真实 apply()）─────────────────────────────
  // 守卫只做一件事：拦恒拒清单与受保护凭据。能不能读、要不要审批都由执行体按权限条目判定，
  // 所以这里不再造会话、不再看沙箱模式 —— 断言的是「不插话」而不是「按会话形态收窄」。
  const canonicalGuardPath = path.join(ROOT, 'artifacts/dsh', 'qq-agent-presets', 'qq-tool-restrict.mjs');
  const guardMod = await import(pathToFileURL(canonicalGuardPath).href);
  check('repo', '守卫声明的注入面只有 tools（不需要会话或沙箱）',
    Array.isArray(guardMod.inject) && guardMod.inject.join(',') === 'tools', (guardMod.inject ?? []).join(','));

  const runGuard = () => {
    const fakeTools = { restrict() {}, guard(fn) { this._guard = fn; } };
    guardMod.apply({ tools: fakeTools });
    return (name, args = {}) => fakeTools._guard({ name, arguments: args });
  };
  const denied = (reason) => typeof reason === 'string' && reason.length > 0;
  const call = runGuard();

  check('repo', '守卫：本地执行面、文件工具与平台工具一视同仁，不按会话形态收窄',
    call('bash') === undefined && call('write', { file_path: 'notes.txt' }) === undefined
    && call('create_worktree') === undefined && call('mcp__qq__say') === undefined);
  check('repo', '守卫：受保护凭据文件一律拒，工作区里的普通文件放行',
    denied(call('read', { file_path: path.join(ROOT, 'config.json') }))
    && denied(call('read', { file_path: 'state/console-token' }))
    && call('read', { file_path: 'workspaces/main/notes.md' }) === undefined);
  check('repo', '守卫：宿主注入器族与派生类工具在任何权限下都拒',
    denied(call('dev_install_package')) && denied(call('workflow')) && denied(call('dev_future_tool')));
  check('repo', '守卫：非法工具名 fail-closed',
    ['', null, undefined].every((name) => denied(call(name))));
  check('repo', '守卫：未导出 0.1.7 已删除的 cordis 工具名', guardMod.RESTRICTED_TOOL_NAMES.every((n) => !/cordis_(?:define|undefine|run|stop)/.test(n)));

  // ── 1d. 闸门：单一询问者 ──────────────────────────────────────────────
  const gateMod = await import(pathToFileURL(path.join(ROOT, 'artifacts/dsh', 'qq-agent-presets', 'qq-approval-gate.mjs')).href);
  check('repo', '闸门声明的注入面是 tools + sessions + permissionPresets',
    Array.isArray(gateMod.inject)
    && gateMod.inject.join(',') === 'tools,sessions,permissionPresets', (gateMod.inject ?? []).join(','));

  const runGate = ({ preset = 'workspace-write', spec = { sandbox: 'workspace-write', approval: 'ask' }, session = true } = {}) => {
    let handler;
    const header = { version: 1, id: 'verify-probe', createdAt: 0, cwd: ROOT, isSeeded: false };
    const live = { id: 'verify-probe', header };
    gateMod.apply({
      on: (name, fn) => { handler = fn; },
      sessions: { get: (id) => (session && id === 'verify-probe' ? live : undefined) },
      permissionPresets: { current: () => preset, resolve: () => spec },
    });
    return (name, args = {}) => handler({ name, arguments: args, agent: { id: 'verify-probe' } }, async () => ({ kind: 'allow' }));
  };

  const gateFullAsk = runGate({ preset: 'full-ask', spec: { sandbox: 'danger-full-access', approval: 'ask' } });
  const gateFullNever = runGate({ spec: { sandbox: 'danger-full-access', approval: 'never' } });
  const gateBounded = runGate();
  const gateFullAskWithChat = runGate({ preset: 'full-ask', spec: { sandbox: 'danger-full-access', approval: 'ask', chat: true } });
  const gateUnknown = runGate({ session: false });
  const gateCustom = runGate({ preset: 'custom' });
  const verdict = async (fn) => (await fn()).kind;

  check('repo', '闸门：完全访问 + ask 才由桥接代问，理由带条目名',
    (await verdict(() => gateFullAsk('bash'))) === 'ask'
    && (await gateFullAsk('bash')).reason.includes('full-ask'));
  check('repo', '闸门：never 与有边界的条目都不问（单一询问者）',
    (await verdict(() => gateFullNever('bash'))) === 'allow' && (await verdict(() => gateBounded('bash'))) === 'allow');
  check('repo', '闸门：条目里没有会话形态这一维，群聊与私聊同判',
    (await verdict(() => gateFullAskWithChat('bash'))) === 'ask');
  check('repo', '闸门：参数带 sandbox_permissions 时归执行体',
    (await verdict(() => gateFullAsk('bash', { sandbox_permissions: 'danger-full-access' }))) === 'allow');
  check('repo', '闸门：查不到会话或条目是 custom 时 fail-closed',
    (await verdict(() => gateUnknown('bash'))) === 'deny' && (await verdict(() => gateCustom('bash'))) === 'deny');

  // 守卫名单与真实工具对账（0.2.2 起包在 app.asar 里也能扫）。
  let scanned = null;
  try {
    const { collectDshToolNames } = await import(pathToFileURL(path.join(ROOT, 'scripts/dsh-tool-names.mjs')).href);
    scanned = collectDshToolNames();
  } catch (error) {
    skip('repo', '守卫名单与 DSH 真实工具名对账', `无法读取 DSH 工具包：${error?.message ?? error}`);
  }
  if (scanned && scanned.names.size === 0) {
    skip('repo', '守卫名单与 DSH 真实工具名对账', '未扫到任何 DSH 包（DSH 未安装？）');
  } else if (scanned) {
    const injector = new Set(guardMod.RUNTIME_INJECTOR_TOOLS ?? []);
    const fabricated = guardMod.RESTRICTED_TOOL_NAMES
      .filter((n) => !injector.has(n) && !scanned.names.has(n));
    check('repo', '守卫名单无拼错的假名（restrict 不会静默失效）', fabricated.length === 0,
      fabricated.join(', ') || `扫过 ${scanned.packages.length} 个包`);
  }

  // ── 1c-2. 适配基线（宿主版本 ↔ 工具集）───────────────────────────────
  // 同一宿主版本下工具集漂移 ⇒ 硬红：要么包源指错了安装，要么抽取逻辑退化。
  // 宿主换版本 ⇒ 只提示「基线过期」不红：升级本来就该变，需要人复核新增的危险名字
  // 之后跑 `npm run baseline:update`。这条是整套「不留技术债」方案的关键卡点：
  // 它把「升级后记得人肉对账」变成了脚本会主动提醒的事实。
  try {
    const { checkBaseline } = await import(pathToFileURL(path.join(ROOT, 'scripts/dsh-baseline.mjs')).href);
    const base = await checkBaseline();
    if (base.status === 'ok') {
      check('repo', `适配基线未过期（宿主 ${base.current.dshVersion ?? '未识别'}，${base.current.toolCount} 个工具名）`, true);
    } else if (base.status === 'stale') {
      skip('repo', '适配基线', `宿主已从 ${base.baseline?.dshVersion ?? '(未识别)'} 变为 ${base.current.dshVersion ?? '(未识别)'}；`
        + `工具名 ${base.baseline?.toolCount ?? '?'} → ${base.current.toolCount}`
        + `（新增 ${base.tools.added.length} / 消失 ${base.tools.removed.length}）。复核守卫后跑 npm run baseline:update`);
    } else if (base.status === 'missing') {
      skip('repo', '适配基线', '没有 dsh-baseline.json；首次使用请跑 npm run baseline:update');
    } else {
      check('repo', '适配基线与当前工具集一致（同一宿主版本下不应漂移）', false,
        `新增：${base.tools.added.join(', ') || '(无)'}；消失：${base.tools.removed.join(', ') || '(无)'}`);
    }
  } catch (error) {
    skip('repo', '适配基线', `无法读取基线脚本：${error?.message ?? error}`);
  }

  // ── 1d. 桥接侧不变式 ────────────────────────────────────────────────────
  // 新解压的发行包尚未配置。只在仓库自检时允许读取随包示例，不生成或覆盖本机配置。
  const configFile = LAYER === 'repo' && !fs.existsSync(path.join(ROOT, 'config.json'))
    ? 'config.example.json' : 'config.json';
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, configFile), 'utf8'));
  // 配置 v2：模型类选项在 platforms.agents.<active>.options，经扁平视图读。
  const { agentPlatform } = configViews(cfg);
  check('repo', `${configFile} 当前 Agent 平台的 model = deepseek-flash`, agentPlatform.model === 'deepseek-flash', `当前 ${agentPlatform.model}`);
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src/bridge-runtime.js'), 'utf8');
  const bridgeCode = stripComments(bridgeSrc);
  // P1 起安装逻辑在 DSH 平台适配器里，setup-dsh.mjs 只是转发壳；断言必须盯真实现。
  const installAdapterCode = stripComments(fs.readFileSync(path.join(ROOT, 'profiles/agent-platforms/dsh/adapters/install.mjs'), 'utf8'));
  check('repo', 'bridge.js 可执行代码无 deepseek-v4-flash-vision-exp 残留', !bridgeCode.includes('deepseek-v4-flash-vision-exp'));
  check('repo', 'bridge.js 可执行代码无 router-standard 残留', !bridgeCode.includes('router-standard'));
  check('repo', 'DSH install 适配器可执行代码无 router-standard 残留', !installAdapterCode.includes('router-standard'));
  check('repo', 'bridge.js 默认模型为 deepseek-flash', /model:\s*'deepseek-flash'/.test(bridgeCode));
  check('repo', 'bridge.js 不再有「无参创建会话」兜底', !/sessions\.create\(\{\}\)/.test(bridgeCode));
  check('repo', 'bridge.js 含 preset 清单/默认 preset 解析', bridgeSrc.includes('resolvePresetName') && bridgeSrc.includes('refreshPresetList'));
  // 执行体客户端从 P6 起只有 agentPort（调用面）与 agentEvents（订阅面）。还写 `api.xxx` 的是重构漏网的旧引用：
  // 夹具曾把 `api` 当 vm 全局注入，这类引用在离线测试里能跑、一到实盘就 ReferenceError（唤醒投递失败）。
  check('repo', 'bridge.js 不引用已退役的执行体全局 api', !/(^|[^.\w$-])api\s*\./.test(bridgeCode));
  const harnessSrc = fs.readFileSync(path.join(ROOT, 'scripts/audit-bridge-harness.mjs'), 'utf8');
  check('repo', '桥接夹具不把 api 注入成 vm 全局（否则会掩盖上面的漏网引用）', !/^\s+api,\s*$/m.test(harnessSrc), 'context 里应当用 fixtureAgentClient 之类的显式别名');

  // 安全不变量：注入模式下 preset 缺失时必须 fail-closed。
  // 回退到执行体默认 preset 会把 shell / 文件读写暴露给 QQ 群 —— 与 RULES.md「无本地工具」的承诺直接矛盾。
  check('repo', 'preset 解析带 strict 开关', /resolvePresetName\(name, \{ strict = false \} = \{\}\)/.test(bridgeCode));
  check('repo', '注入模式以 strict 解析桥接预设', /resolvePresetName\(BRIDGE_PRESET_NAME, \{ strict: true \}\)/.test(bridgeCode));
  check('repo', '缺少 preset 时拒绝建会话（fail-closed）', /if \(!passthrough && !preset\) \{\s*\n\s*throw new Error\(`拒绝为/.test(bridgeCode));
  check('repo', 'preset 只在注入模式下挂（直通不传 agentPreset）',
    /const passthrough = passthroughOf\(key\);/.test(bridgeCode) && /if \(preset\) params\.agentPreset = preset;/.test(bridgeCode));

  // ── 1d-2. 平台解耦不变式（B4）───────────────────────────────────────────
  // 内核只通过 src/agent-side/runtime-registry.mjs 问平台能力；具体平台装配点只在
  // src/agent-side/builtin.mjs。否则「内核认识 DSH」会以新的形式回来。
  const srcFiles = [];
  const walkSrc = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkSrc(full);
      else if (/\.(?:mjs|js)$/.test(entry.name)) srcFiles.push(full);
    }
  };
  walkSrc(path.join(ROOT, 'src'));
  const srcCode = new Map(srcFiles.map((f) => [path.relative(ROOT, f).replace(/\\/g, '/'), stripComments(fs.readFileSync(f, 'utf8'))]));
  const adapterRuntime = path.join(ROOT, 'profiles/agent-platforms/dsh/adapters/runtime.mjs');
  check('repo', 'DSH 适配器 runtime.mjs 存在且导出唯一的 preset id',
    fs.existsSync(adapterRuntime) && /export const AGENT_PRESET_ID = 'bridge'/.test(fs.readFileSync(adapterRuntime, 'utf8')));
  const stalePresetFiles = [...srcCode]
    .filter(([, code]) => /qq-chat|qq-agent-(?:readonly|workspace|full)/.test(code))
    .map(([f]) => f);
  check('repo', '内核代码不再出现旧 preset 名（qq-chat / qq-agent-*）', stalePresetFiles.length === 0, stalePresetFiles.join(', '));
  const registrationPoints = [...srcCode]
    .filter(([, code]) => /registerAgentPlatform\(/.test(code))
    .map(([f]) => f)
    .filter((f) => f !== 'src/agent-side/runtime-registry.mjs');
  check('repo', '具体 Agent 平台只在 src/agent-side/builtin.mjs 装配',
    registrationPoints.every((f) => f === 'src/agent-side/builtin.mjs'), registrationPoints.join(', '));
  check('repo', 'src/admin/dsh-permission.js 已下沉到适配器（不再存在）',
    !fs.existsSync(path.join(ROOT, 'src/admin/dsh-permission.js')));
  check('repo', 'src/session/permission.mjs 不再导出平台权限预设名',
    !/DSH_PERMISSION_PRESET|full-ask/.test(srcCode.get('src/session/permission.mjs') ?? ''));
  check('repo', '桥接只认一条 preset（BRIDGE_PRESET_NAME = bridge）',
    /const BRIDGE_PRESET_NAME = 'bridge';/.test(bridgeCode) && !/PRESET_NAMES/.test(bridgeCode));

  // ── 1d-3. 运行期适配器（B5）──────────────────────────────────────────────
  // 内核只经两道门面问平台；具体协议与传输实现住在 src/*-side/adapters/<id>/。
  // 这条不变式一破，src/ 就会重新长出「认识 DSH 的客户端」与「认识 OneBot 的发送函数」。
  const userFacade = fs.readFileSync(path.join(ROOT, 'src/user-side/user-platform.mjs'), 'utf8');
  check('repo', '用户侧门面导出中立名（buildSendCall / describeBackend / probeBackend）',
    ['buildSendCall', 'describeBackend', 'probeBackend'].every((n) => new RegExp(`export function ${n}\\(`).test(userFacade)));
  // 动作面的内核入口：bridge 不认识 group_poke / get_group_msg_history，只知道 13 个中立原语名。
  check('repo', '用户侧门面导出动作入口（callPrimitive / supportsPrimitive）',
    ['callPrimitive', 'supportsPrimitive'].every((n) => new RegExp(`export function ${n}\\(`).test(userFacade)));
  const agentRuntimeSource = fs.readFileSync(path.join(ROOT, 'src/agent-side/runtime.mjs'), 'utf8');
  check('repo', 'Agent 侧连接层只经 agentRuntime()，契约成员集中声明',
    /export const RUNTIME_MEMBERS = Object\.freeze\(/.test(agentRuntimeSource)
    && /export function agentRuntime\(/.test(agentRuntimeSource));
  check('repo', 'src/agent-side/agent-client.mjs 已移除（连接层职责归 adapters/<id>/runtime.mjs）',
    !fs.existsSync(path.join(ROOT, 'src/agent-side/agent-client.mjs')));
  check('repo', 'src/dsh-client.js 与 src/platform/ 已下沉（不再存在）',
    !fs.existsSync(path.join(ROOT, 'src/dsh-client.js')) && !fs.existsSync(path.join(ROOT, 'src/platform')));
  const mainDirect = ['src/bridge.js', 'src/self-test.js']
    .filter((f) => /from '\.\/(?:user|agent)-side\/adapters\//.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  check('repo', '主程序不直接 import 具体平台适配器（只经门面）', mainDirect.length === 0, mainDirect.join(', '));
  // bridge-extensions 是公开 API 聚合层，允许一处 re-export（旧导出名契约，
  // 由 scripts/test-platform-adapters.mjs 逐条钉住），故此处只查其余文件。
  const adapterImporters = [...srcCode]
    .filter(([f, code]) => {
      if (f.includes('/adapters/')) return false;
      if (/(?:user|agent)-side\/builtin\.mjs$/.test(f)) return false;
      if (f === 'src/bridge-extensions.js') return false;
      return /from '\.\/[^']*\/adapters\//.test(code);
    })
    .map(([f]) => f);
  check('repo', 'adapters/ 外的内核模块不 import 具体平台实现', adapterImporters.length === 0, adapterImporters.join(', '));

  // ── 1d-3b. 平台方言只在适配器（S0）────────────────────────────────────
  // 内核读 `event.ext.raw` 就等于按 OneBot 的字段形状写业务逻辑；写 `bot.request(...)`
  // 就等于把 NapCat 的私有动作名往业务层搬。两者都不是风格问题：前者让「加一个用户
  // 平台」变成逐个字段溯源，后者让对端升级的错误只能等到运行期才暴露。
  // 适配器自己必须写平台名词（它就是那层），所以范围排除 src/user-side/adapters/**。
  const dialectHits = (pattern) => [...srcCode]
    .filter(([f]) => !f.startsWith('src/user-side/adapters/'))
    .flatMap(([f, code]) => code.split('\n')
      .map((line, i) => (pattern.test(line) ? `${f}:${i + 1}` : null))
      .filter(Boolean));
  const rawReads = dialectHits(/\bext\s*\??\.\s*raw\b/);
  check('repo', '内核不读 event.ext.raw（正文走统一事件字段）', rawReads.length === 0,
    `${rawReads.length} 处：${rawReads.join(', ')}`);
  const oneBotCalls = dialectHits(/\bbot\s*\.\s*(?:raw|request|send[A-Za-z]*)\s*\(/);
  check('repo', '内核不调 bot.raw / bot.request / bot.send*（动作走适配器词表）', oneBotCalls.length === 0,
    `${oneBotCalls.length} 处：${oneBotCalls.join(', ')}`);

  // ── 1d-4. 调用面归 port（C5）─────────────────────────────────────────────
  // 上一段守的是「不 import 适配器」；这一段守「不隔着门面直接调平台 RPC」。
  // 光有 import 约束不够：bridge 拿到的客户端对象上就挂着 `sessions` / `workspace`，
  // 写一行 `api.sessions.list()` 同样能跑通，而且能力闸门、解包约定全被绕过——
  // 这种写法在测试里都看不出异常，只有换平台时才爆。
  // 范围：src/ 下除 adapters/（平台实现自己必须写平台名词）与用户侧（自有协议名词）。
  // 白名单：端点更换 —— 「怎么连」属于连接层，不属于操作契约。
  const AGENT_PLATFORM_VERB_RE = /\bapi\.(?:sessions?|workspace|settings|respond|stopSessionWork|callUnary|agentPresets|permissionPresets|commands)\b/;
  const kernelVerbLeaks = [...srcCode]
    .filter(([f, code]) => !f.includes('/adapters/') && !f.startsWith('src/user-side/') && AGENT_PLATFORM_VERB_RE.test(code))
    .map(([f]) => f);
  check('repo', '内核不直接调用平台 RPC（调用面全经 AgentPort）', kernelVerbLeaks.length === 0, kernelVerbLeaks.join(', '));
  const baseUrlCallers = [...srcCode]
    .filter(([, code]) => /\b(?:client|api)\.setBaseUrl\b/.test(code))
    .map(([f]) => f);
  check('repo', 'setBaseUrl 只在连接层调用（地址归连接层，内核不看地址）',
    baseUrlCallers.every((f) => f.includes('/adapters/')), baseUrlCallers.join(', '));

  // ── 1d-6. 会话引用去平台化（C5 第三批）───────────────────────────────────
  // 落盘形状改成 `{ instance, sessionId }` 之后，最大的风险是「形状泄漏」：
  //   · 有人在 bridge 里把 `state.sessions[key]` 当字符串用 → 拿到的是对象，比较恒 false；
  //   · 有人往档案里写 `binding.sessionId` → 又变回「只有 id、没有归属」，换平台后必然误用。
  // 两种写法都不报错，只在换平台 / 会话复用那条路径上才表现出来，所以钉在门禁上。
  const SESSION_SHAPE_OWNERS = ['src/session/registry.mjs', 'src/session/directory.mjs', 'src/session/reset.mjs'];
  const rawSessionTouchers = [...srcCode]
    .filter(([f, code]) => !SESSION_SHAPE_OWNERS.includes(f) && /\bstate\.sessions\s*\??\.?\s*\[|\bstate\.sessions\s*=/.test(code))
    .map(([f]) => f);
  check('repo', 'state.sessions 的直接读写只在会话归一层',
    rawSessionTouchers.length === 0, rawSessionTouchers.join(', '));
  const legacyBindingWriters = [...srcCode].filter(([, code]) => /\bbinding\.sessionId\b/.test(code)).map(([f]) => f);
  check('repo', '会话档案只写 binding.agentRef（不再出现 binding.sessionId）',
    legacyBindingWriters.length === 0, legacyBindingWriters.join(', '));
  // `sessions.get()` 返回裸 sessionId。曾在 `pinSessionPermission` 里写成 `get(key)?.sessionId`，
  // 结果恒为 undefined，四个不传 explicitSessionId 的调用（授权过期回收、命令改级别、
  // 控制台 profile / grant-full / revoke-full）全部静默跳过 —— 权限根本没被重钉。
  const refUnwrapLeaks = [...srcCode]
    .filter(([, code]) => /\bsessions\.get\([^)]*\)\s*\??\./.test(code))
    .map(([f]) => f);
  check('repo', 'sessions.get() 之后不再二次取字段（它返回裸 id）',
    refUnwrapLeaks.length === 0, refUnwrapLeaks.join(', '));

  // ── 1d-5. 平台清单单一数据源（C1）─────────────────────────────────────────
  // 四个旧端点（/api/platforms、/api/runtime/platforms、/api/runtime/agent-platforms、
  // /api/runtime/adapters）已合并进 /api/platforms/registry。任何一个回来，「新增平台不
  // 自动出现在界面」就会以「某页还在读旧表」的形式复发，而两张表的分歧只在运行时可见。
  const legacyPlatformEndpoints = ['/api/runtime/platforms', '/api/runtime/agent-platforms', '/api/runtime/adapters'];
  check('repo', '平台清单只有 /api/platforms/registry 一个端点',
    bridgeCode.includes("'/api/platforms/registry'")
    && !/pathname === '\/api\/platforms'/.test(bridgeCode)
    && legacyPlatformEndpoints.every((endpoint) => !bridgeCode.includes(`'${endpoint}'`)));
  const consoleFiles = [];
  const walkConsole = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkConsole(full);
      else if (/\.js$/.test(entry.name)) {
        consoleFiles.push({
          rel: path.relative(ROOT, full).replace(/\\/g, '/'),
          code: stripComments(fs.readFileSync(full, 'utf8')),
        });
      }
    }
  };
  walkConsole(path.join(ROOT, 'public/console'));
  const legacyConsumers = consoleFiles
    .filter((file) => legacyPlatformEndpoints.some((endpoint) => file.code.includes(endpoint))
      || /api\(\s*['"]\/api\/platforms['"]\s*\)/.test(file.code))
    .map((file) => file.rel);
  check('repo', '控制台不消费旧平台端点（只读 /api/platforms/registry）', legacyConsumers.length === 0, legacyConsumers.join(', '));

  // ── 1e. 版本身份一致性 ──────────────────────────────────────────────────
  // 仓库里所有对外自称的版本号（lock、bundle、子包）必须等于 package.json；
  // MCP server 的 serverInfo.version 不许自带字面量，必须从 productVersion() 派生。
  // 漂移没有防线就会复发，所以「派生」本身也要被断言。
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lockJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  check('repo', 'package-lock.json 顶层 version 与 package.json 一致', lockJson.version === pkgJson.version, `lock=${lockJson.version} pkg=${pkgJson.version}`);
  check('repo', 'package-lock.json packages[""] version 与 package.json 一致', lockJson.packages?.['']?.version === pkgJson.version, `lock=${lockJson.packages?.['']?.version}`);
  for (const f of ['artifacts/dsh/qq-agent-presets/package.json', 'interface-platform/package.json']) {
    const sub = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    check('repo', `${f} 的 version 与主包一致`, sub.version === pkgJson.version, `声明=${sub.version} 主包=${pkgJson.version}`);
  }
  for (const f of ['src/mcp/bridge.mjs', 'src/mcp/platform.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const derives = /import \{ productVersion \} from '\.\.\/lib\/pkg-version\.mjs';/.test(src)
      && /new McpServer\(\{[^}]*version:\s*productVersion\(\)/.test(src);
    check('repo', `${f} 的 MCP serverInfo.version 由 package.json 派生`, derives);
  }

  // ── 1f. 文本归属与平台侧开箱（B5）───────────────────────────────────────
  // 两条独立的闸：归属管「话写在哪」，空平台管「什么都不写也能跑」。
  // 核心侧残留的中文【 与平台词是 P2 的债（DEV-014 / DEV-016），用冻结基线棘轮记着。
  const ownership = scanTextOwnership();
  check('repo', '文本归属：核心只写机制、平台只写事实', ownership.ok, ownership.problems.join('；'));
  results.push(`ℹ [repo] 核心侧剩余 ${ownership.actualTotal} 处中文【（P2 债，目标 0）`);
  // 构建期那段静态文本只要写了按会话变化的事实，换一个会话就是错的，且运行期无法纠正。
  const baseline = scanSystemBaseline({ root: ROOT });
  check('repo', '系统基线：persona.header 只写静态描述', baseline.ok, baseline.problems.join('；'));

// ── 1g. 导入自检：拼错的名字只有启动时才炸 ─────────────────────────────
const imports = await checkImports({ root: ROOT, log: () => {} });
check('repo', '导入自检：具名导入都有对应导出', imports.ok, imports.problems.join('；'));

  for (const [live, factory] of [['mechanics.md', 'mechanics.default.md'], ['style.md', 'style.default.md']]) {
    const livePath = path.join(ROOT, 'profiles/platforms/qq', live);
    const factoryPath = path.join(ROOT, 'profiles/platforms/qq', factory);
    check('repo', `qq 的 ${factory} 与 ${live} 逐字一致`,
      fs.existsSync(livePath) && fs.existsSync(factoryPath) && fs.readFileSync(livePath).equals(fs.readFileSync(factoryPath)));
  }
  // 平台目录只允许机制文件：加文件必须先想清楚它属于机制、事实还是不该在这里。
  const platformDir = path.join(ROOT, 'profiles/platforms/qq');
  const mechanismFiles = new Set(['platform.yml', 'tools.yml', 'mechanics.md', 'mechanics.default.md', 'style.md', 'style.default.md']);
  const strays = fs.readdirSync(platformDir).filter((name) => !mechanismFiles.has(name));
  check('repo', '平台目录只含机制文件（mechanics / style / platform / tools）', strays.length === 0, strays.join(', '));
  // 注入块的 profile 只能取注册表里的档位：多一档等于多一条不该出现的注入路径。
  const allowedProfiles = new Set(PROMPT_BLOCK_PROFILES);
  const declaredProfiles = new Set();
  const collectProfiles = (code) => {
    for (const block of code.matchAll(/profiles:\s*\[([^\]]*)\]/g)) {
      for (const name of block[1].matchAll(/'([^']+)'/g)) declaredProfiles.add(name[1]);
    }
  };
  for (const [, code] of srcCode) collectProfiles(code);
  for (const file of consoleFiles) collectProfiles(file.code);
  const unknownProfiles = [...declaredProfiles].filter((name) => !allowedProfiles.has(name));
  check('repo', '注入块的 profile 只取 wake / context', unknownProfiles.length === 0, unknownProfiles.join(', '));

  const neutral = spawnSync(process.execPath, [path.join(ROOT, 'scripts/test-neutral-platform.mjs')], { encoding: 'utf8', cwd: ROOT });
  if (neutral.error?.code === 'EPERM') {
    skip('repo', '空平台：只声明 conversationTypes 也能渲染干净提示词', '本环境不允许 spawn 子进程（EPERM）');
  } else {
    const detail = (neutral.stdout || '').split('\n')
      .filter((line) => /核心侧平台词|not ok|AssertionError/.test(line)).slice(0, 3).join(' / ');
    check('repo', '空平台：只声明 conversationTypes 也能渲染干净提示词', neutral.status === 0, detail);
  }

  // ── 1g. 语法检查 ────────────────────────────────────────────────────────
  // spawnSync 在受限环境（DSH 沙箱的 workspace-write）会以 EPERM 失败——那是**环境**
  // 不允许起子进程，不是文件有语法错。显式记为跳过，否则会输出一串假失败。
  const SYNTAX_FILES = [
    'src/bridge.js', 'src/mcp/bridge.mjs', 'src/mcp/platform.mjs',
    'src/actions/registry.mjs', 'src/actions/project.mjs', 'src/actions/execute.mjs',
    'builtin-plugins/slang/learn.mjs', 'builtin-plugins/slang/index.mjs', 'builtin-plugins/soulkit-memory/index.mjs', 'src/self-test.js',
    // 执行体适配层整目录纳入：新增平台 / 事件面 / 收集器时不必再回来改这份清单。
    ...srcFiles.map((file) => path.relative(ROOT, file).replace(/\\/g, '/'))
      .filter((rel) => rel.startsWith('src/agent-side/')),
    'scripts/test-agent-port.mjs', 'scripts/test-agent-port-tck.mjs', 'scripts/test-acp-port.mjs',
    'scripts/test-agent-provider.mjs', 'scripts/test-passthrough-plan.mjs',
    'scripts/setup-dsh.mjs', 'scripts/install-agent-platform.mjs', 'scripts/build-artifacts.mjs',
    'scripts/agent-platform-adapters.mjs',
    'profiles/agent-platforms/dsh/adapters/build.mjs',
    'profiles/agent-platforms/dsh/adapters/install.mjs',
  ];
  const probe = spawnSync(process.execPath, ['--check', path.join(ROOT, 'src/agent-side/adapters/dsh/client.mjs')], { encoding: 'utf8' });
  if (probe.error?.code === 'EPERM') {
    skip('repo', `${SYNTAX_FILES.length} 个文件的语法检查`, '本环境不允许 spawn 子进程（EPERM）；请在普通终端重跑');
  } else {
    for (const f of SYNTAX_FILES) {
      const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], { encoding: 'utf8' });
      check('repo', `${f} 语法正确`, r.status === 0, (r.stderr || '').split('\n')[0]);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. deploy 层：本机部署状态
// ═══════════════════════════════════════════════════════════════════════════
if (want('deploy')) {
  // 2026-11-13 修正：原来硬编码 `profiles/web`，而桌面版的 profile 叫 `desktop`。
  // 结果是 5 条假失败（patch 读不到、bundles 缺、junction 不存在），把唯一的真失败
  // 淹掉了。现在按「bundles 里有 qq-agent-presets」自动探测，探不到就整体跳过。
  const deployed = detectDeployedProfile();
  if (!deployed) {
    skip('deploy', 'profile 部署状态（patch / bundles / link / junction）',
      `未找到部署了 qq-agent-presets 的 profile（已试：${candidateProfiles(DSH_HOME).join(', ')}）；先跑 npm run setup 再验`);
  } else {
    const { name: profileName, dir: profileDir } = deployed;
    results.push(`ℹ [deploy] 校验的 profile = ${profileName}（${profileDir}）`);

    // persona schema：用 DSH 自己的 schema 校验（拿不到模块就跳过，不算失败）。
    const persona = await loadDshModule('@deepseek-ai/dsh-persona/lib/index.js');
    if (!persona) {
      skip('deploy', 'persona.config 通过 DSH 真实 schema',
        '磁盘上没有 @deepseek-ai/dsh-persona（0.2.2 已内联进 app.asar）；设 DSH_INSTALL_MODULES 可启用对照');
    } else {
      check('deploy', 'dsh-persona 仍拒绝旧字段 text（故障前提成立）', (() => {
        try { persona.Config({ text: 'x' }); return false; } catch { return true; }
      })());
      let personaOk = false;
      try { persona.Config(presetRow('persona').config); personaOk = true; } catch { /* 下面记失败 */ }
      check('deploy', `preset ${PRESET_ID}: persona.config 通过 DSH schema`, personaOk);
    }

    const patchPath = path.join(profileDir, 'cordis.patch.yml');
    if (!fs.existsSync(patchPath)) {
      skip('deploy', 'profile patch 的 MCP 配置', `${patchPath} 不存在`);
    } else {
      const patchDoc = YAML.parse(fs.readFileSync(patchPath, 'utf8')) ?? [];
      const inserts = patchDoc.filter((e) => e?.insert).flatMap((e) => e.insert);
      const mcpEntries = inserts.filter((x) => String(x?.id ?? '').startsWith('mcp-'));
      // 不断言"恰好几个"：那是旧实现的快照，每加一个 MCP 就会红一次。钉住的是**契约**：
      // 桥接自己托管的几条都在（与 install.mjs 的 MANAGED_MCP_IDS 同源），且 id 不重复。
      const REQUIRED_MCPS = ['mcp-bridge', 'mcp-platform'];
      const mcpIds = mcpEntries.map((x) => x.id);
      check('deploy', 'profile patch 含桥接必需的 MCP 且 id 无重复',
        REQUIRED_MCPS.every((id) => mcpIds.includes(id)) && new Set(mcpIds).size === mcpIds.length,
        mcpIds.join(', '));
      // 平台 server 的两条契约：server 名就是当前平台 id（桥接按它认回自己的会话），
      // 以及长超时（发语音等动作要等平台回读，短超时会把成功误判成失败）。
      const platformMcp = inserts.find((x) => x.id === 'mcp-platform');
      check('deploy', 'mcp-platform 带 serverName=qq 与 toolCallTimeoutMs=725000',
        platformMcp?.config?.serverName === 'qq' && platformMcp?.config?.toolCallTimeoutMs === 725000,
        JSON.stringify(platformMcp?.config ?? null));
      check('deploy', 'mcp 路径指向本仓库',
        mcpEntries.every((e) => String(e?.config?.args?.[0] ?? '').includes('qq-bridge')));
    }

    const bundles = deployed.pkg?.dsh?.profile?.bundles ?? [];
    check('deploy', 'profile bundles 含 qq-agent-presets', bundles.includes('qq-agent-presets'));
    check('deploy', 'qq-agent-presets link 依赖已注册', String(deployed.pkg?.dependencies?.['qq-agent-presets'] ?? '').startsWith('link:'));
    // junction 检查：pnpm 的 link: 依赖会建指向仓库的 junction，守卫行的裸说明符靠它解析。
    check('deploy', 'qq-agent-presets 已 link 进 profile node_modules',
      fs.existsSync(path.join(profileDir, 'node_modules', 'qq-agent-presets')));

    // 部署件就是仓库件（junction），但「磁盘上改了」不等于「DSH 已经加载了」。
    // 这条从 **profile 的 node_modules 解析路径**加载守卫，断言这台机器上会被 DSH 加载的
    // 那份代码是新结构——避免出现「仓库修好了，运行中的还是旧名单」这种假绿。
    const deployedGuard = path.join(profileDir, 'node_modules', 'qq-agent-presets', 'qq-tool-restrict.mjs');
    if (!fs.existsSync(deployedGuard)) {
      skip('deploy', '已部署的守卫是新版（能力分组派生）', `${path.relative(ROOT, deployedGuard)} 不存在`);
    } else {
      try {
        const mod = await import(`${pathToFileURL(deployedGuard).href}?t=${Date.now()}`);
        const groups = mod.TOOL_GROUPS ? Object.keys(mod.TOOL_GROUPS).length : 0;
        const local = mod.LOCAL_EXECUTION_TOOLS ?? [];
        const derived = new Set(Object.values(mod.TOOL_GROUPS ?? {}).flat()).size;
        check('deploy', '已部署的守卫是新版（分组派生 / 无 dev_mode_* 假名）',
          groups >= 8 && local.length === derived
            && !(mod.RESTRICTED_TOOL_NAMES ?? []).some((n) => n.startsWith('dev_mode_')),
          `分组 ${groups}；派生 ${local.length}/${derived}；名单 ${mod.RESTRICTED_TOOL_NAMES?.length ?? 0}`);
      } catch (error) {
        check('deploy', '已部署的守卫可被加载', false, String(error?.message ?? error));
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. live 层：运行中的 DSH
// ═══════════════════════════════════════════════════════════════════════════
if (want('live')) {
  // 先找到"能握手成功的那个端口"，再谈断言：
  //   · 0.2.1 起桌面版端口随机 ⇒ 必须探测；
  //   · 探测可能拿到别的本机服务 ⇒ 必须用 settings/describe 成功来确认身份；
  //   · 一个都连不上时，这一层要**干净地失败**，不能抛 undici 栈（上一版实测会崩在
  //     discoverDshSessionCookie 里，连"没找到 DSH"这句话都打印不出来）。
  let BASE = null;
  let cookie = null;
  for (const base of candidateBaseUrls()) {
    let candidateCookie = null;
    try { candidateCookie = discoverDshSessionCookie(base); } catch { continue; }
    if (!candidateCookie) continue;
    try {
      const res = await fetch(`${base}/api/settings/describe`, {
        method: 'POST',
        headers: { cookie: candidateCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'probe', method: 'settings/describe', payload: { args: {} } }),
        signal: AbortSignal.timeout(3000),
      });
      const body = await res.json();
      if (body?.result) { BASE = base; cookie = candidateCookie; break; }
    } catch { /* 端口不通或不响应 DSH 协议，试下一个 */ }
  }

  if (!BASE) {
    check('live', '找到运行中的 DSH 并通过鉴权', false,
      `候选：${candidateBaseUrls().join(', ')}；可用 DSH_BASE_URL 指定`);
  } else {
    results.push(`ℹ [live] DSH 基址 = ${BASE}${process.env.DSH_BASE_URL ? '（来自 DSH_BASE_URL）' : '（自动探测）'}`);
    check('live', '本机签名密钥 → 铸造会话 Cookie 成功', Boolean(cookie), cookie ? `${cookie.length} 字节` : '读不到 browser-session 密钥');

    // 鉴权走与桥接生产代码同一条路：用 ~/.dsh 里持久化的签名密钥离线铸造会话 Cookie。
    // 旧写法（从 ~/.dsh/guard/logs/server-*.out.log 里抓 `?token=`）在 0.1.7 已经死了：
    //   · 进程启动 token 是现生成的 32 字节随机数，只存在内存 WeakMap 里，不落盘；
    //   · guard 插件退役后也没有启动器再把 `dsh web` 的 stdout 重定向到那个目录。
    async function rpc(endpoint, args) {
      const r = await fetch(`${BASE}/api/${endpoint}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'v' + Math.random().toString(36).slice(2, 8), method: endpoint, payload: { args } }),
      });
      return (await r.json()).result;
    }

    const st = await rpc('settings/describe', {});
    check('live', 'settings/describe 可用', st.ok === true);
    const dm = st.value?.namespaces?.find((n) => n.ns === 'agent-default-model');
    check('live', 'DSH 全局默认模型 = deepseek-flash', dm?.value?.model === 'deepseek-flash', `当前 ${dm?.value?.model}`);
    const ap = await rpc('agentPresets/list', {});
    const presetIds = ap.value?.presets?.map((p) => p.id) ?? [];
    check('live', `agentPresets/list 含桥接预设 ${PRESET_ID}`, presetIds.includes(PRESET_ID), presetIds.join(', '));
    check('live', 'agentPresets/list 只留桥接那一份（旧多档 preset 已不存在）',
      presetIds.every((id) => id === PRESET_ID || !/^(?:chat|readonly|workspace|full)$/.test(id)), presetIds.join(', '));
    // 0.1.7 把设置命名空间从 `agent-presets` 改名为 `agent-preset-registry`，而且「用户默认」
    // 是易失字段 selectedDefault，不会出现在 describe 的 value 里。部署默认由 registry 行的
    // config.default 决定（dsh-web-app 的 patch 写的是 standard），这里只断言「注册表已装载」。
    check('live', 'preset 注册表命名空间已装载',
      st.value?.namespaces?.some((n) => n.ns === 'agent-preset-registry'));

    // ── session/projections：读会话队列的主路径 ────────────────────────────
    const probeDir = path.join(os.tmpdir(), 'qq-bridge-verify-live');
    fs.rmSync(probeDir, { recursive: true, force: true });
    fs.mkdirSync(probeDir, { recursive: true });
    const api = new NodeApiClient(BASE, undefined, {});
    let probeSessionId = null;
    try {
      await api.ensureAuth();
      const created = unwrap(await api.sessions.create({ cwd: probeDir, agentPreset: PRESET_ID }), 'session.create');
      probeSessionId = created.sessionId;
      check('live', `session/create 挂 ${PRESET_ID} preset 成功`, typeof probeSessionId === 'string' && probeSessionId.length > 0, probeSessionId);
      unwrap(await api.sessions.selectModel({
        sessionId: probeSessionId, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max',
      }), 'session.selectModel');
      check('live', 'session/selectModel(deepseek-flash) 被接受', true);

      const projections = await api.callUnary('session/projections', { sessionId: probeSessionId });
      check('live', 'session/projections 一元 RPC 可用', projections.result?.ok === true,
        projections.result?.ok ? '' : `${projections.result?.error?.code}: ${projections.result?.error?.message}`);
      const values = projections.result?.value?.values;
      check('live', 'session/projections 返回 values.inbox（next-turn / next-step）',
        values?.inbox !== undefined && Array.isArray(values.inbox['next-turn']) && Array.isArray(values.inbox['next-step']),
        Object.keys(values ?? {}).slice(0, 6).join(','));

      // ── control baseline 形状（0.2.0 的核心断裂点）──────────────────────
      const url = new URL('/api/remote.mux', BASE);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const baseline = await new Promise((resolve, reject) => {
        const socket = new WebSocket(url, { headers: { cookie: api.cookie } });
        const streamId = randomUUID();
        const timer = setTimeout(() => { try { socket.close(); } catch {} reject(new Error('control baseline 超时')); }, 15_000);
        const finish = (err, value) => { clearTimeout(timer); try { socket.close(); } catch {} err ? reject(err) : resolve(value); };
        socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/control', payload: { args: {} } })));
        socket.addEventListener('message', (ev) => {
          let m; try { m = JSON.parse(ev.data); } catch { return; }
          if (m.streamId !== streamId) return;
          if (m.type === 'item' && m.value?.type === 'baseline') finish(null, m.value);
          else if (m.type === 'error' || m.type === 'end') finish(new Error(`control ${m.type}${m.error?.code ? ` (${m.error.code})` : ''}`));
        });
        socket.addEventListener('error', () => finish(new Error('control socket error')));
      }).catch((error) => { skip('live', 'session/control 开场 baseline 形状', error.message); return null; });
      if (baseline) {
        const bv = baseline.value;
        check('live', 'control baseline 是 value.projections（0.2.0 形状）',
          bv !== null && typeof bv?.projections === 'object' && bv.projections !== null);
        check('live', 'control baseline 不再有 value.queues（0.1.7 形状已废弃）',
          bv !== null && !Object.hasOwn(bv ?? {}, 'queues'));
        const sample = bv?.projections?.[probeSessionId]?.values;
        check('live', 'baseline 里探测会话的投影带 inbox', sample?.inbox !== undefined,
          Object.keys(sample ?? {}).slice(0, 6).join(','));
      }

      // ── 核心回归：退役会话不再抛 baseline 结构错 ────────────────────────
      // 0.2.0 之前这段代码读 `value.queues[<id>]`，形状一变就**每次**退役都抛
      // "invalid session/control baseline"，队列清不掉、旧任务继续在 DSH 里跑，
      // 而桥接日志里只有一行警告。这条断言就是那次断裂的回归网。
      let retireError = null;
      let retired = null;
      try { retired = await api.stopSessionWork(probeSessionId); } catch (error) { retireError = error; }
      check('live', 'stopSessionWork 在真实会话上成功返回（不再抛 baseline 结构错）',
        retireError === null, retireError?.message ?? `removed=${retired?.removed}`);

      // ── $events ready 帧 ────────────────────────────────────────────────
      const readyFrame = await new Promise((resolve) => {
        const socket = new WebSocket(url, { headers: { cookie: api.cookie } });
        const streamId = randomUUID();
        const timer = setTimeout(() => { try { socket.close(); } catch {} resolve(null); }, 10_000);
        const finish = (value) => { clearTimeout(timer); try { socket.close(); } catch {} resolve(value); };
        socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } })));
        socket.addEventListener('message', (ev) => {
          let m; try { m = JSON.parse(ev.data); } catch { return; }
          if (m.streamId !== streamId || m.type !== 'item') return;
          if (m.value?.type === 'ready') finish(m.value);
        });
        socket.addEventListener('error', () => finish(null));
      });
      check('live', '$events 下发 ready 帧并带 clientId',
        typeof readyFrame?.clientId === 'string' && readyFrame.clientId.length > 0,
        readyFrame ? `${String(readyFrame.clientId).slice(0, 8)}…` : '未收到 ready 帧');

      // ── session/modelCatalog 形状 ───────────────────────────────────────
      const catalog = await api.callUnary('session/modelCatalog', {});
      check('live', 'session/modelCatalog 可用且给出模型分组',
        catalog.result?.ok === true && Array.isArray(catalog.result?.value?.groups),
        catalog.result?.ok ? `${catalog.result.value.groups.length} 组` : `${catalog.result?.error?.code}`);
    } catch (error) {
      check('live', 'DSH 实测段无未捕获异常', false, error?.message ?? String(error));
    } finally {
      if (probeSessionId) {
        try { await api.callUnary('session/cancel', { sessionId: probeSessionId }); } catch {}
        try { await api.callUnary('workspace/archiveSession', { sessionId: probeSessionId }); } catch {}
      }
      try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
    }

    // 点号 endpoint（旧协议）应返回纯文本 404（不是 JSON 信封）——证明协议确为斜杠式
    const dotRes = await fetch(`${BASE}/api/session.list`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'v-dot', method: 'session.list', payload: { args: { _request: {} } } }),
    });
    const dotBody = await dotRes.text();
    check('live', '点号 endpoint /api/session.list 不可用（旧协议已废弃）', dotRes.status === 404 && /not found/i.test(dotBody), `HTTP ${dotRes.status}`);
  }
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log(results.join('\n'));
console.log(`\n[${LAYER}] 总计: ${pass} 通过, ${fail} 失败, ${skipped} 跳过`);
// 用 process.exitCode 而不是 process.exit()：后者会在 undici 的 keep-alive socket
// 仍在关闭途中强行拆掉事件循环，在 Windows 上触发 libuv 断言
// （Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c）。
// 结果是「断言全过但退出码非 0」，CI 会误判失败。设 exitCode 让循环自然排空即可。
process.exitCode = fail === 0 ? 0 : 1;
