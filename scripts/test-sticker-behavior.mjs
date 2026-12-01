// 平台行为注册表与 QQ 表情行为的契约测试：
// 只验收口形状、「没注册就整套关闭」、resolve 不产生副作用，以及声明里写了什么。
// 业务细节（匹配打分、收藏限频、补说明流程）由各自模块的测试覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  activeStickerBehavior,
  registerStickerBehavior,
  resetStickerBehaviors,
  stickerBehaviorOf,
  stickerPromptBlocks,
} from '../src/user-side/behavior.mjs';
import { createQqStickerBehavior, qqStickerBehavior } from '../src/user-side/adapters/qq/sticker/behavior.mjs';
import { resolve as resolveActions } from '../src/actions/registry.mjs';
import { createPromptTexts } from '../src/runtime/prompt-texts/registry.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-behavior-'));

/** 最小的运行面：行为要的 IO 原语都在这里，测试不碰网络、不发消息。 */
function ctxOf(stateDir, overrides = {}) {
  return {
    stateDir,
    callPrimitive: async () => [],
    fetchImage: async () => ({ buffer: Buffer.from(''), mimeType: 'image/png' }),
    fetchMedia: async () => ({ buffer: Buffer.from(''), mimeType: 'image/png' }),
    mimeOf: () => 'image/png',
    behaviorOf: () => ({ sticker: {}, platform: {} }),
    platformBehavior: () => ({ stickerCollectPerHour: 20, stickerMaxBytes: 1024 }),
    capability: () => true,
    stateOf: () => ({}),
    recentMessages: () => [],
    assertSession: () => {},
    promptTexts: { render: () => '' },
    actionNames: () => ({ opName: (group, op) => `${group}（op=${op}）` }),
    toolAvailable: () => true,
    describeRuntime: () => ({ ready: false, label: 'agent' }),
    log: () => {},
    now: () => Date.now(),
    random: () => 0.5,
    ...overrides,
  };
}

test('未注册的平台：查表拿 null，整套声明为空', () => {
  resetStickerBehaviors();
  try {
    assert.equal(activeStickerBehavior(), null, '没注册就没有活动行为');
    assert.equal(stickerBehaviorOf('nope'), null);
    const resolved = resolveActions({ platform: 'nope', cfg: {} });
    assert.deepEqual(resolved.groups.filter((group) => group.source === 'platform'), [], '没注册的平台没有平台动作组');
    assert.ok(resolved.groups.every((group) => group.ops.every((op) => op.state === 'unsupported')), '平台未声明能力位时所有 op 都不可用');
    assert.deepEqual(stickerPromptBlocks(), [], '提示词里不出现表情块');
  } finally {
    registerStickerBehavior('qq', qqStickerBehavior);
  }
});

test('注册表：空 id 与非对象直接拒绝，重名在启动期报错', () => {
  assert.throws(() => registerStickerBehavior('', {}), /需要平台 id/);
  assert.throws(() => registerStickerBehavior('x', null), /需要行为对象/);
  assert.throws(() => registerStickerBehavior('qq', {}), /已经注册过/);
  assert.equal(stickerBehaviorOf('qq'), qqStickerBehavior);
});

test('行为对象：6 个动词都在，声明三类齐备', () => {
  const behavior = qqStickerBehavior;
  for (const verb of ['listForModel', 'resolve', 'act', 'markUsed', 'record', 'turn']) {
    assert.equal(typeof behavior[verb], 'function', `缺动词 ${verb}`);
  }
  assert.equal(typeof behavior.describe, 'object');
  for (const fn of ['pick', 'prompt', 'parse', 'apply', 'blocker', 'status', 'run']) {
    assert.equal(typeof behavior.describe[fn], 'function', `describe 缺 ${fn}`);
  }
  const { declarations } = behavior;
  assert.equal(declarations.directives, undefined, '表情不再靠正文标记，没有指令声明');
  assert.deepEqual(
    declarations.actOps.map((item) => item.op).sort(),
    ['collect_sticker', 'get_sticker_image', 'list_stickers', 'send_sticker', 'set_sticker_remark', 'sticker_note'],
  );
  const send = declarations.actOps.find((item) => item.op === 'send_sticker');
  assert.deepEqual(send.requires, ['sendSticker'], '发表情要求 sendSticker 能力位');
  for (const item of declarations.actOps) {
    assert.ok(Array.isArray(item.requires) && item.requires.length, `${item.op} 必须声明能力位`);
  }
  assert.deepEqual(declarations.promptBlocks.map((b) => b.id), ['sticker', 'sticker-live']);
  const paths = declarations.httpRoutes.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(paths.sort(), ['GET /api/platforms/qq/stickers/describe', 'POST /api/platforms/qq/stickers/describe']);
});

test('resolve 是纯匹配：不取图、不发消息、库不变', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([
    { id: 's1', url: 'https://public.invalid/a.png', desc: '吃瓜', localNote: '看戏用' },
  ]));
  const behavior = createQqStickerBehavior();
  behavior.bindRuntime(ctxOf(dir));

  const before = JSON.parse(JSON.stringify(behavior.entries()));
  const hit = await behavior.resolve('吃瓜');
  assert.equal(hit.id, 's1', '命中就把条目给出去，字节由发的那一步取');
  assert.deepEqual(behavior.entries(), before, '匹配不改库');

  const miss = await behavior.resolve('库里没有的说法');
  assert.equal(miss, null, '匹配不到返回 null，由发的那一步决定怎么回话');
  assert.deepEqual(behavior.entries(), before);
});

test('发表现：命中就交给出站队列，字节内联、失败退回图片', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([
    { id: 's1', url: 'https://public.invalid/a.png', desc: '吃瓜' },
  ]));
  const delivered = [];
  let failOnce = true;
  const behavior = createQqStickerBehavior();
  behavior.bindRuntime(ctxOf(dir, {
    fetchImage: async () => ({ buffer: Buffer.from('89504e47', 'hex'), mimeType: 'image/png' }),
    deliver: async (key, segments) => {
      delivered.push(segments);
      if (failOnce) { failOnce = false; throw new Error('网关不认 sub_type'); }
      return 'h1';
    },
  }));

  const first = await behavior.act('send_sticker', { ref: '吃瓜' }, { key: 'qq:group:1' });
  assert.equal(first.ok, true, '表情段失败要退回图片，不能整体失败');
  assert.equal(delivered[0][0].type, 'sticker');
  assert.equal(delivered[0][0].data.file.startsWith('base64://'), true, '网关只吃 base64，不带 url');
  assert.equal(delivered[1][0].type, 'image', '退回普通图片');
  assert.equal(first.data.handle, 'h1');

  const used = behavior.entries().find((entry) => entry.id === 's1');
  assert.equal(used.useCount, 1, '发出一次就记一次使用');
});

test('发表现：没匹配就把候选回给模型，不发任何东西', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([
    { id: 's1', url: 'https://public.invalid/a.png', desc: '吃瓜' },
  ]));
  let delivered = 0;
  const behavior = createQqStickerBehavior();
  behavior.bindRuntime(ctxOf(dir, { deliver: async () => { delivered += 1; return 'h'; } }));

  const out = await behavior.act('send_sticker', { ref: '完全不知所云' }, { key: 'qq:group:1' });
  assert.equal(out.ok, false);
  assert.equal(out.miss, true, '同轮告诉模型没配上，别让它以为发出去了');
  assert.equal(delivered, 0, '没配上就什么都不发');
});

test('收藏：平台不收备注时，收藏仍算成功，回执里带 remark.error', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), '[]');
  const behavior = createQqStickerBehavior();
  const calls = [];
  behavior.bindRuntime(ctxOf(dir, {
    recentMessages: () => [{ seq: '1', isSelf: false, media: [{ url: 'https://public.invalid/b.png' }] }],
    fetchMedia: async () => ({ buffer: Buffer.from('89504e47', 'hex'), mimeType: 'image/png' }),
    callPrimitive: async (name, args) => {
      calls.push({ name, args });
      if (name === 'sticker.save') return { id: 'e1', remark: '', remarkError: '平台没有接受这段备注' };
      if (name === 'sticker.list') return { entries: [{ id: 'e1', desc: '', url: 'https://public.invalid/b.png' }], complete: true };
      return [];
    },
  }));

  const out = await behavior.act('collect_sticker', { remark: '吃瓜看戏' }, { key: 'qq:group:1' });
  assert.equal(out.ok, true, '图已经进收藏，不能因为备注失败就报失败');
  assert.equal(out.data.remark.requested, '吃瓜看戏');
  assert.equal(out.data.remark.applied, '');
  assert.match(out.data.remark.error, /没有接受|备注/);
  assert.match(out.text, /备注没写进去/);
  assert.equal(calls.some((c) => c.name === 'sticker.save'), true);
});

test('改备注：写后回读不一致时明确说平台没接受', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([{ id: 's1', desc: '旧备注', url: 'https://public.invalid/a.png' }]));
  const behavior = createQqStickerBehavior();
  behavior.bindRuntime(ctxOf(dir, {
    callPrimitive: async (name) => {
      if (name === 'sticker.save') return { id: 's1', remark: '新备注' };
      // 平台侧还是旧值：说明它没接受这次修改。
      if (name === 'sticker.list') return { entries: [{ id: 's1', desc: '旧备注', url: 'https://public.invalid/a.png' }], complete: true };
      return [];
    },
  }));

  const out = await behavior.act('set_sticker_remark', { stickerId: 's1', remark: '新备注' }, { key: 'qq:private:1' });
  assert.equal(out.data.remark.requested, '新备注');
  assert.equal(out.data.remark.applied, '旧备注');
  assert.match(out.data.remark.error, /没有接受/);
  assert.match(out.text, /平台没有接受/);
});

const liveBlockOf = (behavior) => behavior.declarations.promptBlocks.find((block) => block.id === 'sticker-live');

test('提醒概率不再被取整：0.8 也能命中', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([{ id: 's1', desc: '旧图', url: 'https://public.invalid/a.png' }]));
  const behavior = createQqStickerBehavior();
  behavior.bindRuntime(ctxOf(dir, {
    behaviorOf: () => ({ sticker: { enabled: true, nudgeChance: 0.8 }, platform: {} }),
    promptTexts: createPromptTexts(),
    random: () => 0.1,
  }));

  const line = liveBlockOf(behavior).render({ key: 'qq:group:1' });
  assert.match(line, /表情包发送提醒/);
  assert.match(line, /sticker（op=send_sticker）/);
  assert.match(line, /按照概率（0\.8）本轮应当发送表情包/, '0.8 的概率不能被 Math.floor 压成 0');
});

test('收藏提醒：有人发来新表情时按配置提一句，同一条只提一次', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([{ id: 's1', desc: '旧图', url: 'https://public.invalid/a.png' }]));
  const behavior = createQqStickerBehavior();
  const session = {};
  behavior.bindRuntime(ctxOf(dir, {
    behaviorOf: () => ({ sticker: { enabled: true, collectNudgeChance: 1 }, platform: { stickerCollectEnabled: true } }),
    stateOf: () => session,
    recentMessages: () => [{
      seq: 7,
      messageId: 7,
      isSelf: false,
      media: [{ kind: 'sticker', ref: { url: 'https://public.invalid/new.png' } }],
    }],
    promptTexts: createPromptTexts(),
    // 发送提醒这一轮不命中，只验收藏那一条。
    random: () => 0.99,
  }));

  const first = liveBlockOf(behavior).render({ key: 'qq:group:1' });
  assert.match(first, /表情包收藏提醒/);
  assert.match(first, /sticker（op=collect_sticker）/);
  assert.match(first, /messageId=7/);
  assert.match(first, /按照概率（1）本轮应尝试收藏表情包/);
  assert.equal(liveBlockOf(behavior).render({ key: 'qq:group:1' }), '', '同一条表情不再重复提醒');
});

test('收藏提醒：关掉收藏或库里已有这张时不提', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'stickers.json'), JSON.stringify([{ id: 's1', desc: '旧图', url: 'https://public.invalid/a.png' }]));
  const behavior = createQqStickerBehavior();
  behavior.bindRuntime(ctxOf(dir, {
    behaviorOf: () => ({ sticker: { enabled: true, collectNudgeChance: 1 }, platform: { stickerCollectEnabled: false } }),
    recentMessages: () => [{
      seq: 7,
      messageId: 7,
      isSelf: false,
      media: [{ kind: 'sticker', ref: { url: 'https://public.invalid/new.png' } }],
    }],
    promptTexts: createPromptTexts(),
  }));

  assert.equal(liveBlockOf(behavior).render({ key: 'qq:group:1' }), '', '收藏功能关掉就不提');
});
