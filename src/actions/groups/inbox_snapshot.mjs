// 看消息：本回合的入站事件、已读水位，以及「在回合里等一会儿」。
//
// 等待走的是同一条读取路径（`op=wait`），不是另开一个工具：对模型来说这是同一件事的
// 两个用法，分成两个工具只会让它在「看」和「等」之间选错。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export default {
  key: 'inbox_snapshot',
  order: 110,
  summary: '看本回合的消息快照：since 之后的事件、连续已读水位、是否被截断。',
  ops: [
    {
      op: 'snapshot',
      label: '看消息',
      summary: '读 since 之后的入站事件与已读水位',
      requires: ['inboxSnapshot'],
      params: {
        since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe('从哪个事件 seq 之后开始；省略时用会话游标'),
        limit: z.number().int().min(1).max(100).optional().describe('最多返回几条事件，默认 50')
      },
      run: async ({ key, token, since, limit }) => {
        try {
          const data = await agentApi('/api/inbox/snapshot', {
            method: 'POST',
            body: JSON.stringify({ key, since, limit }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `读取消息快照失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'wait',
      label: '等一会儿',
      summary: '在回合里等一会儿：有新消息就带回，等到超时也没消息就返回空',
      requires: ['inboxSnapshot'],
      params: {
        since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe('从哪个事件 seq 之后开始等；省略时用会话游标'),
        limit: z.number().int().min(1).max(100).optional().describe('最多带回几条事件，默认 50'),
        timeoutMs: z.number().int().nonnegative().optional()
          .describe('最多等多久（毫秒），上限由平台调度配置决定')
      },
      run: async ({ key, token, since, limit, timeoutMs }) => {
        try {
          const data = await agentApi('/api/inbox/snapshot', {
            method: 'POST',
            body: JSON.stringify({ key, since, limit, op: 'wait', timeoutMs }),
            headers: { 'x-agent-token': token },
            timeoutMs: Math.max(30000, Number(timeoutMs) || 0) + 15000
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `等待消息失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
