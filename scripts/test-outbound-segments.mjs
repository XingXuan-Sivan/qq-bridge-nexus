// 出站段归一：相对路径按会话工作区根解析、图片内联、file/video 补名称、越界与缺失可操作报错。
// 全部离线：不真的发消息，只验证交给平台的段形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const GROUP = 'qq:group:456';

function writeOutbox(h, name, bytes = 'hello') {
  const root = h.workspaceFor(GROUP).root;
  const dir = path.join(root, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return { root, file };
}

test('相对路径按会话工作区根解析，图片内联成 base64', async () => {
  const h = await bridgeHarness();
  const { file } = writeOutbox(h, 'shot.png', 'png-bytes');
  const { prepared } = await h.normalizeOutboundSegments(GROUP, [{ type: 'image', data: { file: 'outbox/shot.png' } }]);
  assert.equal(prepared[0].type, 'image');
  assert.equal(prepared[0].data.file, `base64://${Buffer.from('png-bytes').toString('base64')}`);
  assert.equal(fs.existsSync(file), true, '读取不改动原文件');
});

test('绝对路径也能用；内联后不再保留外部 url', async () => {
  const h = await bridgeHarness();
  const { file } = writeOutbox(h, 'abs.png', 'abs');
  const { prepared } = await h.normalizeOutboundSegments(GROUP, [{ type: 'image', data: { file, url: 'https://example.com/a.png' } }]);
  assert.equal(prepared[0].data.file.startsWith('base64://'), true);
  assert.equal('url' in prepared[0].data, false);
});

test('file 段保留绝对路径，并按文件名补 name', async () => {
  const h = await bridgeHarness();
  const { file } = writeOutbox(h, '报告.pdf', 'pdf');
  const { prepared } = await h.normalizeOutboundSegments(GROUP, [{ type: 'file', data: { file: 'outbox/报告.pdf' } }]);
  assert.equal(prepared[0].type, 'file');
  assert.equal(prepared[0].data.file, file);
  assert.equal(prepared[0].data.name, '报告.pdf');
});

test('file 段自带 name 时不覆盖', async () => {
  const h = await bridgeHarness();
  writeOutbox(h, 'a.bin', 'bin');
  const { prepared } = await h.normalizeOutboundSegments(GROUP, [{ type: 'file', data: { file: 'outbox/a.bin', name: '自定义.bin' } }]);
  assert.equal(prepared[0].data.name, '自定义.bin');
});

test('文件不存在时报可操作的错误', async () => {
  const h = await bridgeHarness();
  await assert.rejects(
    () => h.normalizeOutboundSegments(GROUP, [{ type: 'image', data: { file: 'outbox/missing.png' } }]),
    (error) => error.code === 'file_not_found' && /media_save/.test(error.message),
  );
});

test('工作区外的绝对路径被拒绝', async () => {
  const h = await bridgeHarness();
  const outside = path.join(h.workspaceFor(GROUP).root, '..', 'escape.txt');
  fs.writeFileSync(outside, 'x');
  try {
    await assert.rejects(
      () => h.normalizeOutboundSegments(GROUP, [{ type: 'file', data: { file: outside } }]),
      (error) => error.code === 'workspace_escape' && /media_save/.test(error.message),
    );
  } finally {
    fs.rmSync(outside, { force: true });
  }
});

test('语音临时文件尚未落盘时放行（由处理链校验）', async () => {
  const h = await bridgeHarness();
  const { prepared } = await h.normalizeOutboundSegments(GROUP, [{ type: 'voice', data: { file: 'outbox/not-yet.mp3' } }]);
  assert.equal(prepared[0].type, 'voice');
  assert.equal(prepared[0].data.file, 'outbox/not-yet.mp3');
});

test('段数超过 media.outbound.maxItems 时拒绝', async () => {
  const h = await bridgeHarness();
  const segments = Array.from({ length: 5 }, () => ({ type: 'text', data: { text: 'x' } }));
  await assert.rejects(() => h.normalizeOutboundSegments(GROUP, segments), /最多 4 段/);
});

test('base64:// 与 http(s) 原样透传，不读本地磁盘', async () => {
  const h = await bridgeHarness();
  const { prepared } = await h.normalizeOutboundSegments(GROUP, [{ type: 'image', data: { file: 'base64://AAAA' } }, { type: 'image', data: { file: 'https://example.com/a.png' } }]);
  assert.equal(prepared[0].data.file, 'base64://AAAA');
  assert.equal(prepared[1].data.file, 'https://example.com/a.png');
});
