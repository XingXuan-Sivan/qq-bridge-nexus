import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { build, createRuntime, verifyArchive } from '../builtin-plugins/media-av/runtime.mjs';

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
  const runtime = createRuntime(dir, { mode: 'managed' }, {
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
  for (const config of [{ autoDownload: false }, { mode: 'system' }, { mode: 'custom', toolPath: dir }]) {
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
