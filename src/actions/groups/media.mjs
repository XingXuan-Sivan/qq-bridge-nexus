import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export function mediaResult(result) {
  const { data, ...meta } = result;
  const content = [{ type: 'text', text: serializeModelData(meta) }];
  if (data && result.encoding === 'image') {
    content.push({ type: 'image', data, mimeType: result.mime });
  } else if (data && result.encoding === 'base64') {
    content.push({ type: 'resource', resource: {
      uri: 'nexus-media://attachment/' + encodeURIComponent(result.mediaId) + '?offset=' + result.offset,
      mimeType: result.mime || 'application/octet-stream', blob: data,
    } });
  }
  return { content, isError: !result.ok };
}

async function invoke({ key, token, ...args }) {
  try {
    const data = await agentApi('/api/inbox/media', {
      method: 'POST', timeoutMs: 125000, body: JSON.stringify({ ...args, key }), headers: { 'x-agent-token': token },
    });
    return mediaResult(data);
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
    ...Object.entries({ process: '按配置处理原件', inspect: '按 id 或 messageId 和 index 查附件', open: '查看图片或打开原件首段', read: '按字节分段读取原件', save: '将原件另存到工作区' })
    .map(([op, label]) => ({
      op, label, summary: label, requires: ['inbox'],
      params: {
        ...(op === 'inspect' ? {
          id: z.string().optional().describe('消息中的 mediaId'),
          messageId: z.string().optional().describe('没有 id 时填写原消息编号'),
          index: z.number().int().positive().optional().describe('从 1 开始的原消息附件序号'),
        } : { id: z.string().describe('消息中的 mediaId') }),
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
