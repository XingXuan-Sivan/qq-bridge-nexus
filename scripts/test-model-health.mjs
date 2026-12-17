import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelHealth, modelRoute } from '../src/lib/model-health.mjs';
import { createModelDispatch } from '../src/lib/model-dispatch.mjs';

const failure = (message, fields = {}) => ({ kind: 'error', error: { message, ...fields } });
const quota = failure('Insufficient Balance');
const done = { kind: 'completed' };
const route = (model = 'alpha', provider = 'a') => modelRoute({ instance: 'local', provider, model });

function fixture(t) {
  let time = 100000, state;
  const notices = [], events = [];
  const now = () => time;
  function start() {
    const h = createModelHealth({ now, read: () => structuredClone(state), write: data => { state = structuredClone(data); },
      event: (name, detail) => events.push({ name, detail }), notify: text => { notices.push(text); return false; } });
    t.after(h.close);
    return h;
  }
  return { add: ms => { time += ms; }, start, notices, events, now, state: () => state };
}

test('欠费隔离、并发与提前恢复，无用户内容长期保存', async t => {
  const f = fixture(t), h = f.start();
  const key = 'private-test-user';
  const outdated = h.begin(route());
  h.finish(h.begin(route(), { key }), quota);
  for (let i = 1; i < 37; i++) assert.equal(h.begin(route(), { key: 'group' + i % 4, direct: i < 5 }), null);
  assert.ok(h.begin(route('alpha', 'b')));
  assert.equal(h.begin(route('beta')), null);
  f.add(60000);
  assert.equal(h.begin(route()), null);
  const attempts = Array.from({ length: 100 }, () => h.begin(route('beta'), { direct: true }));
  assert.equal(attempts.filter(Boolean).length, 1);
  h.finish(attempts[0], done);
  h.finish(outdated, quota);
  h.finish(attempts[0], quota);
  assert.equal(h.status().incidents[0].state, '已恢复');
  assert.ok(h.begin(route()));
  assert.ok(!JSON.stringify(f.state()).includes(key));
  await Promise.resolve();
  assert.equal(f.notices.length, 2);
});

test('外层限流含明确欠费时按同一账户暂停，提前验证尊重服务端等待', t => {
  const f=fixture(t), h=f.start();
  h.finish(h.begin(route()), failure('Too Many Requests', {
    status:429, error:{ type:'insufficient_quota' }, headers:{'Retry-After':'120'},
  }));
  const incident=h.status().incidents[0];
  assert.equal(incident.reason,'quota');
  assert.equal(incident.scope,'account');
  assert.equal(incident.retryAt, f.now()+300000);
  f.add(60000);
  assert.equal(h.allowNext(incident.incidentId),false);
  assert.equal(h.begin(route('beta'),{direct:true}),null);
  f.add(60000);
  h.finish(h.begin(route('beta'),{direct:true}),done);
  assert.equal(h.status().incidents[0].state,'已恢复');
});

test('提前失败不推迟常规机会，重启与通知失败不阻塞恢复', t => {
  const f = fixture(t);
  let h = f.start();
  h.finish(h.begin(route()), quota);
  f.add(60000);
  h.finish(h.begin(route(), { direct: true }), quota);
  assert.equal(h.begin(route(), { direct: true }), null);
  h.close();
  h = f.start();
  f.add(240000);
  for (const minutes of [15, 30, 60, 60]) {
    h.finish(h.begin(route()), quota);
    f.add(minutes * 60000 - 1);
    assert.equal(h.begin(route()), null);
    f.add(1);
  }
  h.finish(h.begin(route()), done);
  assert.equal(h.status().incidents[0].state, '已恢复');
});

test('区分模型、限流、网络、放行与验证超时', t => {
  const f = fixture(t), h = f.start();
  h.finish(h.begin(route()), failure('HTTP 429', { retryAfter: 210 }));
  assert.ok(h.begin(route('beta')));
  assert.equal(h.allowNext(h.status().incidents[0].incidentId), false);
  f.add(210000);
  const expired = h.begin(route());
  f.add(910000);
  assert.equal(h.begin(route()), null);
  f.add(30000);
  const fresh = h.begin(route());
  h.finish(expired, done);
  assert.equal(h.status().incidents[0].state, '验证中');
  h.finish(fresh, done);
  for (let i = 0; i < 3; i++) h.finish(h.begin(route()), failure('ECONNREFUSED'));
  assert.equal(h.begin(route('x', 'c')), null);
  assert.ok(h.allowNext(h.status().incidents[0].incidentId));
  h.finish(h.begin(route()), done);
});

test('拒收、异步失败和续谈共用状态，受理不能解除故障', async t => {
  const f = fixture(t), h = f.start();
  let calls = 0;
  const d = createModelDispatch({ health: h, route: () => route(), now: f.now,
    prompt: async () => ++calls === 1 ? { ok: false, error: quota.error } : { ok: true }, onError() {} });
  t.after(d.close);
  await d.submit('one', []);
  assert.equal((await d.submit('two', [], { injection: true })).error.code, 'MODEL_PAUSED');
  f.add(300000);
  await d.submit('two', []);
  assert.equal(h.status().incidents[0].state, '验证中');
  d.observe('two', { kind: 'turn-start', turn: 3 });
  d.observe('two', { kind: 'turn-end', turn: 2, reason: done });
  d.observe('two', { kind: 'turn-end', turn: 3, reason: quota });
  assert.equal(h.status().incidents[0].state, '冷却中');
  f.add(900000);
  await d.submit('two', []);
  d.observe('two', { kind: 'turn-end', turn: 3, reason: done });
  assert.equal(h.status().incidents[0].state, '验证中');
  d.observe('two', { kind: 'turn-end', turn: 4, reason: done });
  assert.equal(h.status().incidents[0].state, '已恢复');
  assert.equal(calls, 3);
});
