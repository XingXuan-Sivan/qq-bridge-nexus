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

test('平台调度校验消息注入并保存预设差异', async () => {
  await withConsole({}, async (h, port) => {
    const route = '/api/platforms/qq/scheduling';
    const read = await call(port, route);
    assert.equal(read.status, 200);
    assert.deepEqual(h.injection(), DEFAULTS);
    const save = patch => call(port, route, { method: 'PUT', body: {
      values: { ...read.json.values, ...Object.fromEntries(Object.entries(patch).map(([k,v]) => ['messageInjection.' + k, v])) },
    } });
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
      const r = await save(bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.ok, false);
      assert.match(r.json.error, /之间/, r.json.error);
    }

    // 两条跨字段约束：缓冲比内联条数还小取不到；沉默档早于聊天档会让两档规则打架。
    const tooWide = await save({ wakeMessageLimit: 40, unreadLimit: 30 });
    assert.equal(tooWide.status, 400);
    assert.match(tooWide.json.error, /不能大于 unreadLimit/);
    const inverted = await save({ staleChatMinutes: 60, staleSilentMinutes: 30 });
    assert.equal(inverted.status, 400);
    assert.match(inverted.json.error, /不能小于 staleChatMinutes/);
    const saved = await save({ wakeMessageLimit: 0, wakeRecentLimit: 0, wakeMaxChars: 1200, inlineWakeMessages: false });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(h.injection().wakeMaxChars, 1200);
    assert.equal(h.injection().inlineWakeMessages, false);
    const preview = await call(port, route + '?preset=social-v1');
    assert.equal(preview.json.values['messageInjection.wakeMessageLimit'], 20);
    assert.equal(h.injection().wakeMessageLimit, 0);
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

    h.injection().wakeMessageLimit = 2;
    const capped = h.buildWakeSnapshotV2(GROUP);
    assert.equal(capped.messages.length, 3, '窗口只取最新两条；更早的一条折成一行摘要，水位才能继续走');
    assert.equal(capped.messages.at(-1).text, '三', '窗口取最新而不是最旧');
    assert.equal(capped.partial, false, '给过的都已计入水位');
    assert.equal(capped.readThroughSeq, 3, '水位推到最新一条');

    h.injection().wakeMessageLimit = 0;
    assert.equal(h.continuityPromptV2(GROUP).snapshot.messages.length, 0);
    const bare = h.buildWakeSnapshotV2(GROUP);
    assert.equal(bare.messages.length, 0, '不内联正文');
    assert.equal(bare.unreadCount, 3, '条数照报');
    assert.ok(bare.readThroughSeq >= 0, '水位照报');
    assert.equal(bare.partial, true);

    h.injection().inlineWakeMessages = false;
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
  const bridgeSource = fs.readFileSync(new URL('../src/bridge-runtime.js', import.meta.url), 'utf8');
  assert.doesNotMatch(bridgeSource, /消息里的 botRole 是桥接身份/, '快照脚注不再讲旧字段');
  const h = await bridgeHarness({});
  try {
    h.setSelfIdentity('星苒', '12345');
    assert.match(h.selfIdentityTextV2(), /who 标身份，owner 才是主人/);
  } finally {
    await h.close();
  }
});

test('迁移按用户平台保留覆盖、零值、关闭及独立档位', async t => {
  const { migrateMessageInjection, readPlatformScheduling } = await import('../src/platforms/index.mjs');
  const { tmpdir } = await import('node:os');
  const root = fs.mkdtempSync(tmpdir() + '/inject-test-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configFile = root + '/config.json';
  fs.writeFileSync(configFile, JSON.stringify({ socialV2: { context: { recentLimit: 88, inlineWakeMessages: false, wakeMessageLimit: 0 } } }));
  for (const id of ['alpha', 'beta']) {
    fs.mkdirSync(root + '/' + id);
    fs.writeFileSync(root + '/' + id + '/platform.yml', id === 'alpha'
      ? 'scheduling:\n  preset: social-v2\n  messageInjection:\n    wakeMessageLimit: 7\n'
      : 'name: Beta\n');
  }
  const migrate = () => migrateMessageInjection({ root, configFile });
  migrate();
  const first = fs.readFileSync(configFile, 'utf8');
  migrate();
  assert.equal(first, fs.readFileSync(configFile, 'utf8'));
  assert.deepEqual(JSON.parse(first).socialV2.context, { recentLimit: 88 });
  const a = readPlatformScheduling({root, id: 'alpha'});
  const b = readPlatformScheduling({root, id: 'beta'});
  assert.equal(a.config.messageInjection.wakeMessageLimit, 7);
  assert.equal(b.config.messageInjection.wakeMessageLimit, 0);
  assert.equal(b.preset, 'social-v1');
  assert.equal(a.config.messageInjection.inlineWakeMessages, false);
});
