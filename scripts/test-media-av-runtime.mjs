import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { download } from '../builtin-plugins/media-av/download.mjs';
import { build, createRuntime, install, verifyArchive } from '../builtin-plugins/media-av/runtime.mjs';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-av-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('只接受长度与摘要均匹配的安装包', async t => {
  const dir = await temp(t);
  const spec = { size: 3, sha256: createHash('sha256').update('abc').digest('hex') };
  const verify = async s => {
    const file = path.join(dir, s);
    await fs.writeFile(file, s);
    return verifyArchive(file, spec, AbortSignal.timeout(5000));
  };
  await verify('abc');
  await assert.rejects(verify('xyz'), /校验/);
  await assert.rejects(verify('abcd'), /校验/);
  await assert.rejects(verify('ab'), /校验/);
});

test('后台准备去重，修复失败仍能使用原工具，停用中止下载', { skip: !build }, async t => {
  const dir = await temp(t);
  let count = 0;
  const tools = {};
  const runtime = createRuntime(dir, { mode: 'managed', autoDownload: true }, {
    async prepare(root, signal) {
      if (++count === 1) return { tools };
      if (count === 2) throw new Error('网络故障');
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  const first = runtime.start('startup');
  assert.equal(runtime.start('install'), first);
  await first;
  assert.equal(count, 1);
  await runtime.start('install');
  assert.equal(runtime.tools(), tools);
  assert.match(runtime.status().error, /网络/);
  runtime.start('install');
  await runtime.dispose();
  assert.equal(runtime.status().busy, false);
  assert.equal(runtime.tools(), undefined);
});

test('关闭自动下载、仅系统和指定目录不会在启动时联网', async t => {
  const dir = await temp(t);
  let requests = 0;
  for (const config of [{}, { autoDownload: false }, { mode: 'system' }, { mode: 'custom', toolPath: dir }]) {
    const runtime = createRuntime(dir, config, {
      check: () => { throw new Error('未通过自检'); }, system: () => ({}), prepare: () => requests++,
    });
    await runtime.start('startup');
    assert.equal(runtime.status().ready, false);
    assert.ok(runtime.status().error);
  }
  assert.equal(requests, 0);
});

test('指定目录优先，环境检测使用真实的合成画面与声音', async t => {
  const dir = await temp(t);
  const provided = createRuntime(dir, { toolPath: dir }, { check: () => 'test' });
  await provided.start();
  assert.equal(path.dirname(provided.tools().ffmpeg), dir);
  if (!process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH) return;
  const runtime = createRuntime(dir, { mode: 'system' });
  await runtime.start('startup');
  assert.equal(runtime.status().ready, true, runtime.status().error);
});

test('默认只检测，手动安装显示实际字节数，取消后可再次安装', { skip: !build }, async t => {
  const dir = await temp(t);
  const firstChunk = Promise.withResolvers();
  let calls = 0;
  const runtime = createRuntime(dir, { mode: 'managed' }, {
    async prepare(root, signal, { progress }) {
      if (++calls > 1) return { tools: {}, source: '插件托管' };
      progress(1234, build.size);
      firstChunk.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  await runtime.start('startup');
  assert.equal(calls, 0);
  assert.equal(runtime.status().phase, '未安装');
  const job = runtime.start('install');
  await firstChunk.promise;
  assert.equal(runtime.status().received, 1234);
  runtime.cancel();
  await job;
  assert.equal(runtime.status().busy, false);
  assert.match(runtime.status().error, /取消/);
  await runtime.start('install');
  assert.equal(runtime.status().ready, true);
});

test('下载无进展时中断并清理临时目录', { skip: !build }, async t => {
  const dir = await temp(t);
  const request = async () => ({ ok: true, body: new Readable({ read() {} }) });
  await assert.rejects(install(dir, new AbortController().signal, { request, idleMs: 50 }), /没有进展/);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('卸载只移除清单中的工具，保留其他目录和外部工具，重启不自动重装', async t => {
  const dir = await temp(t);
  const root = path.join(dir, 'runtime');
  const id = '11111111-1111-4111-8111-111111111111';
  const version = path.join(root, id);
  const pointer = path.join(root, 'active.json');
  await fs.mkdir(version, { recursive: true });
  const external = path.join(dir, 'ffmpeg');
  await fs.writeFile(external, 'system');
  await fs.writeFile(pointer, JSON.stringify({ id }));
  for (const tool of ['ffmpeg', 'ffprobe']) {
    await fs.writeFile(path.join(version, tool + (process.platform === 'win32' ? '.exe' : '')), 'test');
  }
  const runtime = createRuntime(dir, { mode: 'system' }, { system: () => ({ ffmpeg: external }), check: () => 'test' });
  await runtime.start('startup');
  assert.equal(runtime.status().installed, true);
  const unknown = path.join(version, 'other');
  await fs.writeFile(unknown, 'keep');
  await runtime.start('uninstall');
  assert.match(runtime.status().error, /其他文件/);
  assert.equal(await fs.readFile(unknown, 'utf8'), 'keep');
  await fs.unlink(unknown);
  await runtime.start('uninstall');
  assert.equal(runtime.status().installed, false);
  assert.equal(runtime.status().source, '系统环境');
  assert.equal(await fs.readFile(external, 'utf8'), 'system');
  await assert.rejects(fs.stat(version), { code: 'ENOENT' });
  await assert.rejects(fs.stat(pointer), { code: 'ENOENT' });
  let downloads = 0;
  const second = createRuntime(dir, { mode: 'managed', autoDownload: true }, { prepare: () => downloads++ });
  await second.start('startup');
  assert.equal(downloads, 0);
  await fs.writeFile(pointer, JSON.stringify({ id: '../' }));
  await second.start('uninstall');
  assert.match(second.status().error, /清单无效/);
  assert.equal(await fs.readFile(external, 'utf8'), 'system');
});

const spec = { size: 6, assetId: 123, url: 'https://github.com/example/tool.zip' };

function partial(start, end, size, body) {
  return new Response(body, { status: 206, headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + size } });
}

test('官方源连接失败后切换入口，分段中断从已写位置续传，进度不重复计数', async t => {
  const file = path.join(await temp(t), 'package');
  const calls = [], progress = [], issues = [];
  await download(file, spec, new AbortController().signal, {
    request: async (url, { headers }) => {
      calls.push([new URL(url).hostname, headers.Range]);
      if (calls.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      const start = calls.length - 2;
      return partial(start, 5, 6, 'abcdef'[start]);
    },
    progress: n => progress.push(n),
    report: (stage, retries, issue) => { if (issue) issues.push(issue); },
  });
  assert.deepEqual(calls.slice(0, 3), [['api.github.com', 'bytes=0-5'], ['github.com', 'bytes=0-5'], ['api.github.com', 'bytes=1-5']]);
  assert.ok(calls.every(([host]) => ['api.github.com', 'github.com'].includes(host)));
  assert.deepEqual(progress, [1, 2, 3, 4, 5, 6]);
  assert.match(issues[0], /连接中断/);
  assert.equal(await fs.readFile(file, 'utf8'), 'abcdef');
});

test('镜像需显式选择，错误区间不得写入，失败后显示下载源和原因', async t => {
  const file = path.join(await temp(t), 'package');
  const calls = [];
  await assert.rejects(download(file, spec, new AbortController().signal, {
    mirror: true,
    request: async url => {
      calls.push(new URL(url).hostname);
      return partial(1, 5, 6, 'bcdef');
    },
  }), /gh-proxy.com.*范围不匹配/);
  assert.deepEqual(calls, ['gh-proxy.com', 'ghfast.top', 'gh-proxy.com']);
  assert.equal((await fs.stat(file)).size, 0);
});

test('并发分段按文件偏移写入，取消会中止所有分段且不再重试', async t => {
  const dir = await temp(t);
  const data = Buffer.alloc(5 * 1024 * 1024 + 100);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const large = { ...spec, size: data.length };
  let calls = 0;
  const request = async (url, { headers }) => {
    calls++;
    const [start, end] = headers.Range.slice(6).split('-').map(Number);
    return partial(start, end, large.size, data.subarray(start, end + 1));
  };
  const file = path.join(dir, 'package');
  await download(file, large, new AbortController().signal, { request });
  assert.ok(calls > 1);
  assert.ok((await fs.readFile(file)).equals(data));
  const controller = new AbortController();
  const signals = [];
  await assert.rejects(download(path.join(dir, 'cancel'), large, controller.signal, {
    request: async (url, opts) => {
      signals.push(opts.signal);
      if (signals.length === 2) controller.abort();
      return request(url, opts);
    },
  }), { name: 'AbortError' });
  assert.ok(signals.length >= 2 && signals.every(s => s.aborted));
});

test('下载源忽略 Range 时允许完整响应，安装仍严格校验整包摘要', { skip: !build }, async t => {
  const dir = await temp(t);
  const file = path.join(dir, 'single');
  const signal = new AbortController().signal;
  await download(file, spec, signal, { request: async () => new Response('abcdef') });
  const sha256 = createHash('sha256').update('abcdef').digest('hex');
  await verifyArchive(file, { ...spec, sha256 }, signal);
  await fs.writeFile(file, 'abcxyz');
  await assert.rejects(verifyArchive(file, { ...spec, sha256 }, signal), /校验/);
  const root = path.join(dir, 'runtime');
  await assert.rejects(install(root, new AbortController().signal, {
    mirror: true, request: async () => new Response('wrong'),
  }), /重试/);
  assert.deepEqual(await fs.readdir(root), []);
});
