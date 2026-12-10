// 在场：声明「接下来一段时间想在场」。窗口由调度器持有，回合照常收尾，不占住调用。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export default {
  key: 'presence',
  order: 150,
  summary: '声明接下来一段时间想在场：核心替你等，有人接话就把你叫回来。',
  ops: [
    {
      op: 'request',
      label: '在场',
      summary: '申请在场（立刻返回，不占住回合）：reply 等对方接话，observe 收尾前再听一段。',
      requires: ['inbox', 'presence'],
      params: {
        purpose: z.enum(['reply', 'observe']).describe('reply=等对方接话；observe=收尾前观察'),
        quietMs: z.number().int().min(0).max(600000).optional()
          .describe('从最后一条来信算起，安静够久才算等到；默认 10 秒'),
        windowMs: z.number().int().min(1000).max(3600000).optional()
          .describe('窗口最长活多久；observe 默认观察窗，reply 默认在场上限')
      },
      run: async ({ key, token, purpose, quietMs, windowMs }) => {
        try {
          const data = await agentApi('/api/presence/request', {
            method: 'POST',
            body: JSON.stringify({ key, purpose, quietMs, windowMs }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `申请在场失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'cancel',
      label: '取消在场',
      summary: '撤掉还没到期的在场窗口',
      requires: ['inbox', 'presence'],
      params: {
        reason: z.string().max(200).optional().describe('为什么取消（进日志）')
      },
      run: async ({ key, token, reason }) => {
        try {
          const data = await agentApi('/api/presence/cancel', {
            method: 'POST',
            body: JSON.stringify({ key, reason }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `取消在场失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
