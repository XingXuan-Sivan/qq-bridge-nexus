// 审批设置弹窗的字段规格。
//
// 单独成文件是为了能被测试直接引用：`renderFields` 在遇到不认识的字段类型时会抛错，
// 而弹窗只在这种异步路径里挂掉——页面不报错、弹窗也打不开。把规格放到这里，
// 测试就能用真实的表单组件渲染一遍，字段类型写错会当场失败。
//
// 字段类型必须是 components/form/form.js 里 FIELD_FACTORIES 的键（注意大小写：
// 复选清单是 `checkList`，不是 `checklist`）。

export const APPROVAL_TARGET_OPTIONS = [
  { value: 'requester', label: '发起审批的会话', desc: '在哪个会话发起就通知哪一个；平台请求没有发起会话' },
  { value: 'owner', label: '所有者', desc: '始终通知' },
  { value: 'admins', label: '管理员', desc: '需要「审批」能力位，否则不投递' },
];

/**
 * @param {{notify?:boolean, targets?:string[], timeoutMin?:number}} settings
 * @returns {object[]} 交给 renderFields 的字段规格
 */
export function approvalSettingsFields(settings = {}) {
  return [
    { type: 'switch', name: 'approvalNotify', label: '发送审批信息', checked: settings.notify !== false, span: 2 },
    {
      type: 'checkList', name: 'approvalTargets', label: '审批发送对象', columns: 1, span: 2,
      options: APPROVAL_TARGET_OPTIONS, value: settings.targets ?? [],
      hint: '至少选一项：没人收到通知，审批只能等超时。',
    },
    { type: 'number', name: 'approvalTimeoutMin', label: '审批超时', unit: '分钟', min: 1, max: 1440, value: settings.timeoutMin ?? 5, span: 2 },
  ];
}
