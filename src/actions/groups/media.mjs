import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

async function invoke({ key, token, ...args }) {
  try {
    const data = await agentApi('/api/inbox/media', {
      method: 'POST', body: JSON.stringify({ ...args, key }), headers: { 'x-agent-token': token },
    });
    return { content: [{ type: 'text', text: serializeModelData(data) }], isError: !data.ok };
  } catch (error) {
    return { content: [{ type: 'text', text: String(error.message) }], isError: true };
  }
}

export default {
  key: 'media', order: 115, summary: '按当前会话的 mediaId 查看或取回附件原件。',
  ops: Object.entries({ inspect: '查看附件属性', open: '打开原件的首段', read: '按字节分段读取原件', save: '将原件另存到工作区' })
    .map(([op, label]) => ({
      op, label, summary: label, requires: ['inbox'],
      params: {
        id: z.string().describe('消息中的 mediaId'),
        ...(op === 'read' ? {
          offset: z.number().int().nonnegative().optional().describe('从上次结果给出的 next 继续'),
          limit: z.number().int().min(1).max(262144).optional(),
        } : {}),
      },
      run: args => invoke({ ...args, op }),
    })),
};
