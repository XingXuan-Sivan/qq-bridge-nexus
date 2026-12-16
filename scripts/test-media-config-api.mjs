// 媒体管线的配置端点：「扩展功能 → 媒体处理」那张卡背后的读写。
//   ① 读：默认值、可注册策略、组件清单与缓存统计一起给；
//   ② 写：合法配置落盘并立即生效，未注册组件与越界值 400 且不落盘；
//   ③ 缓存：清除端点按模态或全清，返回删除条数。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const CONSOLE = { 'x-console-token': 'fixture-console-token' };

function call(port, pathname, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE } }, (res) => {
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

const VALID = {
  defaults: { strategy: 'auto', budget: { maxItems: 4, maxBytes: 4000000, maxPixels: 2000000 } },
  kinds: { image: { strategy: 'auto' }, video: { strategy: 'hint' } },
  transformers: {},
  resolvers: { qq: { timeoutMs: 12000, maxBytes: 4000000 } },
  generators: [],
  audio: { enabled: false, dir: 'audio', defaultVolume: 1, maxBytes: 20971520, maxSeconds: 300, maxPerMinute: 2, maxPerHour: 10 },
  source: { maxBytes: 67108864, timeoutMs: 30000 },
  storage: { days: 7, maxBytes: 536870912 },
  derive: { frames: { count: 6, width: 1280 }, ffmpegPath: '' },
  outbound: { maxBytes: 26214400, maxItems: 4 },
};

test('① 读端点：默认配置、可注册策略、组件与存储统计', async () => {
  await withConsole({}, async (_h, port) => {
    const r = await call(port, '/api/config/media');
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.media.defaults.strategy, 'auto');
    assert.deepEqual(r.json.media.defaults.budget, { maxItems: 3, maxBytes: 8000000, maxPixels: 4000000 });
    assert.equal(r.json.media.storage.days, 3);
    assert.equal(typeof r.json.storage.count, 'number');
    assert.ok(Array.isArray(r.json.components.kinds), '组件清单要能列出模态');
    // 有投递组件的模态才多出 `direct`：DSH 只注册了图片 / 表情 / 表情图的 renderer。
    assert.ok(r.json.strategies.image.includes('auto'));
    assert.ok(r.json.strategies.image.includes('hint'));
    assert.ok(r.json.strategies.image.includes('address'), '地址档是默认机制，永远可选');
    assert.ok(r.json.strategies.image.includes('direct'), '图片有 DSH renderer，可以直接投递');
    assert.equal(r.json.strategies.video.includes('direct'), false, '视频没有 renderer，不该出现 direct');
  });
});

test('② 写端点：合法配置落盘并生效，未注册组件与越界值拒绝且不改配置', async () => {
  await withConsole({}, async (h, port) => {
    const saved = await call(port, '/api/config/media', { method: 'POST', body: { media: VALID } });
    assert.equal(saved.status, 200, saved.body);
    assert.deepEqual(saved.json.media, VALID);
    assert.deepEqual(h.cfg.media, VALID, '本进程配置同步更新');

    const reread = await call(port, '/api/config/media');
    assert.deepEqual(reread.json.media, VALID, '再读是保存后的值');

    const cases = [
      [{ ...VALID, transformers: { nope: {} } }, /没有注册名为「nope」/],
      [{ ...VALID, resolvers: { nope: {} } }, /没有注册名为「nope」/],
      [{ ...VALID, kinds: { image: { strategy: 'auto' }, video: { strategy: 'direct' } } }, /不支持策略「direct」/],
      [{ ...VALID, kinds: { image: { strategy: 'transcribe' } } }, /不支持策略「transcribe」/],
      [{ ...VALID, transformers: { whisper: { endpoint: 'file:///tmp/private' } } }, /HTTP/],
      [{ ...VALID, audio: { maxSeconds: 0 } }, /1–3600/],
      [{ ...VALID, audio: { defaultVolume: 9 } }, /音量/],
      [{ ...VALID, storage: { days: 31 } }, /1–30/],
      [{ ...VALID, defaults: { strategy: 'auto', budget: { maxItems: 21, maxBytes: 4000000, maxPixels: 2000000 } } }, /0–20/],
      [{ ...VALID, defaults: { strategy: 'auto', budget: { maxItems: 4, maxBytes: 1024, maxPixels: 2000000 } } }, /65536–67108864/],
    ];
    for (const [media, pattern] of cases) {
      const r = await call(port, '/api/config/media', { method: 'POST', body: { media } });
      assert.equal(r.status, 400, JSON.stringify(media));
      assert.equal(r.json.ok, false);
      assert.match(JSON.stringify(r.json.errors), pattern);
    }
    assert.deepEqual(h.cfg.media, VALID, '被拒的写入不改动内存配置');
    assert.deepEqual((await call(port, '/api/config/media')).json.media, VALID, '也不落盘');
  });
});

test('③ 缓存端点：按模态清与全清都返回删除条数', async () => {
  await withConsole({}, async (h, port) => {
    const { store } = h.mediaRuntime();
    await store.put({ kind: 'image', mime: 'image/png', bytes: Buffer.from('x') });
    await store.put({ kind: 'video', mime: 'video/mp4', bytes: Buffer.from('y') });
    assert.equal((await store.stats()).count, 2);

    const one = await call(port, '/api/media/clear', { method: 'POST', body: { kind: 'image' } });
    assert.equal(one.status, 200, one.body);
    assert.equal(one.json.removed, 1);
    assert.equal((await store.stats()).count, 1, '只清掉了指定模态');

    const all = await call(port, '/api/media/clear', { method: 'POST', body: {} });
    assert.equal(all.json.removed, 1);
    assert.equal((await store.stats()).count, 0);
  });
});

test('转写密钥不回显，只在服务地址保持一致时沿用', async () => {
  await withConsole({}, async (h, port) => {
    const url = '/api/config/media';
    const secret = 'test-speech-key';
    const save = async whisper => {
      const media = { ...VALID, transformers: { whisper } };
      const result = await call(port, url, { method: 'POST', body: { media } });
      assert.equal(result.json.ok, true);
      assert.ok(!JSON.stringify(result.json).includes(secret));
    };
    const endpoint = 'https://speech.invalid/transcribe';
    await save({ endpoint, apiKey: secret });
    assert.ok(!JSON.stringify((await call(port, url)).json).includes(secret));
    await save({ endpoint, model: 'local' });
    assert.equal(h.cfg.media.transformers.whisper.apiKey, secret);
    await save({ endpoint: 'https://other.invalid/transcribe' });
    assert.equal(h.cfg.media.transformers.whisper.apiKey, undefined);
  });
});
