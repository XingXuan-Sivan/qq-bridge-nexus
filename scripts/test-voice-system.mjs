// 语音系统整体自检（结构层）：把「独立工具 + qq-bridge 语音系统」的所有入口、依赖、
// 端点、开关、文档一次列全并逐项验证存在性与一致性。
// 这是"完整检查"的机器可读版本，避免只靠人工翻文件漏项。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// 独立发语音工具在仓库上一级（不在本仓库里）：位置解析与"不在时怎么跳过"走共享口径。
import { hasVoiceTool, skipVoiceTool, voiceToolDir, voiceToolPath } from './voice-tool-locator.mjs';
import { readConsoleSource } from './console-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 独立发语音工具的入口文件在仓库上一级的 voice-tool/，共享内核仍是本仓库 src/。
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
// 工具不在本仓库里时这两个返回 null —— 调用方必须先 hasVoiceTool() 守一道，
// 免得"文件不存在"被误当成断言失败（那是跳过，不是失败）。
const readTool = (rel) => (hasVoiceTool() ? fs.readFileSync(voiceToolPath(rel), 'utf8') : null);
const existsTool = (rel) => (hasVoiceTool() ? fs.existsSync(voiceToolPath(rel)) : null);

console.log('## 文件清单（独立工具 = 上一级 voice-tool/，共享内核 = 本仓库 src/）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-tool/ 的文件清单（voice-gui.mjs / voice-cli.mjs / public/voice.html / 发语音.cmd / config.example.json / config.json / README.md）');
} else {
  for (const rel of ['voice-gui.mjs', 'voice-cli.mjs', 'public/voice.html', '发语音.cmd',
    'config.example.json', 'config.json', 'README.md']) {
    ok(existsTool(rel), `voice-tool/${rel}`);
  }
}
// 这个启动器在仓库**上一级**（和 voice-tool/ 并排），同样不在本仓库里
{
  const rel = path.join('..', '发语音-图形界面.cmd');
  if (fs.existsSync(path.join(ROOT, rel))) ok(true, rel);
  else skipVoiceTool(`上级启动器 ${rel}`);
}
// 这两条与上面「voice-tool/ 文件清单」重复，但保留（由上一级视角再确认一次）
for (const [rel, toolRel] of [['..\\voice-tool\\voice-gui.mjs', 'voice-gui.mjs'],
  ['..\\voice-tool\\voice-cli.mjs', 'voice-cli.mjs']]) {
  if (hasVoiceTool()) ok(fs.existsSync(voiceToolPath(toolRel)), rel);
  else skipVoiceTool(`入口 ${rel}`);
}
for (const rel of ['src/voice-core.js', 'src/send-voice-lib.js',
  'scripts/send-voice.mjs', 'scripts/test-voice.mjs', 'scripts/test-voice-gui.mjs',
  'scripts/test-encoding.mjs', 'scripts/test-console-static.mjs']) {
  ok(exists(rel), rel);
}

console.log('## 模块依赖解析');
{
  // 每个 entry 都能独立 import（语法 + 相对路径 + 符号都存在）
  const checks = [
    ['src/voice-core.js', 'voice-core'],
    ['src/send-voice-lib.js', 'send-voice-lib（薄转发）'],
  ];
  for (const [rel, label] of checks) {
    try {
      const m = await import(pathToFileURL(path.join(ROOT, rel)).href);
      ok(Object.keys(m).length > 5, `${label} 可 import`, `${Object.keys(m).length} 个导出`);
    } catch (e) { ok(false, `${label} 可 import`, e.message); }
  }
  const core = await import(pathToFileURL(path.join(ROOT, 'src/voice-core.js')).href);
  const shim = await import(pathToFileURL(path.join(ROOT, 'src/send-voice-lib.js')).href);
  const coreKeys = Object.keys(core).sort();
  const shimKeys = Object.keys(shim).sort();
  ok(coreKeys.every((k) => shimKeys.includes(k)), 'shim 覆盖 voice-core 全部导出',
    shimKeys.length >= coreKeys.length ? `${shimKeys.length} 个` : `core=${coreKeys.length} shim=${shimKeys.length}`);
  // shim 必须是转发而不是实现（防止两份实现again 漂移）
  const shimSrc = read('src/send-voice-lib.js');
  ok(/export\s*\{[\s\S]*\}\s*from\s*'\.\/voice-core\.js'/.test(shimSrc), 'send-voice-lib.js 是纯转发（无独立实现）');
  ok(!/function\s+\w+\s*\(/.test(shimSrc), 'send-voice-lib.js 里没有函数实现');
}

console.log('## 独立工具：交互菜单不许自我递归（P1，曾让工具完全不可用）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs 的交互菜单断言（q() 是否自我递归、ask() 形参名）');
} else {
  // 由来：一次批量替换把 `await ask(rl, prompt)` 改成了 `await q(prompt)`，
  // 而 q 就是那个包装函数本身 → 双击发语音.cmd 的第一个提示就 RangeError。
  // 这类"函数调用自己"的笔误静态查最省事，而且不依赖交互终端。
  const cli = readTool('voice-cli.mjs');
  ok(/const a = await ask\(rl, prompt\)/.test(cli), 'q() 内部调用 ask(rl, …) 而不是自己');
  ok(!/await q\(prompt\)/.test(cli.replace(/^.*早先.*$/m, '')), '没有残留的 await q(prompt) 自我调用');
  // ask 的形参名也不能叫 q（否则内部 rl.question(q) 语义混乱，且容易再次误替换）
  ok(/function ask\(rl, question\)/.test(cli), 'ask() 的形参不叫 q');
}

console.log('## 各入口 import 的符号都真实存在');
{
  const core = await import(pathToFileURL(path.join(ROOT, 'src/voice-core.js')).href);
  // 桥接侧入口用 ROOT 相对路径；独立工具入口在 voice-tool/（经 ../qq-bridge/src/ 引共享内核）
  const entries = [
    { base: voiceToolDir(), rel: 'voice-gui.mjs', tool: true },
    { base: voiceToolDir(), rel: 'voice-cli.mjs', tool: true },
    { base: ROOT, rel: 'scripts/send-voice.mjs', tool: false },
    { base: ROOT, rel: 'src/bridge.js', tool: false }
  ];
  for (const { base, rel, tool } of entries) {
    const file = path.join(base, rel);
    // 工具不在本仓库里时这两个入口文件本来就不存在 —— 跳过（不是失败）。
    if (!fs.existsSync(file)) { skipVoiceTool(`入口 ${rel}（在仓库上一级的 voice-tool/ 里）`); continue; }
    const src = fs.readFileSync(file, 'utf8');
    const blocks = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']*(?:voice-core|send-voice-lib)[^']*)'/g)];
    if (!blocks.length) { ok(true, `${rel} 不直接依赖语音共享库`); continue; }
    // 独立工具必须指向 qq-bridge 的共享内核，而不是自己复制一份
    if (tool) {
      ok(blocks.every((m) => m[2].includes('qq-bridge/src/')), `${rel} 从 qq-bridge/src/ 引共享内核（不复制实现）`);
    }
    const names = blocks.flatMap((m) => m[1].split(',').map((s) => s.trim()).filter(Boolean));
    const missing = names.filter((n) => !(n in core));
    ok(missing.length === 0, `${rel} 的共享库符号都存在`, missing.length ? `缺：${missing.join(', ')}` : `${names.length} 个`);
  }
}

console.log('## qq-bridge 语音系统：路由与开关');
{
  const bridge = read('src/bridge.js');
  for (const route of ["'/api/voice/send'", "'/api/send/voice'", "'/api/socialV2/send-voice'", "'/api/voice/list'", "'/api/socialV2/voices'"]) {
    ok(bridge.includes(route), `路由 ${route}`);
  }
  ok(/v2ToolEnabled\('sendVoice'(?:,\s*key)?\)/.test(bridge), 'AI 路由受 tools.sendVoice 开关控制');
  ok(/voiceBudgetCheck/.test(bridge) && /voiceBudgetCommit/.test(bridge), '语音额度：检查与记账分离');
  ok(/assertOutboundAuditOk/.test(bridge), '语音文件名审计存在');
  ok(/verifyVoiceMessageSent/.test(bridge), '发送后回读校验存在');
  ok(/shouldBlockSilentReply\(key\)/.test(bridge), 'AI 语音尊重静默模式');
  ok(/allowAbsolutePath/.test(bridge), 'AI 绝对路径受配置约束');
  // 操作者通道不应被 AI 开关挡住（否则默认关闭时你自己也发不了）
  const opSection = bridge.slice(bridge.indexOf("url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice'"), bridge.indexOf("'/api/socialV2/send-voice'"));
  ok(!/if \(!voice\.enabled\)/.test(opSection), '操作者通道不被 voice.enabled 挡住（默认关闭时仍可手动试发）');
  const agentStart = bridge.indexOf("url.pathname === '/api/socialV2/send-voice'");
  const agentSection = bridge.slice(agentStart, bridge.indexOf("'/api/socialV2/act'", agentStart));
  ok(/if \(!voice\.enabled\)/.test(agentSection), 'AI 通道受 voice.enabled 挡住');
}

console.log('## qq-bridge 语音系统：MCP 工具与开关映射');
{
  // 工具面没有第二份清单了：语音两个 op 声明在 say 组，能力位是 sendVoice；
  // 注册表按「平台声明 + 部署配置」判可用性，工具、提示词、控制台都从它派生。
  const say = read(path.join('src', 'actions', 'groups', 'say.mjs'));
  ok(/op: 'send_voice',[\s\S]*?requires: \['sendVoice'\]/.test(say), 'say 组声明 send_voice，要 sendVoice 能力位');
  ok(/op: 'list_voices',[\s\S]*?requires: \['sendVoice'\]/.test(say), 'say 组声明 list_voices，要 sendVoice 能力位');
  ok(/enabled: \(cfg\) => cfg\.voice\?\.enabled !== false/.test(say), '注册期也检查 voice.enabled（关闭时该 op 不可用，省 token）');
  const reg = await import(pathToFileURL(path.join(ROOT, 'src', 'actions', 'registry.mjs')).href);
  const qqActions = reg.resolve({ platform: 'qq' });
  const sayGroup = qqActions.groups.find((g) => g.key === 'say');
  const stateOf = (op) => sayGroup.ops.find((x) => x.op === op)?.state;
  ok(stateOf('send_voice') === 'off' && stateOf('list_voices') === 'off', '出厂声明下两个 op 都是 off（sendVoice 在 defaultOff 里）');
  ok(qqActions.declared.find((d) => d.id === 'sendVoice')?.defaultOff === true, '平台声明把 sendVoice 标成 defaultOff');
  // 打开能力位后由部署配置决定：voice.enabled=false 仍然不注册，未设才注册。
  const declaredOn = { supports: [{ id: 'sendVoice', label: '发语音' }], defaultOff: new Set(), flags: new Set(['sendVoice']), reactions: [] };
  const onState = (cfg) => reg.resolve({ platform: 'qq', cfg, declared: declaredOn })
    .groups.find((g) => g.key === 'say').ops.find((x) => x.op === 'send_voice').state;
  ok(onState({ voice: { enabled: false } }) === 'off', '能力位打开但 voice.enabled=false → 仍不注册');
  ok(onState({}) === 'on', '能力位打开且没关 voice.enabled → 注册');
  const bridge = read('src/bridge.js');
  ok(!/stickerToolFlags|TOOL_GROUPS/.test(bridge), '桥接不再保存第二份工具清单（工具面由动作注册表派生）');
  ok(/actionSnapshot\(/.test(bridge), '控制台的动作快照由注册表派生');
  const ex = JSON.parse(read('config.example.json'));
  // 这一段查的是**「出厂默认就该是关的」**这类契约 —— 权威声明是随仓库发布的
  // 平台声明面（platform.yml 的 defaultOff）与 config.example.json。**刻意不查用户的 config.json**：
  //   ① 它是 .gitignore 的本机配置，全新 clone 里不存在 ⇒ 读取直接崩；
  //   ② AI 发语音是受支持的功能，用户按文档打开后，断言**用户当前状态**的测试会变红；
  //   ③ 用户编辑器给 config.json 写个 UTF-8 BOM 也会让裸 JSON.parse 崩。
  // 用户当前值只提示、不判定（见下）。
  ok(/defaultOff: \[[^\]]*\bsendVoice\b/.test(read(path.join('profiles', 'platforms', 'qq', 'platform.yml'))), '平台声明：sendVoice 出厂默认关闭');
  ok(ex.tools === undefined, 'config.example.json 不再有 tools 段（注册面由能力位推导）');
  ok(ex.voice?.enabled === false, 'config.example.json: voice.enabled=false（出厂默认关）');
  try {
    const local = JSON.parse(read('config.json').replace(/^\uFEFF/, ''));
    console.log(`  ℹ  你本机的值（仅供参考，不参与判定）：voice.enabled=${local.voice?.enabled}`);
  } catch {
    console.log('  ℹ  本机没有 config.json（不入库）—— 本段只查随仓库发布的出厂默认');
  }
}

console.log('## qq-bridge 语音系统：控制台与 preset');
{
  const html = readConsoleSource();
  ok(html.includes('initVoiceSection'), '控制台只剩语音库卡，不再有全局 sendVoice 开关');
  ok(html.includes('id="voiceList"') && html.includes('id="voiceSendBtn"'), '控制台有语音库调试面板');
  ok(/api\/voice\/list/.test(html) && /api\/voice\/send/.test(html), '面板调用操作者端点');
  // 平台档案只写事实与语感：工具怎么调由工具 schema 负责，平台侧不出现调用语法。
  const mechanics = read(path.join('profiles', 'platforms', 'qq', 'mechanics.md'));
  const style = read(path.join('profiles', 'platforms', 'qq', 'style.md'));
  ok(!mechanics.includes('op=') && !style.includes('op='), '平台档案不出现 op=');
  ok(/语音\*\*默认是关闭的\*\*|语音.*默认关闭/.test(mechanics), '平台机制说明写清语音默认关闭');
  // 守卫的权威实现只有一份，在 qq-agent-presets bundle 里（能力档的 rows 以裸说明符引用它）。
  // 它只拦恒拒工具与受保护凭据，平台工具一视同仁 —— 语音能力不该被守卫挡掉。
  const guardMod = await import(pathToFileURL(path.join(ROOT, 'artifacts', 'dsh', 'qq-agent-presets', 'qq-tool-restrict.mjs')).href);
  ok(guardMod.toolReason({ name: 'mcp__qq__say', args: { op: 'send_voice' } }) === undefined, '守卫不拦平台语音工具');
  ok(guardMod.toolReason({ name: 'dev_install_package', args: {} }) !== undefined, '守卫仍拦运行时注入器');
}

console.log('## 文档');
{
  const voice = read(path.join('docs', 'guides', 'VOICE.md'));
  for (const needle of ['图形界面', 'voice-gui.mjs', 'voice-cli.mjs', '默认是关的', '发语音-图形界面.cmd']) {
    ok(voice.includes(needle), 'docs/guides/VOICE.md 提到「' + needle + '」');
  }
  const readme = read('README.md');
  ok(readme.includes('voice-gui.mjs') && readme.includes('voice-cli.mjs'), 'README 含两个语音工具的入口说明');
  ok(/AI 发语音默认关闭/.test(readme), 'README 已知限制说明默认关闭');
  ok(read('docs/README.md').includes('FOLDER_MAP.md'), 'docs/README.md 索引链接到 FOLDER_MAP.md');
  ok(exists(path.join('docs', 'spec', 'FOLDER_MAP.md')), 'docs/spec/FOLDER_MAP.md 存在');
}

console.log('## 独立工具的配置解析（env → voice-tool/config.json → ../qq-bridge/config.json → 默认值）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs / voice-gui.mjs 的配置解析断言（5 个环境变量、两个 config.json 的读取顺序、SnowLuma 默认路径、共享内核指向）及其 config.json/config.example.json 一致性');
} else {
  const cli = readTool('voice-cli.mjs');
  const gui = readTool('voice-gui.mjs');
  for (const [label, src] of [['voice-cli.mjs', cli], ['voice-gui.mjs', gui]]) {
    ok(/SNOWLUMA_HTTP_URL/.test(src) && /SNOWLUMA_TOKEN/.test(src) && /SNOWLUMA_HOME/.test(src)
      && /VOICE_DIR/.test(src) && /FFMPEG_PATH/.test(src), `${label} 认全部 5 个环境变量`);
    ok(/voice-tool|__dirname, 'config\.json'/.test(src) || /LOCAL_CONFIG_PATH/.test(src), `${label} 读自己的 config.json`);
    ok(/LEGACY_CONFIG_PATH|'\.\.', 'qq-bridge'/.test(src), `${label} 兼容读 ../qq-bridge/config.json`);
    ok(/DEFAULT_SNOWLUMA_HOME/.test(src), `${label} 带内置 SnowLuma 默认路径`);
    ok(/qq-bridge\/src\/voice-core\.js/.test(src), `${label} 共享内核指向 qq-bridge（单一实现）`);
  }
  const cfg = JSON.parse(readTool('config.json'));
  const ex = JSON.parse(readTool('config.example.json'));
  // config.example.json 里的 "_comment*" 只是给人看的说明键，不参与比较
  const keys = (o) => Object.keys(o).filter((k) => !k.startsWith('_')).sort();
  ok(JSON.stringify(keys(cfg)) === JSON.stringify(keys(ex)),
    'config.json 与 config.example.json 顶层键一致', keys(cfg).join(', '));
  ok(String(cfg.voice?.voiceDir ?? '').includes('qq-bridge/audio'),
    'config.json 默认仍用 qq-bridge/audio（用户已有音频继续可见）', String(cfg.voice?.voiceDir));
  ok(!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(String(cfg.voice?.voiceDir)),
    'voiceDir 是相对路径（不写死本机绝对路径，便于拷贝）');
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0) process.exit(1);
