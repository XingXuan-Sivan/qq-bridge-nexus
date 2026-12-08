// 提示词结构页的字段规格：全部走 renderFields，页面只提供宿主。
// 表格与预览输出是动态内容，用 custom 字段挂空壳，由 page.js 填。

export const PROMPT_BLOCK_FIELDS = {
  summary: [
    { name: 'pbSummary', type: 'custom', span: 2, html: '<div class="row" id="pbSummaryRow"><span class="meta">加载中…</span></div>' },
  ],
  globals: [
    {
      name: 'pbTotalWarn',
      type: 'number',
      label: '总量告警阈值',
      unit: '字',
      hint: '整段提示词超过它就写告警日志，不裁任何节点；0 = 不告警。',
      value: 20000,
    },
    {
      name: 'pbPersonaInjectChars',
      type: 'number',
      label: '人格卡注入上限',
      unit: '字',
      hint: '人格卡由 provider 在树外提供，这是唯一的注入长度上限；1000–20000。',
      value: 8000,
    },
    {
      name: 'pbRefreshWakes',
      type: 'number',
      label: '强制全文窗口',
      unit: '次唤醒',
      hint: '自动折叠的节点距上次全文超过这么多次唤醒后，下一次强制给全文。',
      value: 30,
    },
    {
      name: 'pbAutoFold',
      type: 'switch',
      label: '自动折叠',
      hint: '关闭后只影响标了「自动折叠」的节点；人格刷新等自定义投递仍按自己的判定。',
      checked: true,
    },
    { name: 'pbSaveMsg', type: 'custom', span: 2, html: '<div class="meta" id="pbSaveMsg" role="status"></div>' },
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
        { value: 'continuity', label: '段内续谈（continuity）' },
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
        { value: 'proactiveCheck', label: '主动检查（proactiveCheck）' },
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
