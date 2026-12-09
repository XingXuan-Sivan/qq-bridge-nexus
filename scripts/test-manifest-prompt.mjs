// 清单校验（v3）：文件指针、权限、prompt.blocks 三字段与 when 的一致性。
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

const base = (extra = {}) => ({
  id: 'demo',
  name: '演示插件',
  version: '1.0.0',
  apiVersion: 3,
  description: '',
  files: { main: 'index.mjs' },
  permissions: ['prompt:provide'],
  ...extra,
});

const check = (extra) => validateManifest(base(extra), 'demo', dir);
const errorsOf = (out) => out.errors.join('；');

test('合法声明：文件指针、标签、菜单、三字段注入块全部通过', () => {
  const out = check({
    tags: ['memory', 'soulkit'],
    files: { main: 'index.mjs', icon: 'icon.svg', detail: 'GUIDE.md', console: 'PANEL.html' },
    permissions: ['prompt:provide', 'console:page'],
    ui: { menus: [{ label: '演示面板', group: 'ext', order: 10, icon: '◈' }] },
    prompt: {
      blocks: [{ id: 'demo-note', label: '演示记忆', when: { profiles: ['wake', 'context'], reasons: [] } }],
    },
  });
  assert.equal(out.ok, true, errorsOf(out));
  assert.equal(out.manifest.prompt.blocks[0].id, 'demo-note');
  assert.equal(out.manifest.prompt.blocks[0].label, '演示记忆');
  assert.deepEqual(out.manifest.prompt.blocks[0].when.profiles, ['wake', 'context']);
});

test('缺主入口：装不起来', () => {
  const out = check({ files: {} });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /main/);
});

test('图标 / 详情 / 控制台文件不存在：拒绝', () => {
  const icon = check({ files: { main: 'index.mjs', icon: 'missing.svg' } });
  assert.equal(icon.ok, false);
  const detail = check({ files: { main: 'index.mjs', detail: 'missing.md' } });
  assert.equal(detail.ok, false);
  const consolePage = check({ files: { main: 'index.mjs', console: 'missing.html' } });
  assert.equal(consolePage.ok, false);
});

test('声明块却没申请 prompt:provide：装不起来', () => {
  const out = check({
    permissions: [],
    prompt: { blocks: [{ id: 'demo-note' }] },
  });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /prompt:provide/);
});

test('apiVersion 必须是 3', () => {
  const out = check({ apiVersion: 2 });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /apiVersion 必须是 3/);
});

test('块 id：小写、可带点，不能带下划线', () => {
  for (const id of ['Demo', 'demo_note', '-demo', '']) {
    const out = check({ prompt: { blocks: [{ id }] } });
    assert.equal(out.ok, false, id);
  }
  const nested = check({ prompt: { blocks: [{ id: 'demo.note' }] } });
  assert.equal(nested.ok, true, errorsOf(nested));
});

test('重复块 id：拒绝', () => {
  const out = check({
    prompt: { blocks: [{ id: 'demo-note' }, { id: 'demo-note' }] },
  });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /重复/);
});

test('when.profiles 只能是 wake/context/continuity 的非空子集', () => {
  for (const profiles of [[], ['bogus'], 'wake', [1]]) {
    const out = check({ prompt: { blocks: [{ id: 'demo-note', when: { profiles } }] } });
    assert.equal(out.ok, false, JSON.stringify(profiles));
  }
});

test('when.reasons 必须是字符串数组', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', when: { reasons: [1] } }] } });
  assert.equal(out.ok, false);
});

test('旧字段逐项报错：tag / into / priority / timing / maxChars', () => {
  for (const key of ['tag', 'into', 'priority', 'timing', 'maxChars']) {
    const out = check({ prompt: { blocks: [{ id: 'demo-note', [key]: 1 }] } });
    assert.equal(out.ok, false, key);
    assert.match(errorsOf(out), new RegExp(`${key} 已移除`));
  }
});

test('decorates / overrides / template 整组报错', () => {
  const dec = check({ prompt: { decorates: [] } });
  assert.equal(dec.ok, false);
  assert.match(errorsOf(dec), /decorates 已移除/);
  const ovr = check({ prompt: { overrides: [] } });
  assert.equal(ovr.ok, false);
  assert.match(errorsOf(ovr), /overrides 已移除/);
});

test('prompt 下多余键报错', () => {
  const out = check({ prompt: { blocks: [], slots: [] } });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /slots/);
});

test('模板路径不能跑出插件目录', () => {
  const out = check({ prompt: { blocks: [{ id: 'demo-note', template: '../escape.md' }] } });
  assert.equal(out.ok, false);
  assert.match(errorsOf(out), /template 已移除|跑出/);
});
