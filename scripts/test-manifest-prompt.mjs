// 注入块声明的校验：manifest 里的 prompt 段必须能被静态读出来，
// 否则「装之前就知道这个插件会动哪些块」就是空话。
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateManifest } from '../src/plugins/manifest.mjs';

const base = (extra = {}) => ({
  id: 'demo',
  name: '演示插件',
  version: '1.0.0',
  main: './index.mjs',
  apiVersion: 1,
  permissions: ['prompt:provide'],
  ...extra,
});

const check = (extra) => validateManifest(base(extra), 'demo');

test('合法声明：块、修饰、覆盖、模板路径都通过', () => {
  const out = check({
    prompt: {
      tagPolicy: 'allow-brackets',
      blocks: [{ id: 'demo-note', tag: 'style', maxChars: 400, template: 'blocks/note.md' }],
      decorates: [{ target: { block: 'core-style' }, before: '插件补一句' }],
      overrides: [{ target: { block: 'core-role' }, disable: true }],
    },
  });
  assert.equal(out.ok, true, out.errors.join('；'));
  assert.equal(out.manifest.prompt.blocks[0].maxChars, 400);
  assert.equal(out.manifest.prompt.tagPolicy, 'allow-brackets');
});

test('缺 maxChars：块必须有上限', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'style' }] } });
  assert.equal(out.ok, false);
  assert.match(out.errors.join('；'), /maxChars/);
});

test('类别必须是装配层认识的名字', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'nope', maxChars: 10 }] } });
  assert.equal(out.ok, false);
  assert.match(out.errors.join('；'), /tag/);
});

test('修饰目标只能写块名或类别名，二选一', () => {
  const both = check({ prompt: { decorates: [{ target: { block: 'core-style', tag: 'style' }, before: 'x' }] } });
  assert.equal(both.ok, false);
  const neither = check({ prompt: { decorates: [{ order: 10 }] } });  assert.equal(neither.ok, false);
  assert.match(neither.errors.join('；'), /target|before/);
});

test('覆盖只认块名，不认类别名', () => {
  const out = check({ prompt: { overrides: [{ target: { tag: 'style' }, disable: true }] } });
  assert.equal(out.ok, false);
});

test('声明了块却没申请 prompt:provide：装不起来', () => {
  const out = validateManifest({ ...base({ prompt: { blocks: [{ id: 'demo-note', tag: 'style', maxChars: 10 }] } }), permissions: [] }, 'demo');
  assert.equal(out.ok, false);
  assert.match(out.errors.join('；'), /prompt:provide/);
});

test('不认识的顶层字段直接拒绝，不静默丢弃', () => {
  const out = check({ proms: {} });
  assert.equal(out.ok, false);
  assert.match(out.errors.join('；'), /proms/);
});

test('tagPolicy 只认三个值', () => {
  const out = check({ prompt: { tagPolicy: 'whatever' } });
  assert.equal(out.ok, false);
});

test('模板路径不能跑出插件目录', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'style', maxChars: 10, template: '../x.md' }] } });
  assert.equal(out.ok, false);
  assert.match(out.errors.join('；'), /template/);
});
