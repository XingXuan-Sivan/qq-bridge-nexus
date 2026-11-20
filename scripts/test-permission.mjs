import assert from 'node:assert/strict';
import test from 'node:test';
import * as permissionModule from '../src/session/permission.mjs';
import {
  DEFAULT_PERMISSION,
  INHERIT_PERMISSION,
  normalizePermissionConfig,
  normalizeSessionPermission,
  permissionText,
  pickPermission,
  resolvePermission,
} from '../src/session/permission.mjs';

test('权限就是执行体目录里的条目名，桥接没有自己的等级表', () => {
  assert.equal(INHERIT_PERMISSION, 'inherit');
  assert.equal(DEFAULT_PERMISSION, 'workspace-write');
  for (const name of ['PERMISSION_LEVELS', 'SESSION_PERMISSIONS', 'PERMISSION_LABEL', 'LEVEL_ALLOWS', 'LEVEL_ASKS', 'canPinLevel', 'presetForLevel']) {
    assert.equal(permissionModule[name], undefined, `${name} 不应再存在`);
  }
});

test('配置归一：默认 workspace-write，任意条目名原样保留', () => {
  assert.deepEqual(normalizePermissionConfig(null), { default: 'workspace-write' });
  assert.deepEqual(normalizePermissionConfig({ default: 'bad' }), { default: 'bad' }, '目录外的名字由执行体解释，桥接不改写');
  assert.deepEqual(normalizePermissionConfig({ default: '  danger-full-access  ' }), { default: 'danger-full-access' });
  assert.deepEqual(normalizePermissionConfig({ default: 'inherit' }), { default: 'workspace-write' }, '全局默认不接受继承值');
  // 旧字段不再有任何语义。
  assert.deepEqual(normalizePermissionConfig({ default: 'read-only', allowFull: true, fullTtlMin: 10 }), { default: 'read-only' });
});

test('会话级值：非法回落 inherit', () => {
  assert.equal(normalizeSessionPermission('danger-full-access'), 'danger-full-access');
  assert.equal(normalizeSessionPermission(' read-only '), 'read-only');
  assert.equal(normalizeSessionPermission('inherit'), 'inherit');
  assert.equal(normalizeSessionPermission(''), 'inherit');
  assert.equal(normalizeSessionPermission(null), 'inherit');
});

test('解析：会话自己的条目优先，inherit 跟随全局默认', () => {
  assert.equal(resolvePermission({ profile: { permission: 'read-only' }, global: { default: 'danger-full-access' } }), 'read-only');
  assert.equal(resolvePermission({ profile: { permission: 'inherit' }, global: { default: 'danger-full-access' } }), 'danger-full-access');
  assert.equal(resolvePermission({ profile: null, global: { default: 'danger-full-access' } }), 'danger-full-access');
  assert.equal(resolvePermission({ profile: {} }), 'workspace-write');
  assert.equal(resolvePermission(), 'workspace-write');
});

test('在目录里落位：命中就用，其次 workspace-write，最后退到第一项', () => {
  const catalog = ['read-only', 'workspace-write', 'danger-full-access'];
  assert.deepEqual(pickPermission(catalog, 'danger-full-access'), { name: 'danger-full-access', fellBack: false });
  assert.deepEqual(pickPermission(catalog, 'custom-name'), { name: 'workspace-write', fellBack: true });
  assert.deepEqual(pickPermission(['read-only'], 'custom-name'), { name: 'read-only', fellBack: true });
  assert.deepEqual(pickPermission(['read-only'], ''), { name: 'read-only', fellBack: true });
  assert.deepEqual(pickPermission([], 'read-only'), { name: 'read-only', fellBack: true }, '空目录仍记住要的名字，但标注已回落');
  assert.deepEqual(pickPermission([], ''), { name: 'workspace-write', fellBack: false });
});

test('显示名取执行体目录给的 name，未知条目原样返回', () => {
  const labels = { 'workspace-write': '工作区写入' };
  assert.equal(permissionText('workspace-write', labels), '工作区写入');
  assert.equal(permissionText('read-only', labels), 'read-only');
  assert.equal(permissionText(''), '');
  assert.equal(permissionText(null), '');
});
