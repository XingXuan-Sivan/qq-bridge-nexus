// 平台能力位自检：缺必备位、旧名字。判定是纯函数，读的也是真的 platform.yml。
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';

import { capabilityIssues, readPlatformActions } from '../src/platforms/index.mjs';

const ROOT = path.join(import.meta.dirname, '..', 'profiles', 'platforms');
const actionsOf = (id) => readPlatformActions({ root: ROOT, id });

test('内置 qq 声明了 inbox，没有诊断', () => {
  assert.deepEqual(capabilityIssues(actionsOf('qq')), []);
});

test('缺必备能力位 inbox 时点名，不抛错', () => {
  const issues = capabilityIssues({ flags: new Set(['say']) });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /缺少必备能力位 inbox（收消息）/);
});

test('旧名字 inboxSnapshot 被点名改名为 inbox', () => {
  const issues = capabilityIssues({ flags: new Set(['inboxSnapshot']) });
  assert.ok(issues.some((line) => /inboxSnapshot 已改名为 inbox/.test(line)));
  assert.ok(issues.some((line) => /缺少必备能力位 inbox/.test(line)));
});

test('没有声明时不会崩，按缺位处理', () => {
  assert.equal(capabilityIssues().length, 1);
  assert.equal(capabilityIssues({ flags: new Set() }).length, 1);
});
