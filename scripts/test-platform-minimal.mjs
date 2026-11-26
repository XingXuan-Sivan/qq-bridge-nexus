// 新平台开箱即用：一份只有基本信息的平台档案，不写任何调度配置，也要能推出
// 「用什么手感」和「怎么开口」——有发送工具 = 二代（工具发言），没有 = 一代（文本直发）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { capabilityAllows, readPlatformScheduling } from '../src/platforms/index.mjs';

function makeRoot(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-platform-minimal-'));
  const dir = path.join(root, 'mock');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'platform.yml'), files.platform ?? [
    'id: mock',
    'account: ""',
    'conversationTypes:',
    '  group: group',
    '',
  ].join('\n'));
  if (files.tools) fs.writeFileSync(path.join(dir, 'tools.yml'), files.tools);
  return root;
}

const SEND_TOOLS = ['tools:', '  - flag: mock_send', '    label: 发送消息', '    risk: send', ''].join('\n');
const READ_TOOLS = ['tools:', '  - flag: mock_read', '    label: 读消息', '    risk: read', ''].join('\n');

test('最小档案：不写调度也能跑，默认落到一代（文本直发）', () => {
  const root = makeRoot();
  const { config, preset, capabilities } = readPlatformScheduling({ root, id: 'mock' });
  assert.equal(preset, 'social-v1');
  assert.deepEqual(capabilities, []);
  assert.equal(config.delivery.mode, 'forward');
  assert.equal(config.delivery.mergeHalves, false);
  assert.equal(config.trigger.events.anyMessage, true);
});

test('声明了发送工具：默认落到二代（模型调工具开口）', () => {
  const root = makeRoot({ tools: SEND_TOOLS });
  const { config, preset } = readPlatformScheduling({ root, id: 'mock' });
  assert.equal(preset, 'social-v2');
  assert.equal(config.delivery.mode, 'tool');
});

test('档案里自己声明 capabilities: [send] 也算数，不必非要写工具表', () => {
  const root = makeRoot({
    platform: ['id: mock', 'account: ""', 'conversationTypes:', '  group: group', 'capabilities: [send, quote]', ''].join('\n'),
  });
  const { config, preset, capabilities } = readPlatformScheduling({ root, id: 'mock' });
  assert.equal(preset, 'social-v2');
  assert.deepEqual(capabilities, ['send', 'quote']);
  assert.equal(config.delivery.mode, 'tool');
});

test('只有读工具（没有 send）：还是一代，不会误判成能调工具发言', () => {
  const root = makeRoot({ tools: READ_TOOLS });
  const { preset, config } = readPlatformScheduling({ root, id: 'mock' });
  assert.equal(preset, 'social-v1');
  assert.equal(config.delivery.mode, 'forward');
});

test('显式 preset 优先：没有 send 也能被压成二代（平台自己负责开口）', () => {
  const root = makeRoot({
    platform: ['id: mock', 'account: ""', 'conversationTypes:', '  group: group', 'scheduling:', '  preset: social-v2', ''].join('\n'),
  });
  const { preset, config } = readPlatformScheduling({ root, id: 'mock' });
  assert.equal(preset, 'social-v2');
  assert.equal(config.delivery.mode, 'tool');
});

test('调度键写错：不崩，退回上一份有效值并把原因带出来', () => {
  const root = makeRoot({
    platform: ['id: mock', 'account: ""', 'conversationTypes:', '  group: group', 'scheduling:', '  trigger:', '    events:', '      anymesage: true', ''].join('\n'),
  });
  const { problems } = readPlatformScheduling({ root, id: 'mock' });
  assert.ok(problems.length > 0, '写错键要留下 problems');
  assert.match(problems[0], /不支持字段/);
});

test('两档预设都不带半句合并：模型换行分条就是最终分条', () => {  for (const preset of ['social-v1', 'social-v2']) {
    const root = makeRoot({
      platform: ['id: mock', 'account: ""', 'conversationTypes:', '  group: group', 'scheduling:', `  preset: ${preset}`, ''].join('\n'),
    });
    const { config } = readPlatformScheduling({ root, id: 'mock' });
    assert.equal(config.delivery.mergeHalves, false, `${preset} 的 mergeHalves 应为 false`);
  }
});
test('能力位声明决定要不要带引用、要不要请求表情', () => {
  // 没声明能力位：老档案照旧放行，什么都不少。
  assert.equal(capabilityAllows([], 'quote'), true);
  assert.equal(capabilityAllows(undefined, 'sticker'), true);
  // 声明了就按声明走：只说能发文字的平台，不带引用也不请求表情。
  assert.equal(capabilityAllows(['send'], 'quote'), false);
  assert.equal(capabilityAllows(['send'], 'sticker'), false);
  assert.equal(capabilityAllows(['send', 'quote'], 'quote'), true);
  assert.equal(capabilityAllows(['send', 'quote'], 'sticker'), false);

  const root = makeRoot({
    platform: ['id: mock', 'account: ""', 'capabilities: [send, quote]', 'conversationTypes:', '  group: group', ''].join('\n'),
  });
  const { capabilities } = readPlatformScheduling({ root, id: 'mock' });
  assert.deepEqual(capabilities, ['send', 'quote']);
  assert.equal(capabilityAllows(capabilities, 'quote'), true);
  assert.equal(capabilityAllows(capabilities, 'sticker'), false);
});
