import assert from 'node:assert/strict';
import test from 'node:test';
import * as permissionModule from '../src/session/permission.mjs';
import {
  INHERIT_PERMISSION,
  normalizePermissionConfig,
  normalizeSessionPermission,
  permissionText,
  pickPanicPermission,
  pickPermission,
  resolvePermission,
} from '../src/session/permission.mjs';

test('权限就是执行体目录里的条目名，桥接没有自己的等级表与兜底条目', () => {
  assert.equal(INHERIT_PERMISSION, 'inherit');
  for (const name of ['DEFAULT_PERMISSION', 'PERMISSION_LEVELS', 'SESSION_PERMISSIONS', 'PERMISSION_LABEL', 'LEVEL_ALLOWS', 'LEVEL_ASKS', 'canPinLevel', 'presetForLevel']) {
    assert.equal(permissionModule[name], undefined, `${name} 不应再存在`);
  }
});

test('配置归一：默认与紧急关闭条目都是目录名，未配置就是空串', () => {
  assert.deepEqual(normalizePermissionConfig(null), { default: '', panic: '' });
  assert.deepEqual(normalizePermissionConfig({}), { default: '', panic: '' });
  assert.deepEqual(normalizePermissionConfig({ default: 'bad' }), { default: 'bad', panic: '' }, '目录外的名字由执行体解释，桥接不改写');
  assert.deepEqual(normalizePermissionConfig({ default: '  danger-full-access  ' }), { default: 'danger-full-access', panic: '' });
  assert.deepEqual(normalizePermissionConfig({ default: 'inherit', panic: 'inherit' }), { default: '', panic: '' }, '这两项都不接受继承值');
  assert.deepEqual(normalizePermissionConfig({ default: 'read-only', panic: 'workspace-write', allowFull: true, fullTtlMin: 10 }), { default: 'read-only', panic: 'workspace-write' });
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
  assert.equal(resolvePermission({ profile: {} }), '', '全局没配就不编造默认条目');
  assert.equal(resolvePermission(), '');
});

test('在目录里落位：命中就用，其次执行体默认条目，再退到第一项', () => {
  const catalog = ['read-only', 'workspace-write', 'danger-full-access'];
  assert.deepEqual(pickPermission(catalog, 'danger-full-access'), { name: 'danger-full-access', fellBack: false });
  assert.deepEqual(pickPermission(catalog, 'custom-name', { defaultPreset: 'workspace-write' }), { name: 'workspace-write', fellBack: true });
  assert.deepEqual(pickPermission(catalog, 'custom-name', { defaultPreset: 'missing' }), { name: 'read-only', fellBack: true });
  assert.deepEqual(pickPermission(['read-only'], 'custom-name'), { name: 'read-only', fellBack: true });
  assert.deepEqual(pickPermission(['read-only'], ''), { name: 'read-only', fellBack: false }, '没点名就不算回落');
  assert.deepEqual(pickPermission(['workspace-write'], 'read-only', { defaultPreset: 'workspace-write' }), { name: 'workspace-write', fellBack: true });
  assert.deepEqual(pickPermission([], 'read-only'), { name: '', fellBack: true }, '目录为空不下发，也不假装记住');
  assert.deepEqual(pickPermission([], ''), { name: '', fellBack: false });
});

test('紧急关闭条目：配置指定 → 执行体默认 → 第一项；目录为空返回空串', () => {
  const catalog = ['read-only', 'workspace-write', 'danger-full-access'];
  assert.equal(pickPanicPermission(catalog, { configured: 'read-only', defaultPreset: 'workspace-write' }), 'read-only');
  assert.equal(pickPanicPermission(catalog, { configured: 'missing', defaultPreset: 'workspace-write' }), 'workspace-write');
  assert.equal(pickPanicPermission(catalog, { defaultPreset: 'missing' }), 'read-only');
  assert.equal(pickPanicPermission(catalog, {}), 'read-only');
  assert.equal(pickPanicPermission([], { configured: 'read-only' }), '');
});

test('显示：目录给了不同的名字就写 value（name），否则只写条目名', () => {
  const labels = { 'workspace-write': '工作区写入', 'read-only': 'read-only' };
  assert.equal(permissionText('workspace-write', labels), 'workspace-write（工作区写入）');
  assert.equal(permissionText('read-only', labels), 'read-only');
  assert.equal(permissionText('danger-full-access', labels), 'danger-full-access');
  assert.equal(permissionText(''), '');
  assert.equal(permissionText(null), '');
});
