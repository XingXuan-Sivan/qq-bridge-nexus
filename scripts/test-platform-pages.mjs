// 平台详情 ›「行为表现」与「调度机制」的分家（SPEC §2/§3.2/§4）：
// 触发面与引用开关挂在行为页，存储仍在 platform.yml 的 scheduling 段；
// 调度页不再出触发面。字段门控按平台声明（能力 / 事件）收放，没声明就不显示。
// 全部离线、假数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const CONSOLE = { 'x-console-token': 'fixture-console-token' };

function call(port, pathname, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, text: data }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function page() {
  const h = await bridgeHarness({});
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  return { h, server, port: server.address().port };
}

const fieldNames = (spec) => {
  const items = Array.isArray(spec) ? spec : (Array.isArray(spec?.fields) ? spec.fields : []);
  return items.filter((item) => item?.name && item.type !== 'section').map((item) => item.name);
};

test('① 行为页拿到触发面：能力与事件都声明了，四个门控项全在；调度页不再出触发面', async () => {
  const { h, server, port } = await page();
  try {
    const view = (await call(port, '/api/platforms/qq/behavior')).json;
    assert.equal(view.ok, true, '行为页能读');
    assert.ok(view.trigger, '响应里带触发面');
    assert.equal(view.trigger.preset, 'social-v2');
    const names = fieldNames(view.trigger.spec);
    assert.ok(names.includes('trigger.events.atMention'), '声明了 at 就有「被 @」');
    assert.ok(names.includes('trigger.events.quote'), '声明了 quote 就有「被引用」');
    assert.ok(names.includes('trigger.events.poke'), '声明了 poke 事件就有「被拍一拍」');
    assert.ok(names.includes('delivery.allowQuote'), '允许引用跟引用能力一起出现');
    assert.ok(names.includes('delivery.noQuoteInPrivate'), '私聊不引用也在引用卡里');
    const sections = view.trigger.spec.filter((item) => item.type === 'section').map((item) => item.name);
    assert.deepEqual(sections, ['section.trigger', 'section.quote'], '两张卡：触发面 + 引用');
    assert.equal(view.trigger.values['trigger.events.atMention'], true, '读到的是平台档案里的值');

    const sched = (await call(port, '/api/platforms/qq/scheduling')).json;
    assert.equal(sched.ok, true);
    assert.equal(fieldNames(sched.spec).some((name) => String(name).startsWith('trigger.')), false, '调度页没有触发面');
    assert.equal(sched.spec.filter((item) => item.type === 'section').length, 11, '调度页十一组卡片');
    assert.deepEqual(sched.spec.filter(item => item.collapsed).map(item => item.name),
      ['section.spin.idle', 'section.spin.proactive', 'section.spin.dynamic']);

    // 行为页与调度页读的是同一份 scheduling 段：值必须一致。
    assert.equal(view.trigger.values['delivery.allowQuote'], sched.values['delivery.allowQuote']);
    assert.equal(view.trigger.values['budget.sendPerMinute'], undefined, '调度页的字段不混进行为页');
  } finally {
    server.close();
  }
});

test('② 同一张表单存两包值：话术进 behavior 段、触发面进 scheduling 段', async () => {
  const { h, server, port } = await page();
  try {
    const view = (await call(port, '/api/platforms/qq/behavior')).json;
    const saved = await call(port, '/api/platforms/qq/behavior', {
      method: 'PUT',
      body: {
        values: { ...view.values, commands: false },
        scheduling: { ...view.trigger.values, 'trigger.events.poke': false, 'delivery.allowQuote': false },
      },
    });
    assert.equal(saved.status, 200, `保存成功：${saved.text}`);
    assert.equal(saved.json.values.commands, false);
    assert.equal(saved.json.trigger.values['trigger.events.poke'], false, '回读就是刚存的值');

    const yml = fs.readFileSync(path.join(h.temp, 'profiles/platforms/qq/platform.yml'), 'utf8');
    assert.match(yml, /behavior:\n/);
    assert.match(yml, /allowQuote: false/, '引用开关落在 scheduling 段');
    assert.match(yml, /scheduling:\n +preset: social-v2\n/, 'preset 不动，只落差异');
    assert.match(yml, /poke: false/, '触发面也在 scheduling 段');
    assert.doesNotMatch(yml, /behavior:\n(?:.*\n)*? +poke:/, '触发面不写进 behavior 段');

    // 存完再算「基于哪档」：改过就不是预设值了。
    const sched = (await call(port, '/api/platforms/qq/scheduling')).json;
    assert.equal(sched.effectivePreset, 'custom', '改过引用开关就是自定义');
  } finally {
    server.close();
  }
});

test('③ 两包里有一包不合法就整体拒绝，不留半截写入', async () => {
  const { h, server, port } = await page();
  try {
    const view = (await call(port, '/api/platforms/qq/behavior')).json;
    const before = fs.readFileSync(path.join(h.temp, 'profiles/platforms/qq/platform.yml'), 'utf8');
    const bad = await call(port, '/api/platforms/qq/behavior', {
      method: 'PUT',
      body: { values: { ...view.values, commands: false }, scheduling: { 'trigger.events.pokee': true } },
    });
    assert.equal(bad.status, 400, '未知调度键当场拒绝');
    assert.match(bad.json.error, /不支持字段「trigger\.events\.pokee」/);
    const after = fs.readFileSync(path.join(h.temp, 'profiles/platforms/qq/platform.yml'), 'utf8');
    assert.equal(after, before, '一个字节都没写');

    const empty = await call(port, '/api/platforms/qq/behavior', { method: 'PUT', body: { values: {} } });
    assert.equal(empty.status, 400, '空改动也拒绝');
    assert.match(empty.json.error, /没有要保存的字段/);
  } finally {
    server.close();
  }
});

test('④ 平台自定义字段：档案声明什么就出什么，值落在 behavior.platform', async () => {
  const { h, server, port } = await page();
  try {
    const dir = path.join(h.temp, 'profiles/platforms/demo');
    fs.mkdirSync(dir, { recursive: true });
    const platformFile = path.join(dir, 'platform.yml');
    fs.writeFileSync(platformFile, [
      'id: demo',
      'name: 演示平台',
      'capabilities: [sticker]',
      'behaviorFields:',
      '  - name: replyStyle',
      '    label: 回复风格',
      '    group: delivery',
      '    type: enum',
      '    values: [简洁, 详细]',
      '    default: 简洁',
      '  - name: voiceTag',
      '    group: sticker',
      '    type: string',
      '    default: ""',
      '    requires: { capability: voice }',
      'prompt:',
      '  format: 2',
      '  contract:',
      '    mechanics:',
      '      required: []',
      '    style:',
      '      required: []',
      'scheduling:',
      '  preset: social-v1',
      'behavior:',
      '  prompt: style.md',
      '  delivery:',
      '    ack: 收到',
      '',
    ].join('\n'), 'utf8');

    const view = (await call(port, '/api/platforms/demo/behavior')).json;
    assert.equal(view.ok, true, `能读自定义平台：${JSON.stringify(view)}`);
    assert.deepEqual(view.values['platform.replyStyle'], '简洁', '缺的按声明 default 补');
    const names = fieldNames(view.spec);
    assert.ok(names.includes('platform.replyStyle'), '自定义字段进表单');
    assert.equal(names.includes('platform.voiceTag'), false, 'requires 不满足就先不出现');
    const sections = view.spec.fields.map((item, index) => (item.type === 'section' ? { index, label: item.label } : null)).filter(Boolean);
    assert.deepEqual(sections.map((item) => item.label), ['发出去的方式', '表情包'], '不另开「平台自己的」分类');
    const styleIndex = view.spec.fields.findIndex((item) => item.name === 'platform.replyStyle');
    assert.ok(styleIndex > sections[0].index && styleIndex < sections[1].index, '自定义字段落在所属分组卡里');

    const saved = await call(port, '/api/platforms/demo/behavior', {
      method: 'PUT',
      body: { values: { 'platform.replyStyle': '详细' } },
    });
    assert.equal(saved.status, 200, `保存自定义字段：${saved.text}`);
    assert.equal(saved.json.values['platform.replyStyle'], '详细');
    const yml = fs.readFileSync(platformFile, 'utf8');
    assert.match(yml, /behaviorFields:\n/, '声明原样保留');
    assert.match(yml, /behavior:\n(?:.*\n)*? +platform:\n +replyStyle: "详细"/, '值写进 behavior.platform');

    // 声明之外的名字与不合法的取值都当场拒绝。
    const badName = await call(port, '/api/platforms/demo/behavior', {
      method: 'PUT',
      body: { values: { 'platform.nope': 1 } },
    });
    assert.equal(badName.status, 400);
    assert.match(badName.json.error, /不支持的行为字段「platform\.nope」/);
    const badValue = await call(port, '/api/platforms/demo/behavior', {
      method: 'PUT',
      body: { values: { 'platform.replyStyle': '随便' } },
    });
    assert.equal(badValue.status, 400);
    assert.match(badValue.json.error, /只能是 简洁 \/ 详细/);
  } finally {
    server.close();
  }
});

test('参与频率能从行为表现和调度机制分别修改，保存后热读且互不覆盖', async () => {
  const { h, server, port } = await page();
  try {
    const behavior = '/api/platforms/qq/behavior';
    const scheduling = '/api/platforms/qq/scheduling';
    const view = (await call(port, behavior)).json;
    assert.ok(fieldNames(view.trigger.spec).includes('trigger.backlogCount'));
    assert.ok(fieldNames(view.trigger.spec).includes('trigger.ignoreOtherTargets'));
    assert.equal(view.trigger.values['trigger.events.probability'], 0.05);
    const toggles = { 'trigger.ignoreOtherTargets': false, 'trigger.events.probability': 0, 'trigger.events.backlog': true, 'trigger.backlogCount': 7 };
    const saved = await call(port, behavior, { method: 'PUT', body: {
      values: view.values, scheduling: { ...view.trigger.values, ...toggles },
    } });
    assert.equal(saved.status, 200, saved.text);
    const sched = (await call(port, scheduling)).json;
    const values = { 'batch.directMs': 2400, 'pacing.ambientIntervalMs': 90000,
      'pacing.hotCooldownMs': 32000, 'budget.sendDelayCapMs': 3500, 'presence.observeMs': 120000 };
    for (const key of Object.keys(values)) assert.ok(fieldNames(sched.spec).includes(key), key);
    const updated = await call(port, scheduling, { method: 'PUT',
      body: { preset: sched.preset, values: { ...sched.values, ...values } } });
    assert.equal(updated.status, 200, updated.text);
    const after = (await call(port, '/api/scheduling/state')).json.effective;
    assert.equal(after.trigger.events.probability, 0);
    assert.equal(after.trigger.ignoreOtherTargets, false);
    assert.equal(after.backlog.enabled, true);
    assert.equal(after.backlog.wakeAfter, 7);
    assert.equal(after.batching.direct.quietMs, 2400);
    assert.equal(after.pacing.ambientIntervalMs, 90000);
    assert.equal(after.pacing.hotCooldownMs, 32000);
    assert.equal(after.budget.sendDelayCapMs, 3500);
    assert.equal(after.presence.observeMs, 120000);
  } finally {
    server.close();
    await h.close();
  }
});
