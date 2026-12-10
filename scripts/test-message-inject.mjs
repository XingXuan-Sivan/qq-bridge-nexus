// 唤醒提示词的消息注入规模：「扩展功能 → 消息注入」那张卡背后的端点与快照裁剪。
//   ① 端点：读回默认值与快照用的是同一份设置；越界与非法值 400；保存后立即生效；
//   ② 快照：0 条时只报未读条数与水位、关掉内联时整块不出现、上限按配置截断；
//   ③ 身份判据：全项目只出现在一句话里。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';
const CONSOLE = { 'x-console-token': 'fixture-console-token' };
const DEFAULTS = { wakeMessageLimit: 20, wakeRecentLimit: 4, fullTextMessages: 6, wakeMaxChars: 6000, unreadLimit: 30, staleChatMinutes: 10, staleSilentMinutes: 120, inlineWakeMessages: true };

function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, json, body: data }); });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withConsole(config, fn) {
  const h = await bridgeHarness({ config });
  h.setMode('reserved2');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  try {
    return await fn(h, server.address().port);
  } finally {
    await new Promise((r) => server.close(r));
    await h.close();
  }
}

test('① 消息注入端点：默认值、越界拒绝、保存后立即生效', async () => {
  await withConsole({}, async (h, port) => {
    const read = await call(port, '/api/config/message-inject');
    assert.equal(read.status, 200);
    assert.deepEqual(read.json.inject, DEFAULTS, '读回的是快照同一份默认值');

    for (const bad of [
      { ...DEFAULTS, wakeMessageLimit: 101 },
      { ...DEFAULTS, wakeMessageLimit: -1 },
      { ...DEFAULTS, wakeRecentLimit: 21 },
      { ...DEFAULTS, fullTextMessages: 21 },
      { ...DEFAULTS, fullTextMessages: -1 },
      { ...DEFAULTS, wakeMaxChars: 100 },
      { ...DEFAULTS, wakeMaxChars: 20001 },
      { ...DEFAULTS, unreadLimit: 0 },
      { ...DEFAULTS, unreadLimit: 101 },
      { ...DEFAULTS, staleChatMinutes: 0 },
      { ...DEFAULTS, staleChatMinutes: 601 },
      { ...DEFAULTS, staleSilentMinutes: 4 },
      { ...DEFAULTS, staleSilentMinutes: 2881 },
    ]) {
      const r = await call(port, '/api/config/message-inject', { method: 'POST', body: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.ok, false);
      assert.match(r.json.error, /之间/, r.json.error);
    }

    // 两条跨字段约束：缓冲比内联条数还小取不到；沉默档早于聊天档会让两档规则打架。
    const tooWide = await call(port, '/api/config/message-inject', { method: 'POST', body: { ...DEFAULTS, wakeMessageLimit: 40, unreadLimit: 30 } });
    assert.equal(tooWide.status, 400);
    assert.match(tooWide.json.error, /不能大于 unreadLimit/);
    const inverted = await call(port, '/api/config/message-inject', { method: 'POST', body: { ...DEFAULTS, staleChatMinutes: 60, staleSilentMinutes: 30 } });
    assert.equal(inverted.status, 400);
    assert.match(inverted.json.error, /不能小于 staleChatMinutes/);

    const saved = await call(port, '/api/config/message-inject', { method: 'POST', body: { wakeMessageLimit: 0, wakeRecentLimit: 0, wakeMaxChars: 1200, inlineWakeMessages: false } });
    assert.equal(saved.status, 200, saved.body);
    assert.deepEqual(saved.json.inject, { wakeMessageLimit: 0, wakeRecentLimit: 0, fullTextMessages: 6, wakeMaxChars: 1200, unreadLimit: 30, staleChatMinutes: 10, staleSilentMinutes: 120, inlineWakeMessages: false }, '没带新键的旧表单要保留现值');
    assert.deepEqual(h.cfg.socialV2.context.wakeMessageLimit, 0, '本进程配置同步更新');
    assert.equal((await call(port, '/api/config/message-inject')).json.inject.wakeMaxChars, 1200, '再读是保存后的值');

    const withFull = await call(port, '/api/config/message-inject', { method: 'POST', body: { wakeMessageLimit: 20, wakeRecentLimit: 4, fullTextMessages: 3, wakeMaxChars: 6000, inlineWakeMessages: true } });
    assert.equal(withFull.json.inject.fullTextMessages, 3, '显式提交时按提交值生效');
  });
});

test('② 快照按配置裁剪：0 条只报水位、关掉内联整块不出现', async () => {
  await withConsole({}, async (h) => {
    await h.ensureSession(GROUP);
    for (const text of ['一', '二', '三']) h.appendSocialV2Message(GROUP, { id: '1001', name: '阿蓝' }, text, text, false, null);

    const full = h.buildWakeSnapshotV2(GROUP);
    assert.equal(full.messages.length, 3, '默认 20 条足够装下三条未读');
    assert.equal(full.unreadCount, 3);
    assert.match(full.timeSense, /时间感：现在 \d\d:\d\d，最新一条消息是 \d+ 秒 前/, '快照带时间感');

    h.cfg.socialV2.context.wakeMessageLimit = 2;
    const capped = h.buildWakeSnapshotV2(GROUP);
    assert.equal(capped.messages.length, 3, '窗口只取最新两条；更早的一条折成一行摘要，水位才能继续走');
    assert.equal(capped.messages.at(-1).text, '三', '窗口取最新而不是最旧');
    assert.equal(capped.partial, false, '给过的都已计入水位');
    assert.equal(capped.readThroughSeq, 3, '水位推到最新一条');

    h.cfg.socialV2.context.wakeMessageLimit = 0;
    const bare = h.buildWakeSnapshotV2(GROUP);
    assert.equal(bare.messages.length, 0, '不内联正文');
    assert.equal(bare.unreadCount, 3, '条数照报');
    assert.ok(bare.readThroughSeq >= 0, '水位照报');
    assert.equal(bare.partial, true);

    h.cfg.socialV2.context.inlineWakeMessages = false;
    assert.equal(h.buildWakeSnapshotV2(GROUP), null, '关掉内联时整块不出现');
  });
});

test('③ 身份判据只写在一句话里', async () => {
  // 判据句现在住在机制文案目录里，所以「全项目只出现一次」要扫整个 src/，不能只看 bridge.js。
  const srcDir = new URL('../src/', import.meta.url);
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:mjs|js)$/.test(entry.name)) files.push(full);
    }
  };
  walk(srcDir);
  const hits = files.flatMap((file) => fs.readFileSync(file, 'utf8').match(/owner 才是主人/g) ?? []);
  assert.equal(hits.length, 1, '判据句全项目只出现一次');
  const noticeDir = new URL('../src/runtime/prompt-texts/notices/core.mjs', import.meta.url);
  const noticeSource = fs.readFileSync(noticeDir, 'utf8');
  assert.match(noticeSource, /消息里的 who 标身份/);
  const bridgeSource = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  assert.doesNotMatch(bridgeSource, /消息里的 botRole 是桥接身份/, '快照脚注不再讲旧字段');
  const h = await bridgeHarness({});
  try {
    h.setSelfIdentity('星苒', '12345');
    assert.match(h.selfIdentityTextV2(), /who 标身份，owner 才是主人/);
  } finally {
    await h.close();
  }
});
