// 群成员：活跃度与群友档案，可读可记。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export default {
  key: 'get_member',
  order: 140,
  summary: '查看群成员活跃度与群友档案（可读可记）。',
  ops: [
    {
      op: 'get_active_members',
      label: '活跃成员',
      summary: '最近活跃成员',
      requires: ['getActiveMembers'],
      params: {
        limit: z.number().int().min(1).max(20).optional().describe('最多返回人数，默认 10，最大 20')
      },
      run: async ({ key, token, limit }) => {
        try {
          const query = new URLSearchParams({ key });
          if (limit !== undefined) query.set('limit', String(limit));
          const data = await agentApi(`/api/socialV2/active-members?${query}`, { headers: { 'x-agent-token': token } });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'get_person',
      label: '看档案',
      summary: '按 用户 id看某人档案',
      requires: ['personProfile'],
      params: {
        userId: z.string().describe('对方的 用户 id（消息里的 userId），不是名字')
      },
      run: async ({ key, token, userId }) => {
        try {
          const data = await agentApi('/api/socialV2/person', {
            method: 'POST',
            body: JSON.stringify({ key, userId }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `查询人物失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'note_person',
      label: '记一笔',
      summary: '按 用户 id记一条关于 TA 的事',
      requires: ['personProfile'],
      params: {
        userId: z.string().describe('对方的 用户 id'),
        content: z.string().describe('记忆内容，简短一句（≤120 字）'),
        source: z.enum(['witnessed', 'backread', 'hearsay', 'inferred']).optional().describe('来源：亲见/回看/转述/推测'),
        certainty: z.enum(['explicit', 'impression']).optional().describe('肯定程度：对方明说/你的印象'),
        share: z.boolean().optional().describe('是否申请跨群共享（需管理员批准）'),
        reportedBy: z.string().optional().describe('source=hearsay 时：是谁说的（用户 id）')
      },
      run: async ({ key, token, userId, content, source, certainty, share, reportedBy }) => {
        try {
          const data = await agentApi('/api/socialV2/person-note', {
            method: 'POST',
            body: JSON.stringify({ key, userId, content, source, certainty, share, reportedBy }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `记录失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
