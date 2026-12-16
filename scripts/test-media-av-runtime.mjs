import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { build, createRuntime, install, verifyArchive } from '../builtin-plugins/media-av/runtime.mjs';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-av-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('只接受长度与摘要均匹配的安装包', async t => {
  const dir = await temp(t);
  const spec = { size: 3, sha256: createHash('sha256').update('abc').digest('hex') };
  const verify = s => verifyArchive(Readable.from([Buffer.from(s)]), path.join(dir, s), spec, AbortSignal.timeout(5000));
  await verify('abc');
  await assert.rejects(verify('xyz'), /校验/);
  await assert.rejects(verify('abcd'), /超过/);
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
