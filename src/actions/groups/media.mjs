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
  key: 'media', order: 115, summary: '查看和取回附件、处理或生成媒体。inspect 和 process 任选当前会话附件 id、工作区 path、公开文件直链 url。分享页请先自行取得目标文件，不要拿附近的其他附件代替。用 open 和返回的图片 id 查看抽帧。',
  ops: [
    { op: 'catalog', label: '查询可用处理器、参数、大小上限及生成器', summary: '取回、处理或生成媒体。遇到分享页，自行获取目标文件后用 process 处理工作区 path 或文件直链 url', requires: ['inbox'], params: {},
      run: args => invoke({ ...args, op: 'catalog' }) },
    { op: 'library', label: '音频素材', summary: '查看可用音频', requires: ['inbox', 'sendVoice'], params: {},
      run: args => invoke({ ...args, op: 'library' }) },
    { op: 'generate', label: '生成媒体', summary: '生成资源并返回 id，发送另用 say', requires: ['inbox', 'say'],
      params: { generator: z.string().describe('catalog 中已授权的生成器'), text: z.string().min(1).max(4000) },
      run: args => invoke({ ...args, op: 'generate' }) },
    ...Object.entries({ process: '处理指定文件，可抽帧、转写或读取文本', inspect: '查文件信息，也可用 messageId 和 index 定位附件', open: '查看图片或打开原件首段', read: '按字节分段读取原件', save: '将原件另存到工作区' })
    .map(([op, label]) => ({
      op, label, summary: label, requires: ['inbox'],
      params: {
        ...(['process', 'inspect'].includes(op) ? {
          id: z.string().min(1).optional().describe('当前会话内的 mediaId 或处理结果 id'),
          path: z.string().min(1).optional().describe('已取得的工作区文件，优先传相对路径'),
          url: z.string().min(1).optional().describe('无需登录即可下载文件的公网 HTTP(S) 直链'),
          kind: z.string().min(1).optional().describe('仅 path 或 url 无法自动识别时指定 catalog 中的类型'),
        } : { id: z.string().describe('消息中的 mediaId') }),
        ...(op === 'inspect' ? {
          messageId: z.string().optional().describe('没有 id 时填写原消息编号'),
          index: z.number().int().positive().optional().describe('从 1 开始的原消息附件序号'),
        } : {}),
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
