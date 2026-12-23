// 控制台表单字段规格的渲染校验。
//
// `renderFields` 遇到不认识的字段类型会直接抛错；页面只在事件回调里调它，一旦抛错就
// 表现为「按钮点了没反应」——弹窗根本打不开，控制台也没有报错线索。这里用真实的表单
// 组件渲染「请求设置」弹窗的字段规格，把这类错误挡在回归里。
import assert from 'node:assert/strict';
import test from 'node:test';

import { renderFields } from '../public/console/components/form/form.js';
import { requestSettingsFields } from '../public/console/pages/sessions/request-fields.js';

const fakeHost = () => ({ innerHTML: '' });

test('请求设置：字段规格能被表单组件渲染，控件 id 与表单取值一致', () => {
  const host = fakeHost();
  const count = renderFields(host, requestSettingsFields({
    notify: false, targets: ['owner'], timeoutMin: 9, questionTimeoutMin: 12, previewMaxChars: 900,
  }), { columns: 1 });

  assert.equal(count, 5, '五个字段都要渲染出来，缺一个说明规格没被认识');
  assert.match(host.innerHTML, /id="requestNotify"[^>]*aria-checked="false"/, '开关关掉时要画成关');
  assert.match(host.innerHTML, /class="field-checklist" id="requestTargets"/, '换了复选清单类名会让取值路径失配');
  for (const value of ['requester', 'owner', 'admins']) {
    assert.match(host.innerHTML, new RegExp(`value="${value}"`), `发送对象缺 ${value}`);
  }
  assert.match(host.innerHTML, /value="owner"[^>]*checked/, '已选中的对象要勾上');
  assert.match(host.innerHTML, /id="requestTimeoutMin"[^>]*value="9"/, '审批超时要回填成配置值');
  assert.match(host.innerHTML, /id="questionTimeoutMin"[^>]*value="12"/, '提问超时要回填成配置值');
  assert.match(host.innerHTML, /id="requestPreviewMaxChars"[^>]*value="900"/, '参数预览上限要回填');
  assert.match(host.innerHTML, /分钟|字/, '字段要带单位');
});

test('请求设置：默认值可直接渲染（配置段缺失时）', () => {
  const host = fakeHost();
  renderFields(host, requestSettingsFields(), { columns: 1 });
  assert.match(host.innerHTML, /id="requestTimeoutMin"[^>]*value="5"/, '审批默认 5 分钟');
  assert.match(host.innerHTML, /id="questionTimeoutMin"[^>]*value="5"/, '提问默认 5 分钟');
  assert.match(host.innerHTML, /id="requestPreviewMaxChars"[^>]*value="600"/, '参数预览默认 600 字');
  assert.match(host.innerHTML, /aria-checked="true"/, '默认打开推送');
});

test('表单组件对未知字段类型必须抛错（上面两条才有效）', () => {
  assert.throws(
    () => renderFields(fakeHost(), [{ type: 'checklist', name: 'x', label: 'X' }], { columns: 1 }),
    /未知字段类型 checklist/,
  );
});

test('折叠表单分组使用标准面板，下一节不落入折叠内容', () => {
  const host = fakeHost();
  renderFields(host, [
    { type: 'section', card: true, collapsed: true, label: '冷场试探', hint: 'A < B' },
    { type: 'number', name: 'idle' },
    { type: 'section', card: true, collapsed: true, label: '主动开话题' },
    { type: 'number', name: 'topic' },
    { type: 'section', card: true, label: '节奏' },
    { type: 'number', name: 'pace' },
  ]);
  const groups = host.innerHTML.split('</details>');
  assert.equal(groups.length, 3);
  assert.match(groups[0], /^<details class="settings-group" data-default-open="closed"><summary>冷场试探<\/summary>/);
  assert.match(groups[0], /A &lt; B.*id="idle"/s);
  assert.match(groups[1], /^<details .*主动开话题.*id="topic"/s);
  assert.match(groups[2], /^<section class="card card--surface".*id="pace"/s);
});
