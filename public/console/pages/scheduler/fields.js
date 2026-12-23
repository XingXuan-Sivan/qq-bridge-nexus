import { timeFieldHtml } from '../../components/time/time.js';

export const SCHED_LIMIT_FIELDS = [
  ['maxTasks', '同时任务上限', '个'], ['perTaskPerDay', '单任务每天最多', '次'], ['totalPerDay', '全部每天最多', '条'],
  ['perGroupPerDay', '每个群每天最多', '条'], ['maxTargets', '单任务最多对象', '个'], ['minIntervalMin', '两次最小间隔', '分钟'],
  ['missedGraceMin', '错过多久内补发', '分钟'], ['jitterMin', '固定时间随机偏移', '± 分钟'], ['maxTextChars', '文字最长', '字'], ['maxInstructionChars', 'AI 说明最长', '字'],
];

export const SCHED_SECTIONS = [
  {
    title: '任务与登记权限', description: 'AI 只能在管理员私聊中登记任务。',
    fields: [
      { name: 'schedEnabled', type: 'switch', span: 2, label: '启用定时任务' },
      { name: 'schedAllowAiPrivate', type: 'switch', label: '允许 AI 登记任务' },
      { name: 'schedAllowAiGroup', type: 'switch', label: '允许发往群或其他好友', hint: '登记后暂停，确认后生效。' },
    ],
  },
  {
    title: '安全限制',
    fields: SCHED_LIMIT_FIELDS.map(([key, label, unit]) => ({
      name: 'schedLim_' + key, type: 'number', required: true, label, unit,
    })),
  },
  {
    title: '定时任务免打扰', columns: 1,
    description: '只拦定时任务发往群的消息，按默认时区计算。',
    fields: [
      { name: 'schedQuietEnabled', type: 'switch', label: '启用免打扰' },
      { name: 'schedQuietRange', type: 'custom', label: '免打扰时间段',
        html: '<div class="field-inline">'
          + timeFieldHtml({ id: 'schedQuietStart', label: '免打扰开始时间' })
          + '<span class="field-unit">～</span>'
          + timeFieldHtml({ id: 'schedQuietEnd', label: '免打扰结束时间' }) + '</div>' },
    ],
  },
];
