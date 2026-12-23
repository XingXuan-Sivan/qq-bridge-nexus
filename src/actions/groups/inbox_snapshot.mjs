// 看消息：本回合的入站事件与连续已读水位。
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
      requires: ['inbox'],
      paramRequires: { waitMs: ['presence', 'shortWait'] },
      params: {
        waitMs: z.number().int().min(0).max(5000).optional().describe('确实在等半句话时短等新消息，每轮一次，最多 5 秒'),
        onlyNew: z.boolean().optional().describe('只看尚未随提示或工具展示的增量，truncated 时继续读'),
        since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe('从哪个事件 seq 之后开始；省略时用会话游标'),
        limit: z.number().int().min(1).max(100).optional().describe('最多返回几条事件，默认 50')
      },
      run: async ({ key, token, since, limit, onlyNew, waitMs }) => {
        try {
          const data = await agentApi('/api/inbox/snapshot', {
            method: 'POST',
            body: JSON.stringify({ key, since, limit, onlyNew, waitMs }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `读取消息快照失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
