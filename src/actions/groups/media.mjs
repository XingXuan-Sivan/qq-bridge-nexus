import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

async function invoke({ key, token, ...args }) {
  try {
    const data = await agentApi('/api/inbox/media', {
      method: 'POST', timeoutMs: 125000, body: JSON.stringify({ ...args, key }), headers: { 'x-agent-token': token },
    });
    return { content: [{ type: 'text', text: serializeModelData(data) }], isError: !data.ok };
  } catch (error) {
    return { content: [{ type: 'text', text: String(error.message) }], isError: true };
  }
}

export default {
  key: 'media', order: 115, summary: '按当前会话的 mediaId 查看或取回附件原件。',
  ops: [
    { op: 'catalog', label: '可用媒体', summary: '按 mediaId 取回附件、处理或生成媒体', requires: ['inbox'], params: {},
      run: args => invoke({ ...args, op: 'catalog' }) },
    { op: 'library', label: '音频素材', summary: '查看可用音频', requires: ['inbox', 'sendVoice'], params: {},
      run: args => invoke({ ...args, op: 'library' }) },
    { op: 'generate', label: '生成媒体', summary: '生成资源并返回 id，发送另用 say', requires: ['inbox', 'say'],
      params: { generator: z.string().describe('catalog 中已授权的生成器'), text: z.string().min(1).max(4000) },
      run: args => invoke({ ...args, op: 'generate' }) },
    ...Object.entries({ process: '按配置处理原件', inspect: '查看附件属性', open: '打开原件的首段', read: '按字节分段读取原件', save: '将原件另存到工作区' })
    .map(([op, label]) => ({
      op, label, summary: label, requires: ['inbox'],
      params: {
        id: z.string().describe('消息中的 mediaId'),
        ...(op === 'process' ? {
          atMs: z.number().int().nonnegative().optional().describe('仅取视频指定毫秒处的画面，不能与区间同时使用'),
          startMs: z.number().int().nonnegative().optional().describe('视频区间起点（毫秒）'),
          endMs: z.number().int().positive().optional().describe('视频区间终点（毫秒）'),
        } : {}),
        ...(op === 'read' ? {
          offset: z.number().int().nonnegative().optional().describe('从上次结果给出的 next 继续'),
          limit: z.number().int().min(1).max(262144).optional(),
        } : {}),
      },
      run: args => invoke({ ...args, op }),
    })),
  ],
};
