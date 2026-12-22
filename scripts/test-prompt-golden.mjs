// 对同一组会话与原因逐字节核对提示词。仅规范化时间与令牌，保留段落顺序和分隔符。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'wake-prompt-golden.json');
const CAPTURE = process.argv.includes('--capture');
const KEY = 'qq:group:1000000007';

// 覆盖 buildWakePromptV2Core 的每一个 reason 分支，外加默认尾巴。
const REASONS = [
  'bootstrap',
  'timeout',
  'followup',
  'idle',
  'memberJoin:member_start',
  'roleRefresh',
  'silenceEnded',
  'scheduled',
  'ownerRelay',
  'poke',
  'atMention',
  'question',
  'proactive'
];

// 同一份提示词里会随时间变化的片段：只抹掉值，保留形状与位置。
// 两条都按**整行**匹配：不锚定行首的 `会话令牌：[^\n]*` 会把提示词里「……把会话令牌那一行作为 token 参数传入」
// 那整句话一起吃掉，夹具就会静默地只比对到半行。
function normalize(text) {
  return String(text ?? '')
    .replace(/^现在 [^\n]*$/gm, '现在 <TIME>')
    .replace(/^会话令牌：[^\n]*$/gm, '会话令牌：<TOKEN>')
    // 权限条目名跟着跑测试的这台机器走（config.json 的 permission.default），
    // 与提示词结构无关：只留形状，避免换个权限档位就整篇对不上。
    .replace(/^- 当前权限条目是「[^」]*」[：:][^\n]*$/gm, '- 当前权限条目是「<PERM>」：<HINT>')
    .replace(/\d{4}\/\d{1,2}\/\d{1,2}[ T]\d{1,2}:\d{2}(:\d{2})?/g, '<TS>')
    .replace(/还差约 \d+ 秒/g, '还差约 <N> 秒')
    .replace(/约 \d+ 秒后/g, '约 <N> 秒后')
    .replace(/\d+ 秒前/g, '<N> 秒前')
    .replace(/\d+ 分钟前/g, '<N> 分钟前')
    .replace(/\d+ 小时前/g, '<N> 小时前')
    .replace(/\d+ 天前/g, '<N> 天前');
}

const VARIANTS = {
  default: {},
  // 关块：验证块被关掉时不会留下空行或残留分隔符。
  'blocks-off': { prompt: { nodes: { 'resources.stickers': { enabled: false }, 'situation.sticker-nudge': { enabled: false }, 'resources.skills': { enabled: false } } } },
  // 块级上限：验证截断只影响该块。
  // 黑话关闭：验证 withSlangContext 摘除后前导段仍一致。
  'slang-off': { slang: { enabled: false } }
};

async function captureVariant(config) {
  const bridge = await bridgeHarness({
    // 基线取的是「没配平台默认行为」的会话：行为档案不挂，行为提示词段不进唤醒提示。
    // 夹具默认给平台配了默认行为，这里显式清空，保持与基线同一个输入。
    // 基线使用二代默认的触发面，避免本机在控制台打开积压补看后改变输入。
    schedulingPreset: 'social-v2',
    config: { socialV2: { enabled: true }, snowluma: { defaultBehavior: '' }, ...config },
    savedState: { sessions: {}, socialV2: { conversations: {} } }
  });
  try {
    const out = {};
    for (const reason of REASONS) out[reason] = normalize(bridge.buildWakePromptV2(KEY, reason));
    return out;
  } finally {
    await bridge.close();
  }
}

async function captureAll() {
  const out = {};
  for (const [name, config] of Object.entries(VARIANTS)) out[name] = await captureVariant(config);
  return out;
}

if (CAPTURE) {
  const snapshot = await captureAll();
  await mkdir(path.dirname(FIXTURE), { recursive: true });
  await writeFile(FIXTURE, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  console.log(`已写入 ${path.relative(process.cwd(), FIXTURE)}`);
} else {
  test('唤醒提示词与基线夹具逐字节一致', async () => {
    const expected = JSON.parse(await readFile(FIXTURE, 'utf8'));
    const actual = await captureAll();
    for (const variant of Object.keys(expected)) {
      for (const reason of Object.keys(expected[variant])) {
        assert.equal(
          actual[variant]?.[reason],
          expected[variant][reason],
          `${variant} / ${reason} 的提示词与基线不一致`
        );
      }
    }
  });
}
