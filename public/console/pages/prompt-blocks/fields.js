// 注入块页的字段规格：全部走 renderFields，页面只提供宿主。
// 表格与预览输出是动态内容，用 custom 字段挂一个空壳，由 page.js 填。

export const PROMPT_BLOCK_FIELDS = {
  summary: [
    { name: 'pbSummary', type: 'custom', span: 2, html: '<div class="row" id="pbSummaryRow"><span class="meta">加载中…</span></div>' },
  ],
  limits: [
    {
      name: 'pbTotalLimit',
      type: 'number',
      label: '总量告警阈值',
      unit: '字',
      hint: '整段唤醒提示词超过它就写一条告警日志（同一会话每小时最多一条），不裁任何块；0 = 不告警。',
      value: 0,
    },
    {
      name: 'pbBlockLimit',
      type: 'number',
      label: '单块默认上限',
      unit: '字',
      hint: '只对「没有单独配过上限」的内置块生效；0 = 不限。',
      value: 0,
    },
    { name: 'pbSaveMsg', type: 'custom', span: 2, html: '<div class="meta" id="pbSaveMsg" role="status"></div>' },
  ],
  delivery: [
    {
      name: 'pbDeliveryPlatform',
      type: 'select',
      label: '平台机制说明投递',
      options: [
        { value: 'auto', label: '按会话复用（auto）' },
        { value: 'full', label: '每轮全量（full）' },
      ],
      value: 'auto',
      hint: 'auto：第一次给全文，之后每次唤醒只给一行引用与取用方式；full：每轮都给全文，不再复用。',
    },
    {
      name: 'pbDeliveryBehavior',
      type: 'select',
      label: '行为提示词注入',
      options: [
        { value: 'auto', label: '按会话复用（auto）' },
        { value: 'full', label: '每轮全量（full）' },
        { value: 'off', label: '不注入（off）' },
      ],
      value: 'auto',
      hint: '与平台机制说明同一套复用规则；off 后行为约束完全不出现在提示词里。',
    },
    {
      name: 'pbDeliveryRefreshWakes',
      type: 'number',
      label: '强刷窗口（唤醒次数）',
      unit: '次',
      hint: '距上次全文投递超过这么多次唤醒，下一次强制给全文。',
      value: 30,
    },
    {
      name: 'pbDeliveryRefreshHours',
      type: 'number',
      label: '强刷窗口（小时）',
      unit: '小时',
      hint: '距上次全文投递超过这么多小时，下一次强制给全文；两个窗口谁先到算谁。',
      value: 12,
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
