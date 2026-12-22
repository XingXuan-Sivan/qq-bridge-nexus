// 提示词结构页的字段规格：全部走 renderFields，页面只提供宿主。
// 表格与预览输出是动态内容，用 custom 字段挂空壳，由 page.js 填。

export const PROMPT_BLOCK_FIELDS = {
  limits: [
    {
      name: 'pbTotalWarn',
      type: 'number', min: 1000, max: 100000, required: true,
      label: '总量告警阈值',
      unit: '字',
      hint: '超出时仅告警。范围 1000–100000 字。',
      value: 20000,
    },
    {
      name: 'pbPersonaInjectChars',
      type: 'number', min: 1000, max: 20000, required: true,
      label: '人格卡注入上限',
      unit: '字',
      hint: '系统和消息中的人格正文共用此上限，范围 1000–20000 字。',
      value: 8000,
    },
  ],
  folding: [
    {
      name: 'pbRefreshWakes',
      type: 'number', min: 1, max: 10000, required: true,
      label: '强制全文窗口',
      unit: '次',
      hint: '平台规则通过消息投递时，普通唤醒和独立续谈共同计数，到期后下一次补回全文。',
      value: 30,
    },
    {
      name: 'pbAutoFold',
      type: 'switch',
      label: '自动折叠',
      hint: '仅影响消息中的自动折叠节点。',
      checked: true,
    },
  ],
  table: [
    { name: 'pbTableHost', type: 'custom', span: 2, html: '<div id="pbTable" class="u-mt-8-grid"><span class="meta">加载中…</span></div>' },
  ],
  preview: [
    { name: 'pbPreviewKey', type: 'select', label: '会话', options: [], hint: '选一个真实会话；预览只读，不影响它的状态。' },
    {
      name: 'pbPreviewProfile',
      type: 'select',
      label: '提示词档案',
      options: [
        { value: 'wake', label: '唤醒（wake）' },
        { value: 'context', label: '前置上下文（context）' },
        { value: 'continuity', label: '独立续谈（continuity）' },
      ],
      value: 'wake',
    },
    {
      name: 'pbPreviewReason',
      type: 'select',
      label: '唤醒原因',
      options: [
        { value: 'atMention', label: '@ / 引用（atMention）' },
        { value: 'question', label: '被提问（question）' },
        { value: 'private', label: '私聊（private）' },
        { value: 'proactive', label: '主动开话题（proactive）' },
        { value: 'idle', label: '冷场试探（idle）' },
        { value: 'resume', label: '约定回看（resume）' },
        { value: 'followup', label: '回合收尾回看（followup）' },
        { value: 'timeout', label: '潜水到期（timeout）' },
        { value: 'memberJoin:member_start', label: '新人入群（memberJoin）' },
        { value: 'roleRefresh', label: '角色卡刷新（roleRefresh）' },
        { value: 'silenceEnded', label: '静默结束（silenceEnded）' },
        { value: 'scheduled', label: '定时任务（scheduled）' },
        { value: 'ownerRelay', label: '管理员托付（ownerRelay）' },
        { value: 'poke', label: '拍一拍（poke）' },
      ],
      value: 'atMention',
    },
    {
      type: 'action',
      id: 'pbPreviewActions',
      items: [{ id: 'pbPreviewGo', label: '生成预览', variant: 'primary', status: 'pbPreviewMsg' }],
    },
  ],
  previewOut: [
    { name: 'pbPreviewOut', type: 'custom', span: 2, html: '<div id="pbPreviewBody"><span class="meta">还没有预览。选好会话与原因后点「生成预览」。</span></div>' },
  ],
};
