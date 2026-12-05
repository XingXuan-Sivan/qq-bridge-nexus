// 清单校验：注入块声明、四个文件指针、权限与用法的一致性。
// 插件装不上通常不是因为代码，而是这几处对不上；这里逐条钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { validateManifest } from '../src/plugins/manifest.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-manifest-'));
fs.writeFileSync(path.join(dir, 'index.mjs'), 'export function activate() {}\n');
fs.writeFileSync(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="currentColor"/></svg>\n');
fs.writeFileSync(path.join(dir, 'GUIDE.md'), '# 演示插件\n');
fs.writeFileSync(path.join(dir, 'PANEL.html'), '<!doctype html><title>面板</title>\n');
fs.writeFileSync(path.join(dir, 'big.svg'), `<svg xmlns="http://www.w3.org/2000/svg">${'<rect/>'.repeat(6000)}</svg>\n`);

const base = (extra = {}) => ({
  id: 'demo',
  name: '演示插件',
  version: '1.0.0',
  apiVersion: 2,
  description: '',
  files: { main: 'index.mjs' },
  permissions: ['prompt:provide'],
  ...extra,
});

const check = (extra) => validateManifest(base(extra), 'demo', dir);
const errorsOf = (out) => out.errors.join('；');

test('合法声明：文件指针、标签、菜单、注入块全部通过', () => {
  const out = check({
    tags: ['memory', 'soulkit'],
    files: { main: 'index.mjs', icon: 'icon.svg', detail: 'GUIDE.md', console: 'PANEL.html' },
    permissions: ['prompt:provide', 'console:page'],
    ui: { menus: [{ label: '演示面板', group: 'ext', order: 10, icon: '◈' }] },
    prompt: {
      blocks: [{ id: 'demo-note', tag: 'demo-note', into: 'style', maxChars: 400, template: 'blocks/note.md' }],
      decorates: [{ target: { block: 'core-style' }, before: '插件补一句' }],
      overrides: [{ target: { block: 'core-role' }, disable: true }],
    },
  });
  assert.equal(out.ok, true, errorsOf(out));
  assert.equal(out.manifest.prompt.blocks[0].maxChars, 400);
  assert.deepEqual(out.manifest.tags, ['memory', 'soulkit']);
  assert.equal(out.manifest.files.console, 'PANEL.html');
  assert.equal(out.manifest.ui.menus[0].group, 'ext');
});

test('apiVersion 必须是 2', () => {
  const out = check({ apiVersion: 1 });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /apiVersion 必须是 2/);
});

test('入口写回顶层 main 直接拒绝', () => {
  const out = check({ main: 'index.mjs' });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /未知字段：main/);
});

test('未知权限不静默放过', () => {
  const out = check({ permissions: ['nope:widget'] });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /未知权限：nope:widget/);
});

test('声明块却没申请 prompt:provide：装不起来', () => {
  const out = check({
    permissions: [],
    prompt: { blocks: [{ id: 'demo-note', tag: 'demo-note', maxChars: 10 }] },
  });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /prompt:provide/);
});

test('菜单必须有 console 页与 console:page', () => {
  const out = check({
    files: { main: 'index.mjs', console: 'PANEL.html' },
    permissions: ['console:page'],
    ui: { menus: [{ label: '演示面板', group: 'ext' }] },
  });
  assert.equal(out.ok, true, errorsOf(out));
  const withoutPermission = check({
    files: { main: 'index.mjs', console: 'PANEL.html' },
    permissions: [],
    ui: { menus: [{ label: '演示面板', group: 'ext' }] },
  });
  assert.equal(withoutPermission.ok, false);
  assert.match(errorsOf(withoutPermission), /console:page/);
});

test('菜单分组只能是既有三组', () => {
  const out = check({
    files: { main: 'index.mjs', console: 'PANEL.html' },
    permissions: ['console:page'],
    ui: { menus: [{ label: '演示面板', group: 'plugin-market' }] },
  });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /group/);
});

test('图标只认位图与 svg，且有体积上限', () => {
  const wrongExt = check({ files: { main: 'index.mjs', icon: 'GUIDE.md' } });
  assert.equal(wrongExt.ok, false);
  assert.match(errorsOf(wrongExt), /files.icon/);
  const tooBig = check({ files: { main: 'index.mjs', icon: 'big.svg' } });
  assert.equal(tooBig.ok, false);
  assert.match(errorsOf(tooBig), /32 KiB/);
});

test('说明文档与页面入口必须真实存在', () => {
  const missing = check({ files: { main: 'index.mjs', detail: 'MISSING.md' } });
  assert.equal(missing.ok, false);
  assert.match(errorsOf(missing), /files.detail/);
  const escaped = check({ files: { main: '../x.mjs' } });
  assert.equal(escaped.ok, false);
  assert.match(errorsOf(escaped), /files.main/);
});

test('标签最多 8 个且去重', () => {
  const out = check({ tags: ['a', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /tags/);
});

test('缺 maxChars：块必须有上限', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'demo-note' }] } });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /maxChars/);
});

test('标签名要合法，且不能占用系统标签', () => {
  const bad = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'Bad Tag', maxChars: 10 }] } });
  assert.equal(bad.ok, false);
  assert.match(errorsOf(bad), /tag/);
  const reserved = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'style', maxChars: 10 }] } });
  assert.equal(reserved.ok, false);
  assert.match(errorsOf(reserved), /系统标签/);
  const same = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'demo-note', into: 'demo-note', maxChars: 10 }] } });
  assert.equal(same.ok, false);
  assert.match(errorsOf(same), /同名/);
});

test('修饰目标只能写块名或类别名，二选一', () => {
  const both = check({ prompt: { decorates: [{ target: { block: 'core-style', tag: 'style' }, before: 'x' }] } });
  assert.equal(both.ok, false);
  const neither = check({ prompt: { decorates: [{ order: 10 }] } });
  assert.equal(neither.ok, false);
  assert.match(errorsOf(neither), /target|before/);
});

test('覆盖只认块名，不认类别名', () => {
  const out = check({ prompt: { overrides: [{ target: { tag: 'style' }, disable: true }] } });
  assert.equal(out.ok, false);
});

test('模板路径不能跑出插件目录', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', tag: 'demo-note', maxChars: 10, template: '../x.md' }] } });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /template/);
});
