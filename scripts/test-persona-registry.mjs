// 人格注册表的失败计数与告警节流（docs/spec/PERSONA_PROVIDER.md §4）。
//
// 钉住的是「同一会话连续失败只告警一次」：没有旧卡时也必须记住失败次数，
// 否则 failures 永远是 1，日志会跟着唤醒次数刷。失败条目只是内存计数，
// 既不算缓存，也不落盘。
import assert from 'node:assert/strict';
import test from 'node:test';

import { createPersonaRegistry } from '../src/plugins/persona.mjs';

function provider(get) {
  return {
    id: 'demo',
    contract: 'persona-provider/1',
    capabilities: { perSession: true, conditional: false, listable: false },
    get,
  };
}

test('同一会话连续失败只告警一次，成功后再失败重新告警', async () => {
  const logs = [];
  let failing = true;
  const registry = createPersonaRegistry({ log: (line) => logs.push(line), stateFile: null });
  registry.register(provider(async () => {
    if (failing) throw new Error('boom');
    return { status: 'card', card: { name: '星苒', text: '卡正文' } };
  }), 'demo');
  const failures = () => logs.filter((line) => line.includes('人格卡刷新失败')).length;

  await registry.warm('qq:group:1', { force: true });
  await registry.warm('qq:group:1', { force: true });
  await registry.warm('qq:group:1', { force: true });
  assert.equal(failures(), 1);
  // 失败条目不冒充缓存：既不算卡片，也不算缓存条目。
  assert.equal(registry.status().cards, 0);
  assert.equal(registry.status().keys, 0);

  failing = false;
  await registry.warm('qq:group:1', { force: true });
  assert.equal(registry.resolve('qq:group:1').text, '卡正文');
  assert.equal(registry.status().cards, 1);

  failing = true;
  await registry.warm('qq:group:1', { force: true });
  assert.equal(failures(), 2);
});

test('没有旧卡时失败也留痕：只影响计数与告警，不给出卡片', async () => {
  const logs = [];
  const registry = createPersonaRegistry({ log: (line) => logs.push(line), stateFile: null });
  registry.register(provider(async () => { throw new Error('offline'); }), 'demo');

  assert.equal(await registry.warm('qq:group:2', { force: true }), null);
  assert.equal(registry.resolve('qq:group:2'), null);
  assert.equal(registry.status().lastError, 'offline');
  assert.equal(registry.status().failures, 1);
});
