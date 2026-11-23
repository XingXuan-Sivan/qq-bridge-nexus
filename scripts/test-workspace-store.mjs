// 工作区清单存储：落盘、0600、损坏重建、增删改与默认值维护。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkspaceStore } from '../src/workspace/store.mjs';

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-store-'));
  fs.mkdirSync(path.join(dir, 'proj'), { recursive: true });
  return dir;
}

function openStore(repoRoot, logs = []) {
  return createWorkspaceStore({
    file: path.join(repoRoot, 'state', 'workspaces.json'),
    repoRoot,
    log: (msg) => logs.push(String(msg)),
  });
}

test('首次加载：写默认清单，文件 0600', () => {
  const repo = tempRepo();
  const store = openStore(repo);
  const snap = store.load();
  assert.equal(snap.default, 'main');
  assert.deepEqual(snap.items.map((item) => item.id), ['main', 'repo']);
  assert.equal(fs.existsSync(store.file), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  }
  assert.equal(store.rootOf('main'), path.join(repo, 'workspaces', 'main'));
  assert.equal(store.rootOf('repo'), repo);
  assert.equal(store.rootOf('ghost'), null);
});

test('已有清单：原样读回，不重写文件', () => {
  const repo = tempRepo();
  const store = openStore(repo);
  store.load();
  const before = fs.statSync(store.file).mtimeMs;
  const again = openStore(repo);
  assert.equal(again.load().default, 'main');
  assert.equal(fs.statSync(store.file).mtimeMs, before);
});

test('损坏文件：先备份成 .bak 再按默认值重建', () => {
  const repo = tempRepo();
  const logs = [];
  const store = openStore(repo, logs);
  fs.mkdirSync(path.dirname(store.file), { recursive: true });
  fs.writeFileSync(store.file, '{ 这不是 JSON', 'utf8');
  const snap = store.load();
  assert.equal(snap.default, 'main');
  const backups = fs.readdirSync(path.dirname(store.file)).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1, '应留一份备份');
  assert.match(logs.join('\n'), /不是合法 JSON/);
});

test('坏条目只跳过自己：其余条目与备份一起保留', () => {
  const repo = tempRepo();
  const store = openStore(repo);
  fs.mkdirSync(path.dirname(store.file), { recursive: true });
  fs.writeFileSync(store.file, JSON.stringify({
    version: 1,
    default: 'main',
    items: [
      { id: 'main', kind: 'shared' },
      { id: 'Bad Id', kind: 'shared' },
      { id: 'proj', kind: 'project', root: path.join(repo, 'proj') },
    ],
  }), 'utf8');
  const snap = store.load();
  assert.deepEqual(snap.items.map((item) => item.id), ['main', 'proj']);
  assert.equal(fs.readdirSync(path.dirname(store.file)).some((name) => name.endsWith('.bak')), true);
});

test('新增与修改：校验失败不落盘，成功即持久化', () => {
  const repo = tempRepo();
  const store = openStore(repo);
  store.load();

  const bad = store.upsert({ id: 'x', kind: 'project', root: path.join(repo, 'missing') });
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0].message, /目录不存在/);
  assert.equal(store.get('x'), null);

  const created = store.upsert({ id: 'notes', title: '笔记', kind: 'shared' });
  assert.equal(created.ok, true);
  assert.equal(store.rootOf('notes'), path.join(repo, 'workspaces', 'notes'));
  assert.equal(openStore(repo).load().items.some((item) => item.id === 'notes'), true);

  const renamed = store.upsert({ id: 'notes', title: '灵感', kind: 'shared' });
  assert.equal(renamed.ok, true);
  assert.equal(store.get('notes').title, '灵感');
  assert.equal(store.list().length, 3);
});

test('删除：拒绝删最后一个，删掉默认后自动改指首项', () => {
  const repo = tempRepo();
  const store = openStore(repo);
  store.load();
  assert.equal(store.setDefault('repo').ok, true);

  const removed = store.remove('repo');
  assert.equal(removed.ok, true);
  assert.equal(store.snapshot().default, 'main');
  assert.equal(store.get('repo'), null);

  const last = store.remove('main');
  assert.equal(last.ok, false);
  assert.equal(last.errors[0].message, '至少要有一个工作区');
  assert.equal(store.list().length, 1);
});

test('设为默认：不存在时拒绝，存在时持久化', () => {
  const repo = tempRepo();
  const store = openStore(repo);
  store.load();
  assert.equal(store.setDefault('ghost').ok, false);
  assert.equal(store.setDefault('repo').ok, true);
  assert.equal(openStore(repo).load().default, 'repo');
});
