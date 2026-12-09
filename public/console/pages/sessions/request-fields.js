// 请求设置弹窗的字段规格。
//
// 单独成文件是为了能被测试直接引用：`renderFields` 在遇到不认识的字段类型时会抛错，
// 而弹窗只在这种异步路径里挂掉——页面不报错、弹窗也打不开。把规格放到这里，
// 测试就能用真实的表单组件渲染一遍，字段类型写错会当场失败。
//
// 字段类型必须是 components/form/form.js 里 FIELD_FACTORIES 的键（注意大小写：
// 复选清单是 `checkList`，不是 `checklist`）。

export const REQUEST_TARGET_OPTIONS = [
  { value: 'requester', label: '发起审批的会话', desc: '在哪个会话发起就通知哪一个；平台请求没有发起会话' },
  { value: 'owner', label: '所有者', desc: '始终通知' },
  { value: 'admins', label: '管理员', desc: '需要「审批」能力位，否则不投递' },
];

/**
 * @param {{notify?:boolean, targets?:string[], timeoutMin?:number, questionTimeoutMin?:number, previewMaxChars?:number}} settings
 * @returns {object[]} 交给 renderFields 的字段规格
 */
export function requestSettingsFields(settings = {}) {
  return [
    { type: 'switch', name: 'requestNotify', label: '发送审批信息', checked: settings.notify !== false, span: 2 },
    {
      type: 'checkList', name: 'requestTargets', label: '审批发送对象', columns: 1, span: 2,
      options: REQUEST_TARGET_OPTIONS, value: settings.targets ?? [],
      hint: '至少选一项：没人收到通知，审批只能等超时。',
    },
    { type: 'number', name: 'requestTimeoutMin', label: '审批超时', unit: '分钟', min: 1, max: 1440, value: settings.timeoutMin ?? 5, span: 2 },
    {
      type: 'number', name: 'questionTimeoutMin', label: '提问超时', unit: '分钟', min: 1, max: 1440,
      value: settings.questionTimeoutMin ?? 5, span: 2,
      hint: '到点没答完就当作没人回答，执行体收到空答案。',
    },
    {
      type: 'number', name: 'requestPreviewMaxChars', label: '参数预览上限', unit: '字', min: 80, max: 4000,
      value: settings.previewMaxChars ?? 600, span: 2,
      hint: '审批通知里工具参数最多展示多少字；只影响展示，不影响执行与审批结果。',
    },
  ];
}
