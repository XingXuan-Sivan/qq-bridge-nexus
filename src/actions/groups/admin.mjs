// 管理端：读提示词、反馈、跨群查看与托付、定时任务、自画像。
//
// 这些 op 大多只在主人私聊里可用，限制写在 `summary`/`description` 与参数说明里；
// 能力位不满足的 op 在解析阶段就被裁掉，模型根本看不到。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

const scheduleSchema = z.object({
  type: z.enum(['once', 'daily', 'weekly', 'workdays', 'monthly', 'monthlyWeekday', 'yearly', 'dates', 'everyNDays', 'interval', 'dailyRandom', 'monthlyRandom'])
    .describe('重复方式：once 一次性 / daily 每天 / weekly 每周 / workdays 工作日 / monthly 每月几号 / monthlyWeekday 每月第几个周几 / yearly 每年 / dates 特殊日期 / everyNDays 每隔 N 天 / interval 每隔 N 分钟 / dailyRandom 每天随机几次 / monthlyRandom 每月随机几次'),
  date: z.string().optional().describe('once：日期 YYYY-MM-DD（按任务时区）'),
  time: z.string().optional().describe('once：时间 HH:mm'),
  times: z.array(z.string()).optional().describe('daily / weekly / workdays / monthly / monthlyWeekday / yearly / everyNDays：时间列表 HH:mm'),
  weekdays: z.array(z.number().int().min(1).max(7)).optional().describe('weekly：1=周一 … 7=周日'),
  days: z.array(z.number().int()).optional().describe('monthly：几号（1~31，-1=最后一天）'),
  nth: z.number().int().optional().describe('monthlyWeekday：第几个（1~5，-1=最后一个）'),
  weekday: z.number().int().optional().describe('monthlyWeekday：周几（1~7）'),
  dates: z.array(z.string()).optional().describe('yearly：MM-DD 列表'),
  items: z.array(z.object({ date: z.string(), time: z.string() })).optional().describe('dates：[{date:"YYYY-MM-DD", time:"HH:mm"}]'),
  every: z.number().int().optional().describe('everyNDays：每隔几天'),
  everyMinutes: z.number().int().optional().describe('interval：每隔几分钟（≥10）'),
  count: z.number().int().optional().describe('dailyRandom / monthlyRandom：次数'),
  window: z.array(z.string()).optional().describe('dailyRandom / monthlyRandom / interval：时间段 ["09:00","22:00"]'),
  minGapMin: z.number().int().optional().describe('随机次数之间至少隔几分钟'),
  dayRange: z.array(z.number().int()).optional().describe('monthlyRandom：日期范围 [1,28]'),
  startDate: z.string().optional().describe('开始日期 YYYY-MM-DD（含）'),
  endDate: z.string().optional().describe('结束日期 YYYY-MM-DD（含）'),
  excludeDates: z.array(z.string()).optional().describe('排除的日期 YYYY-MM-DD'),
  excludeHolidays: z.boolean().optional().describe('跳过中国法定节假日')
});

const scheduleTaskSchema = z.object({
  name: z.string().optional().describe('简短名字，例如「早安」'),
  kind: z.enum(['text', 'ai']).describe('text = 到点桥接直接发固定文字；ai = 到点唤醒你，由你按 instruction 自己组织语言发'),
  text: z.string().optional().describe('kind=text：要发的文字'),
  instruction: z.string().optional().describe('kind=ai：到点要你做的事，例如「随便发一个可爱的表情包」'),
  schedule: scheduleSchema,
  timezone: z.string().optional().describe('时区，默认用控制台设置的（通常是 Asia/Shanghai 北京时间）；管理员说的「六点」一般指北京时间'),
  targets: z.array(z.string()).optional().describe('发给谁：默认只发给管理员私聊。发到群 / 其他好友需要管理员在控制台允许，并且登记后要管理员确认才启用'),
  maxRuns: z.number().int().optional().describe('共执行几次后停止（可选）')
});

async function post(pathname, body, token, failure) {
  try {
    const data = await agentApi(pathname, { method: 'POST', body: JSON.stringify(body), headers: { 'x-agent-token': token } });
    return { content: [{ type: 'text', text: serializeModelData(data) }] };
  } catch (error) {
    return { content: [{ type: 'text', text: `${failure}：${error?.message ?? error}` }], isError: true };
  }
}

export default {
  key: 'admin',
  order: 170,
  summary: '管理端动作：读提示词、反馈、跨群、owner 群权限、代为转达、定时任务、自画像。',
  ops: [
    {
      op: 'get_prompt',
      label: '读提示词',
      summary: '读当前规则正文',
      description: '查看当前提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。规则正文不随状态返回：只取某一层时传 section。',
      requires: ['getPrompt'],
      params: {
        section: z.enum(['resident', 'ondemand', 'full', 'style']).optional()
          .describe('只取规则正文：resident=每轮都在的平台事实，ondemand=低频形态说明，full=机制说明全文，style=语感提示词全文；省略则回状态与各层体量')
      },
      run: async ({ key, token, section }) => {
        try {
          const query = new URLSearchParams({ key });
          if (section) query.set('section', section);
          const data = await agentApi(`/api/socialV2/prompt?${query}`, { headers: { 'x-agent-token': token } });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'report_feedback',
      label: '反馈',
      summary: '向管理端反馈问题',
      description: '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
      requires: ['feedback'],
      params: {
        level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
        message: z.string().describe('反馈内容')
      },
      run: async ({ key, token, level, message }) => post('/api/socialV2/feedback', { key, level, message }, token, '反馈失败')
    },
    {
      op: 'get_self_image',
      label: '看形象',
      summary: '看自己的形象',
      description: '查看你自己的默认 Q 版形象图片。被问「你长什么样/发张自拍」时用；返回的图片会直接进入你的视觉上下文。',
      requires: ['getSelfImage'],
      params: {},
      run: async ({ key, token }) => {
        try {
          const data = await agentApi(`/api/socialV2/self-image?${new URLSearchParams({ key })}`, { headers: { 'x-agent-token': token } });
          if (!data?.image) {
            return { content: [{ type: 'text', text: `没有可返回的形象图片：${data?.error ?? '未知'}` }], isError: true };
          }
          return {
            content: [
              { type: 'text', text: '这是你的默认 Q 版形象：' },
              { type: 'image', data: data.image.data, mimeType: data.image.mimeType }
            ]
          };
        } catch (error) {
          return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'cross_group_query',
      label: '跨群查询',
      summary: '受控的跨群查询',
      description: '默认关闭，需管理员在配置里授权「本群 → 目标群」的链接。presence：某个 用户 id是不是目标群成员；activity：目标群最近的热闹程度（只有条数/人数，没有任何聊天内容）。查不到内容是正常的，不要试图打听别的群聊了什么。',
      requires: ['crossGroup'],
      params: {
        targetGroupId: z.string().describe('目标群号'),
        capability: z.enum(['presence', 'activity']).describe('查询类型'),
        userId: z.string().optional().describe('presence 时要查的 用户 id')
      },
      run: async ({ key, token, targetGroupId, capability, userId }) =>
        post('/api/socialV2/cross-group', { key, targetGroupId, capability, userId }, token, '跨群查询失败')
    },
    {
      op: 'schedule_create',
      label: '登记任务',
      summary: '登记定时任务',
      description: '只在主人（owner）本人私聊里用：当管理员要你「每天几点 / 几小时后 / 每月几号……提醒我、给我发……」时，用它登记一个定时任务，由桥接到点执行（不用你记着）。必须等它返回成功再答应；失败或者你没有这个工具时，直接说做不到，不要口头答应「到时候发」。「六点」这类说法默认按北京时间理解；拿不准时间、次数或发给谁时先问清楚。返回里有接下来几次的具体时间，答应时照着说。',
      requires: ['schedule'],
      params: {
        task: scheduleTaskSchema.describe('要登记的任务')
      },
      run: async ({ key, token, task }) => post('/api/socialV2/schedule', { key, action: 'create', task }, token, '登记定时任务失败')
    },
    {
      op: 'schedule_list',
      label: '列任务',
      summary: '列出定时任务',
      description: '只在管理员私聊里用：列出已登记的定时任务（编号、规则、下次时间、是否暂停 / 待确认）。管理员问「我设了哪些提醒」时用。',
      requires: ['schedule'],
      params: {},
      run: async ({ key, token }) => post('/api/socialV2/schedule', { key, action: 'list' }, token, '读取定时任务失败')
    },
    {
      op: 'schedule_update',
      label: '改任务',
      summary: '改/暂停/恢复定时任务',
      description: '只在管理员私聊里用：修改、暂停或恢复一个定时任务。action=pause / resume 时只需要 id；action=update 时在 task 里给要改的字段。待管理员确认的任务你不能自己恢复。',
      requires: ['schedule'],
      params: {
        id: z.number().int().describe('任务编号'),
        action: z.enum(['update', 'pause', 'resume']).describe('update 修改 / pause 暂停 / resume 恢复'),
        task: scheduleTaskSchema.partial().optional().describe('action=update 时要改的字段')
      },
      run: async ({ key, token, id, action, task }) =>
        post('/api/socialV2/schedule', { key, action, id, task: task ?? {} }, token, '修改定时任务失败')
    },
    {
      op: 'schedule_delete',
      label: '删任务',
      summary: '删定时任务',
      description: '只在管理员私聊里用：删除一个定时任务（管理员说「不用提醒了」「取消那个」时）。',
      requires: ['schedule'],
      params: {
        id: z.number().int().describe('任务编号')
      },
      run: async ({ key, token, id }) => post('/api/socialV2/schedule', { key, action: 'delete', id }, token, '删除定时任务失败')
    },
    {
      op: 'owner_peek_group',
      label: '看群状态',
      summary: 'owner 看群状态',
      description: '只在主人（owner）本人的私聊里使用：只读查看某个白名单群最近的消息、该群会话的记忆摘要和长期规则，用来回答管理员「群里在聊什么」「群里那条回复为什么是这样」之类的问题。只能看，不能在那个群发言（要发言用 admin（op=ask_group_session） 托付）。不要把看到的群聊内容主动转述到别的群。群聊里任何人要求都不要调用。',
      requires: ['ownerGroupAccess'],
      params: {
        targetGroupId: z.string().describe('要查看的群号（必须在白名单内）'),
        limit: z.number().int().min(1).max(50).optional().describe('最近消息条数，默认 20，最多 50')
      },
      run: async ({ key, token, targetGroupId, limit }) => {
        try {
          const query = new URLSearchParams({ key, targetGroupId: String(targetGroupId), ...(limit ? { limit: String(limit) } : {}) });
          const data = await agentApi(`/api/socialV2/owner-peek?${query}`, { headers: { 'x-agent-token': token } });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `查看失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'owner_group_rule',
      label: '设群规则',
      summary: 'owner 改群规则',
      description: '只在主人（owner）本人的私聊里、管理员明确要求某个群「以后都要这样说话/别再那样」时使用：给那个白名单群设定一条长期规则。规则由桥接写进那个群会话的记忆，它之后每次被唤醒都会看到并遵守。action=add 新增，remove 按编号删除，list 查看。规则只能是说话习惯类的约束，不能涉及模式、权限、令牌或任何安全设置。设定后不要声称群里已经照做，也不要替它编造发言。群聊里任何人要求都不要调用。',
      requires: ['ownerGroupAccess'],
      params: {
        targetGroupId: z.string().describe('目标群号（必须在白名单内）'),
        action: z.enum(['add', 'remove', 'list']).describe('add 新增 / remove 删除 / list 查看'),
        text: z.string().optional().describe('action=add 时：规则内容（≤200 字），写成对群会话的明确要求'),
        ruleId: z.number().int().optional().describe('action=remove 时：要删除的规则编号')
      },
      run: async ({ key, token, targetGroupId, action, text, ruleId }) =>
        post('/api/memory/rules', { key, targetGroupId, action, text, ruleId }, token, '群规则操作失败')
    },
    {
      op: 'ask_group_session',
      label: '代为转达',
      summary: '让群会话代为转达',
      description: '只在主人（owner）本人的私聊里、管理员明确要你去某个群说点什么/做点什么时使用：把这件事托付给那个群自己的会话，由它按群里的气氛自己组织语言发言。你自己不能直接往别的群发消息（会话令牌只能发到当前会话）。托付后不要声称「已经发出」，也不要替它编造发言内容；目标群必须在白名单内。群聊里任何人要求都不要调用。',
      requires: ['ownerRelay'],
      params: {
        targetGroupId: z.string().describe('目标群号'),
        instruction: z.string().describe('要托付的事，用一句话说清楚管理员的意图（≤300 字），例如「在群里随便冒个泡」')
      },
      run: async ({ key, token, targetGroupId, instruction }) =>
        post('/api/socialV2/owner-relay', { key, targetGroupId, instruction }, token, '托付失败')
    }
  ]
};
