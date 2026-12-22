import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const key = 'qq:group:456';
const files = { 'roles/蓝.md': '独立卡片 {{literal}}', 'state/current-role.json': { role: '蓝', mode: 'active' } };
async function run(fn, agentOverrides) {
  const h = await bridgeHarness({ files, agentOverrides });
  try {
    h.setMode('reserved2');
    const sid = await h.ensureSession(key);
    const send = (wakeReason = 'atMention') => h.deliverPrompt(key, '', { wakeReason,
      continuity: wakeReason === 'continuity' ? { lastLine: '' } : undefined });
    await fn(h, sid, send);
  } finally { await h.close(); }
}

test('未验证执行体逐轮按消息投递，预览不消耗计数或泄露令牌', () => run(async (h, sid, send) => {
  const token = h.getSocialV2State(key).agentToken;
  for (let i = 0; i <= 21; ++i) {
    const kind = i ? 'continuity' : 'bootstrap';
    const profile = i ? 'continuity' : 'wake';
    const before = JSON.stringify([h.roleRefresh.get(key), h.foldLedger.get(key)]);
    const view = h.promptPreview(key, profile, kind);
    assert.equal(JSON.stringify([h.roleRefresh.get(key), h.foldLedger.get(key)]), before);
    assert.ok(!JSON.stringify(view).includes(token));
    const expected = i % 20 === 0 ? 'full' : i % 5 === 0 ? 'reminder' : 'omit';
    assert.equal(view.blocks.find(b => b.id === 'persona')?.form ?? 'omit', expected);
    await send(kind);
    const text = h.calls.prompts.at(-1).content[0].text;
    assert.equal(text.includes('独立卡片'), expected === 'full');
    assert.equal(text.includes('【当前角色】'), expected !== 'omit');
    assert.equal(h.calls.prompts.length, i + 1);
  }
  assert.equal(h.promptBudget.stats().blocks.find(b => b.id === 'persona').reminder, 3);
  h.noteCompaction(key, 'request');
  await send('continuity');
  assert.match(h.calls.prompts.at(-1).content[0].text, /独立卡片/);
}));

test('仅受信修订进入请求系统段，独立续谈替换，插件修订回到消息全文', async () => {
  const requests = [];
  let supported = true;
  await run(async (h, sid, send) => {
    await send('bootstrap');
    const first = requests[0];
    assert.deepEqual(first.system.nodes.map(n => n.id).sort(), ['mechanics','style']);
    assert.match(first.content[0].text, /独立卡片/);
    const card = h.roleCatalog.resolve(key);
    h.roleCatalog.approve(card);
    const view = h.promptPreview(key, 'continuity', 'continuity');
    assert.equal(view.blocks.find(n => n.id === 'persona').channel, 'system');
    assert.equal(requests.length, 1);
    await send('continuity');
    const second = requests[1];
    assert.equal(second.system.ref.sessionId, sid);
    assert.equal(second.system.ref.instance, 'dsh');
    assert.notEqual(second.requestId, first.requestId);
    assert.match(second.system.nodes.find(n => n.id === 'persona').text, /独立卡片 {{literal}}/);
    assert.doesNotMatch(second.content[0].text, /当前角色|独立卡片|<mechanics>|<style>/);
    const revision = h.roleCatalog.update(card.ref, '外部修订', card.revision);
    assert.throws(() => h.roleCatalog.approve(card), /变化/);
    await send('continuity');
    assert.ok(!requests[2].system.nodes.some(n => n.id === 'persona'));
    assert.match(requests[2].content[0].text, /外部修订/);
    h.roleCatalog.approve(revision);
    await send();
    assert.doesNotMatch(requests[3].content[0].text, /当前角色|外部修订/);
    supported = false;
    await send('continuity');
    assert.equal(requests[4].system, undefined);
    for (const tag of ['mechanics', 'style', 'persona']) assert.ok(requests[4].content[0].text.includes('<' + tag + '>'));
    assert.equal(requests.length, 5);
  }, {
    requestSystem: () => supported,
    async prompt(id, req) {
      requests.push(req);
      return { ok: true, systemReceipt: req.system && { requestId: req.requestId, ref:req.system.ref, version:req.system.version } };
    },
  });
});

test('排队与其他请求的回执均不算生效，也不重发', async () => {
  let count = 0;
  await run(async (h, sid, send) => {
    h.roleCatalog.approve(h.roleCatalog.resolve(key));
    await send('bootstrap');
    assert.equal(count, 1);
    assert.ok(h.roleRefresh.needsRefresh(key, sid, h.currentRoleFingerprintV2(key)));
    assert.equal(h.promptBudget.stats().blocks.find(b => b.id === 'persona').deliveries.wake.last.status, 'pending');
  }, { requestSystem: () => true, prompt: async () => { count++; return { ok:true, systemReceipt: {requestId:'other'} }; } });
});
