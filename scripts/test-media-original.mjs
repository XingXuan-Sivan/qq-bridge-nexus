import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { bindMedia, accessOriginal, publicMedia } from '../src/media/resources.mjs';
import { createInbox } from '../src/inbox/index.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { qqMediaSeeds } from '../src/user-side/adapters/qq/media.mjs';
import { mediaRefFromSegment } from '../src/user-side/adapters/qq/media-ref.mjs';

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
  const saved = await accessOriginal(ref, { op: 'save', id }, deps);
  assert.equal(fs.readFileSync(path.join(dir, saved.path), 'utf8'), '12345');
  await assert.rejects(accessOriginal(ref, { op: 'save', id }, deps), { code: 'EEXIST' });
  inbox.revoke(key, '100');
  const reloaded = createInbox({ dir });
  assert.equal(reloaded.findMedia(key, id), null);
  assert.ok(!JSON.stringify(reloaded.listSince(key, 0)).includes(id));
});
