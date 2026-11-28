// 控制台表单字段规格的渲染校验。
//
// `renderFields` 遇到不认识的字段类型会直接抛错；页面只在事件回调里调它，一旦抛错就
// 表现为「按钮点了没反应」——弹窗根本打不开，控制台也没有报错线索。这里用真实的表单
// 组件渲染审批设置弹窗的字段规格，把这类错误挡在回归里。
import assert from 'node:assert/strict';
import test from 'node:test';

import { renderFields } from '../public/console/components/form/form.js';
import { approvalSettingsFields } from '../public/console/pages/sessions/approval-fields.js';

const fakeHost = () => ({ innerHTML: '' });

test('审批设置：字段规格能被表单组件渲染，控件 id 与表单取值一致', () => {
  const host = fakeHost();
  const count = renderFields(host, approvalSettingsFields({ notify: false, targets: ['owner'], timeoutMin: 9 }), { columns: 1 });

  assert.equal(count, 3, '三个字段都要渲染出来，缺一个说明规格没被认识');
  assert.match(host.innerHTML, /id="approvalNotify"[^>]*aria-checked="false"/, '开关关掉时要画成关');
  assert.match(host.innerHTML, /class="field-checklist" id="approvalTargets"/, 'changing 复选清单类名会让取值路径失配');
  for (const value of ['requester', 'owner', 'admins']) {
    assert.match(host.innerHTML, new RegExp(`value="${value}"`), `发送对象缺 ${value}`);
  }
  assert.match(host.innerHTML, /value="owner"[^>]*checked/, '已选中的对象要勾上');
  assert.match(host.innerHTML, /id="approvalTimeoutMin"[^>]*value="9"/, '超时要回填成配置值');
  assert.match(host.innerHTML, /分钟/, '超时字段要带单位');
});

test('审批设置：默认值可直接渲染（配置段缺失时）', () => {
  const host = fakeHost();
  renderFields(host, approvalSettingsFields(), { columns: 1 });
  assert.match(host.innerHTML, /id="approvalTimeoutMin"[^>]*value="5"/, '默认 5 分钟');
  assert.match(host.innerHTML, /aria-checked="true"/, '默认打开推送');
});

test('表单组件对未知字段类型必须抛错（上面两条才有效）', () => {
  assert.throws(
    () => renderFields(fakeHost(), [{ type: 'checklist', name: 'x', label: 'X' }], { columns: 1 }),
    /未知字段类型 checklist/,
  );
});
