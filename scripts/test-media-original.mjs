import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mediaResult } from '../src/actions/groups/media.mjs';
import { bindMedia, accessOriginal, publicMedia } from '../src/media/resources.mjs';
import { createInbox } from '../src/inbox/index.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { qqMediaSeeds } from '../src/user-side/adapters/qq/media.mjs';
import { mediaRefFromSegment } from '../src/user-side/adapters/qq/media-ref.mjs';
import { configureUserPlatformInbound, userPlatformMediaSeeds } from '../src/user-side/user-platform.mjs';
import { formatForwardResponse } from '../src/forward.js';

test('转发附件按会话平台解析，不会拿另一个平台的段去查 QQ', () => {
  const data = [{ message: [{ type: 'image', data: { file_id: 'x.jpg', src: 'https://example.org/file' } }] }];
  const read = platform => formatForwardResponse(data, { platform }).messages[0].media;
  const [image] = read('qq');
  assert.equal(image.ref.file, 'x.jpg');
  assert.equal(image.ref.url, 'https://example.org/file');
  assert.deepEqual(read('unregistered') ?? [], []);
});

test('媒体组件在取数时使用当前连接，重连后原组件仍能取文件和图片', async t => {
  let client;
  configureUserPlatformInbound(() => client);
  t.after(() => configureUserPlatformInbound(null));
  const { resolvers } = userPlatformMediaSeeds({ fetchBuffer: async () => assert.fail('意外联网') });
  const resolver = resolvers.find(r => r.platform === 'qq');
  client = { request: async (action, params) => {
    assert.equal(action, 'get_file');
    assert.equal(params.file_id, 'a');
    return { data: { base64: Buffer.from('file').toString('base64') } };
  } };
  const file = await resolver.resolve({ kind: 'file', ref: { fileId: 'a' } });
  assert.equal(file.bytes?.toString(), 'file');
  client = { getImage: async ({ file }) => {
    assert.equal(file, 'x.jpg');
    return { base64: Buffer.from('image').toString('base64') };
  } };
  const image = await resolver.resolve({ kind: 'image', ref: { file: 'x.jpg' } });
  assert.equal(image.bytes?.toString(), 'image');
});

test('重启后按会话找回同名附件，来源不随快照流出，保存不覆盖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = 'qq:group:12';
  const scope = { platform: 'qq', account: 'abc', conversation: key, messageId: '100' };
  const item = mediaRefFromSegment({ type: 'file', data: { name: 'test.pdf', file_id: 'a', url: 'https://example.org/private' } });
  const refs = bindMedia([item, item], scope);
  const id = refs[0].mediaId;
  assert.notEqual(id, refs[1].mediaId);
  const [quote] = bindMedia([{ ...item, quoted: { message: '100', index: 1 } }], { ...scope, messageId: '101' });
  assert.equal(quote.mediaId, id);
  assert.notEqual(id, bindMedia([item], { ...scope, account: 'b' })[0].mediaId);
  createInbox({ dir }).append(key, {
    actor: { id: 'x' }, body: refs.map(r => ({ type: 'file', ...publicMedia(r) })), sources: refs,
  });
  const inbox = createInbox({ dir });
  const view = JSON.stringify(inbox.listSince(key, 0));
  assert.ok(!view.includes('private') && view.includes(id));
  const ref = inbox.findMedia(key, id);
  const target = { messageId: '100', index: 2 };
  assert.equal(inbox.findMedia(key, '', target).mediaId, refs[1].mediaId);
  assert.equal(inbox.findMedia(key, '', { ...target, index: 0 }), null);
  assert.deepEqual(ref.ref, item.ref);
  assert.equal(inbox.findMedia('qq:group:13', id), null);
  let requests = 0;
  const registry = createMediaRegistry(qqMediaSeeds({
    getImage: () => assert.fail(),
    request: async (action, params) => {
      assert.equal(action, 'get_file');
      assert.equal(params.file_id, 'a');
      requests++;
      return { data: { url: 'https://example.org/new' } };
    },
    fetchBuffer: async url => ({ buffer: Buffer.from(url.endsWith('/new') ? '12345' : 'invalid') }),
  }));
  const deps = { registry, key, workspace: () => dir };
  assert.equal((await accessOriginal(ref, { op: 'inspect', id }, deps)).name, 'test.pdf');
  assert.equal((await accessOriginal(ref, { op: 'open', id }, { ...deps, key: 'other' })).ok, false);
  assert.equal(requests, 0);
  const result = await accessOriginal(ref, { op: 'read', id, offset: 1, limit: 2 }, deps);
  assert.equal(result.data, Buffer.from('23').toString('base64'));
  assert.equal(result.next, 3);
  const { content } = mediaResult(result);
  assert.equal(content[1].resource.blob, result.data);
  assert.ok(!content[0].text.includes(result.data));
  const saved = await accessOriginal(ref, { op: 'save', id }, deps);
  assert.equal(fs.readFileSync(path.join(dir, saved.path), 'utf8'), '12345');
  await assert.rejects(accessOriginal(ref, { op: 'save', id }, deps), { code: 'EEXIST' });
  inbox.revoke(key, '100');
  const reloaded = createInbox({ dir });
  assert.equal(reloaded.findMedia(key, id), null);
  assert.equal(reloaded.findMedia(key, '', target), null);
  assert.ok(!JSON.stringify(reloaded.listSince(key, 0)).includes(id));
});

test('按需打开图片返回原生内容块，禁用收图时交付二进制资源', async () => {
  const id = 'm_012345678901abcd';
  const payload = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex');
  const ref = { mediaId: id, kind: 'image', payload, scope: { conversation: 'one' } };
  const defaults = { budget: { maxBytes: 65536, maxPixels: 10000 } };
  const open = async imageInput => mediaResult(await accessOriginal(ref, { id, op: 'open' }, { key: 'one', config: { defaults }, imageInput }));
  const { content } = await open(true);
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].mimeType, 'image/gif');
  assert.equal(content[1].data, payload.toString('base64'));
  assert.equal((await open(false)).content[1].type, 'resource');
});
