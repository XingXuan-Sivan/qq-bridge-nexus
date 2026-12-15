import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('示例卡与用户卡共用增改删规则，删除后列表不会补回', async () => {
  const h = await bridgeHarness({ files: {
    'roles/小鲸鱼.md': '第一段\n\n 第二段\n',
    'roles/傲娇助手.md': '第二张示例卡',
    'roles/自定义.md': '用户卡',
  } });
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  async function call(route, body) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/roles' + route, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
    });
    assert.equal(response.status, 200, route);
    return response.json();
  }
  try {
    const initial = await call('?links=1');
    assert.equal(initial.summaries.find((c) => c.name === '小鲸鱼').excerpt, '第一段 第二段');
    for (const name of ['小鲸鱼', '傲娇助手', '自定义']) {
      const { revision } = initial.cards.find(c => c.name === name);
      await call('/update', { name, revision, content: '新设定' });
      const card = (await call('')).cards.find(c => c.name === name);
      assert.notEqual(card.revision, revision);
      await call('/delete', { name, revision: card.revision });
      assert.equal(fs.existsSync(path.join(h.temp, 'roles', name + '.md')), false);
      assert.ok(!(await call('')).roles.includes(name));
    }
  } finally {
    await new Promise((done) => server.close(done));
    await h.close();
  }
});
