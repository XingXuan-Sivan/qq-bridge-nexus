// 工作区模型：清单形状、固定拒绝文案与三级回落。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_WORKSPACES, WORKSPACE_ID_RE, WORKSPACE_KINDS, defaultWorkspaces, normalizeWorkspace,
  resolveWorkspace, sharedRootOf, validateWorkspaces, workspaceTitleOf,
} from '../src/workspace/model.mjs';

const REPO = path.resolve('C:\\repo');
const existing = (target) => target === path.join(REPO, 'proj');
const isDirectory = (target) => existing(target);

function check(items, extra = {}) {
  return validateWorkspaces({ version: 1, default: 'main', items }, { repoRoot: REPO, exists: existing, isDirectory, ...extra });
}

test('形状：类型、id 规则与标题裁剪', () => {
  assert.deepEqual(WORKSPACE_KINDS, ['shared', 'project', 'custom']);
  assert.equal(WORKSPACE_ID_RE.test('main'), true);
  assert.equal(WORKSPACE_ID_RE.test('main-2'), true);
  assert.equal(WORKSPACE_ID_RE.test('Main'), false);
  assert.equal(WORKSPACE_ID_RE.test('-main'), false);
  assert.equal(WORKSPACE_ID_RE.test('a'.repeat(33)), false);
  assert.equal(workspaceTitleOf({ id: 'x' }), 'x');
  assert.equal(workspaceTitleOf({ id: 'x', title: '  多  余 空格 ' }), '多 余 空格');
  assert.equal(sharedRootOf(REPO, 'main'), path.join(REPO, 'workspaces', 'main'));
  assert.equal(normalizeWorkspace({ title: 'My Notes', kind: 'shared' }).id, 'my-notes');
  assert.equal(normalizeWorkspace({ title: '中文', kind: 'shared' }, { index: 2 }).id, 'ws-3');
  assert.equal(normalizeWorkspace({ kind: 'bogus', id: 'x' }).kind, '');
});

test('默认清单：main 与指回仓库的 repo 项目', () => {
  const list = defaultWorkspaces(REPO);
  assert.equal(list.version, 1);
  assert.equal(list.default, 'main');
  assert.deepEqual(list.items.map((item) => [item.id, item.kind]), [['main', 'shared'], ['repo', 'project']]);
  assert.equal(list.items[1].root, REPO);
});

test('校验：六类拒绝文案与一条超限', () => {
  const badId = check([{ id: 'Bad', kind: 'shared' }]);
  assert.equal(badId.ok, false);
  assert.equal(badId.errors[0].message, 'id 只能是小写字母、数字与连字符，且不超过 32 字');

  const dup = check([{ id: 'main', kind: 'shared' }, { id: 'main', kind: 'shared' }]);
  assert.equal(dup.errors[0].message, '工作区 id 重复：main');

  const sharedWithRoot = check([{ id: 'main', kind: 'shared', root: REPO }]);
  assert.equal(sharedWithRoot.errors[0].message, 'shared 工作区的根由桥接分配，不能填路径');

  const projectNoRoot = check([{ id: 'main', kind: 'shared' }, { id: 'p', kind: 'project' }], { });
  assert.equal(projectNoRoot.errors[0].message, 'project 工作区必须填绝对路径');

  const missing = check([{ id: 'main', kind: 'shared' }, { id: 'p', kind: 'custom', root: path.join(REPO, 'nope') }]);
  assert.equal(missing.errors[0].message, `目录不存在：${path.join(REPO, 'nope')}`);

  const badDefault = validateWorkspaces(
    { version: 1, default: 'ghost', items: [{ id: 'main', kind: 'shared' }] },
    { repoRoot: REPO, exists: existing, isDirectory },
  );
  assert.equal(badDefault.errors[0].message, '默认工作区「ghost」不存在');

  const tooMany = check(Array.from({ length: MAX_WORKSPACES + 1 }, (_, i) => ({ id: `w${i}`, kind: 'shared' })));
  assert.equal(tooMany.errors[0].message, `最多 ${MAX_WORKSPACES} 个工作区`);
});

test('校验通过：shared 不落 root，项目路径规范成绝对路径', () => {
  const result = validateWorkspaces(
    { version: 1, default: 'main', items: [{ id: 'main', kind: 'shared' }, { id: 'p', kind: 'project', root: path.join(REPO, 'proj') }] },
    { repoRoot: REPO, exists: existing, isDirectory },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.items[0], { id: 'main', title: 'main', kind: 'shared' });
  assert.equal(result.value.items[1].id, 'p');
  assert.equal(result.value.default, 'main');
});

function fakeStore(items, defaultId) {
  const map = new Map(items.map((item) => [item.id, item]));
  return {
    get: (id) => (map.has(id) ? { ...map.get(id) } : null),
    list: () => [...map.values()].map((item) => ({ ...item })),
    snapshot: () => ({ version: 1, default: defaultId, items: [...map.values()] }),
    rootOf: (id) => (map.has(id) ? path.join(REPO, 'workspaces', id) : null),
  };
}

test('解析：显式绑定优先，缺了才回落，回落要标记', () => {
  const store = fakeStore([
    { id: 'main', title: '桥接工作区', kind: 'shared' },
    { id: 'notes', title: '笔记', kind: 'shared' },
  ], 'notes');

  assert.deepEqual(resolveWorkspace({ profile: { workspace: { id: 'main' } }, platformDefault: 'notes', store }), {
    id: 'main', title: '桥接工作区', kind: 'shared', root: path.join(REPO, 'workspaces', 'main'), fellBack: false,
  });

  // 显式绑定查不到 → 平台默认
  const fellBack = resolveWorkspace({ profile: { workspace: { id: 'gone' } }, platformDefault: 'notes', store });
  assert.equal(fellBack.id, 'notes');
  assert.equal(fellBack.fellBack, true);

  // 平台默认也没有 → 清单首项
  const first = resolveWorkspace({ profile: { workspace: { id: 'gone' } }, platformDefault: 'missing', store });
  assert.equal(first.id, 'main');
  assert.equal(first.fellBack, true);

  // 未绑定 → 直接用平台默认，不算回落
  const plain = resolveWorkspace({ profile: null, platformDefault: 'notes', store });
  assert.equal(plain.id, 'notes');
  assert.equal(plain.fellBack, false);

  assert.equal(resolveWorkspace({ profile: null, platformDefault: 'x', store: fakeStore([], 'x') }), null);
});
