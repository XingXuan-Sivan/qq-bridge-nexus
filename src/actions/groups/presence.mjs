// 在场：声明「接下来一段时间想在场」。窗口由调度器持有，回合照常收尾，不占住调用。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

const requestFields = {
  purpose: z.enum(['reply', 'observe']).describe('reply=等对方接话；observe=保持关注'),
  actorId: z.string().min(1).max(160).optional().describe('只关注这个发言人，沿用消息里的用户标识'),
  replyTo: z.string().min(1).max(160).optional().describe('只关注对这条消息的直接回复，使用消息标识'),
  quietMs: z.number().int().min(0).max(600000).optional()
    .describe('从最后一条来信算起，安静够久才算等到；默认 10 秒'),
  windowMs: z.number().int().min(1000).max(3600000).optional()
    .describe('窗口最长活多久；observe 默认观察窗，reply 默认在场上限')
};

export const presenceIntent = z.object({
  ...requestFields,
  purpose: z.enum(['reply', 'observe', 'leave']).describe('等接话、旁听或结束本段')
}).optional().describe('收尾时交给调度器的在场意图，省略沿用当前策略');

export default {
  key: 'presence',
  order: 150,
  summary: '声明接下来一段时间想在场：核心替你等，有人接话就把你叫回来。',
  ops: [
    {
      op: 'request',
      label: '在场',
      summary: '等接话可指定 actorId 或 replyTo。立即返回，可收尾或继续任务。',
      requires: ['inbox', 'presence'],
      params: requestFields,
      run: async ({ key, token, purpose, actorId, replyTo, quietMs, windowMs }) => {
        try {
          const data = await agentApi('/api/presence/request', {
            method: 'POST',
            body: JSON.stringify({ key, purpose, actorId, replyTo, quietMs, windowMs }),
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
