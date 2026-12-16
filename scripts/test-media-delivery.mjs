import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'qq:private:123';

const imageRef = () => ({ kind: 'image', ref: { file: 'a.jpg' }, origin: 'qq' });

test('① 图片直投成 image part；群聊未点名不直投，但给地址', async () => {
  const h = await bridgeHarness();
  try {
    const direct = await h.mediaPartsFor(KEY, [imageRef()], { directed: true });
    assert.equal(direct.parts.length, 1);
    assert.equal(direct.parts[0].type, 'image');
    assert.equal(direct.parts[0].mediaType, 'image/png');
    assert.equal(direct.inline.length, 1);
    assert.equal(direct.hintText, '');

    const group = await h.mediaPartsFor('qq:group:456', [imageRef()], { directed: false });
    assert.equal(group.parts.length, 0);
    assert.equal(group.lines.length, 1);
    assert.match(group.lines[0], /群聊未点名/);
  } finally {
    await h.close();
  }
});

test('③ 语音走转写：优先清单生效，结果变成一行文字；没有可用处理器也不静默丢', async () => {
  const h = await bridgeHarness({ botRequest: async () => ({ data: { base64: Buffer.from('audio').toString('base64') } }) });
  try {
    const { registry } = h.mediaRuntime();
    const audio = () => ({ kind: 'audio', ref: { file: 'v.silk' }, origin: 'qq' });

    h.cfg.media.kinds.audio = { strategy: 'transcribe', transformers: ['local'] };
    const off = registry.registerTransformer({ id: 'local', kinds: ['audio'], strategy: 'transcribe', run: () => ({ text: '今晚八点见' }) });

    const plan = await h.mediaPartsFor(KEY, [audio()], { directed: true });
    assert.equal(plan.parts.length, 1);
    assert.equal(plan.parts[0].type, 'text');
    assert.equal(plan.parts[0].text, '[语音 1：今晚八点见]');

    off();
    const empty = await h.mediaPartsFor(KEY, [audio()], { directed: true });
    assert.equal(empty.parts.length, 0, '没有可用组件时不许硬投');
    assert.match(empty.hintText, /配置的处理组件当前不可用/);
  } finally {
    await h.close();
  }
});

test('② 执行体说不收图：记进 state、同一轮改投纯文本占位并重投一次', async () => {
  const h = await bridgeHarness();
  try {
    await h.ensureSession(KEY);
    let attempts = 0;
    h.api.sessions.prompt = async (params) => {
      attempts += 1;
      if (attempts === 1) return { result: { ok: false, error: { code: 'MODEL_DOES_NOT_SUPPORT_IMAGES', message: 'Model "x" does not support image input.' } } };
      h.calls.prompts.push(params);
      return { result: { ok: true, value: {} } };
    };
    h.appendSocialV2Message(KEY, 'user', '看图', '看图', false, '321', [imageRef()], '123');
    const out = await h.deliverPromptNow(KEY, '看图', { wakeReason: 'reply' });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(attempts, 2, '必须只重投一次');

    const state = h.mediaCapabilityState();
    const key = h.mediaCapabilityKey(KEY);
    assert.doesNotMatch(JSON.stringify(h.calls.prompts.at(-1)), /已附原件/);
    assert.match(JSON.stringify(h.calls.prompts.at(-1)), /画面未投递/);
    assert.equal(state[key].images, false);
    const file = path.join(h.temp, 'state', 'media-capability.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[key].images, false);

    const next = await h.mediaPartsFor(KEY, [imageRef()], { directed: true });
    assert.equal(next.inline.length, 0, '已记为不可收图：不再直投图片');
    assert.equal(next.parts.length, 0, '不再塞图片块');
    assert.equal(next.lines.length, 1, '改给地址行，让模型自己决定要不要读');
    assert.match(next.lines[0], /m_[a-f0-9]{32}/);
    const another = 'qq:private:9243';
    h.state.profiles ??= {};
    h.state.profiles[another] = { model: { provider: 'test', model: 'vision' } };
    assert.notEqual(h.mediaCapabilityKey(another), key);
    const vision = await h.mediaPartsFor(another, [imageRef()], { directed: true });
    assert.equal(vision.parts[0].type, 'image');
  } finally {
    await h.close();
  }
});

test('历史只留引用，同批附件按优先级选取并保持原序', async () => {
  const h = await bridgeHarness();
  try {
    h.cfg.media.defaults.budget.maxItems = 2;
    const refs = [{ referenceOnly: true }, { deliveryRank: 2 }, { deliveryRank: 1 }, { deliveryRank: 3 }]
      .map(flags => ({ ...imageRef(), ...flags }));
    const { parts, lines } = await h.mediaPartsFor(KEY, refs);
    assert.equal(parts.length, 2);
    assert.match(lines[0], /仅引用/);
    assert.match(lines[1], /已附原件/);
    assert.doesNotMatch(lines[2], /已附原件/);
    assert.match(lines[3], /已附原件/);
  } finally { await h.close(); }
});
