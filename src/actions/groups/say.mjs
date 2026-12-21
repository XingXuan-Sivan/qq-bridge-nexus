// 发消息：文本、引用、@、媒体、表情包与拍一拍。
//
// `reactions` 是平台声明的反应种类：核心只知道「有多少种、叫什么」，不知道哪一种对应
// 平台上的什么动作——那句话由 `actions.reactions` 的标签拼出来。
import { presenceIntent } from './presence.mjs';
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

function receiptAction(op, label, summary) {
  return {
    op, label, summary, requires: ['say'],
    params: { handle: z.string().min(1).describe('本会话发送时返回的句柄') },
    async run({ key, token, handle }) {
      try {
        const data = await agentApi(`/api/outbox/${op}`, {
          method: 'POST', body: JSON.stringify({key, handle}), headers: { 'x-agent-token': token },
        });
        return { content: [{ type:'text', text:serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type:'text', text:`${label}失败，${error?.message ?? error}` }], isError:true };
      }
    },
  };
}

const media = z.object({
  id: z.string().optional().describe('当前会话的媒体引用'),
  as: z.enum(['image', 'voice', 'video', 'file']).optional(),
  type: z.enum(['image', 'voice', 'video', 'file']).optional(),
  path: z.string().optional().describe('本机文件路径（受工作区限制）'),
  url: z.string().optional().describe('http(s) 链接'),
  name: z.string().optional().describe('file/video 的显示名')
});

export default {
  key: 'say',
  order: 120,
  summary: '把要说的话发给会话：分条文本、引用、@、媒体。',
  ops: [
    {
      op: 'send',
      label: '发消息',
      summary: '发文本/媒体/引用/@，返回发送句柄',
      requires: ['say'],
      paramRequires: {
        finish: ['turnFinish'], readThroughSeq: ['turnFinish', 'inbox'],
        presence: ['turnFinish', 'inbox', 'presence'],
      },
      params: {
        finish: z.boolean().optional().describe('本轮最后一次发言可同时收尾。若返回 finished=false，已发内容不要重发'),
        readThroughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('同时收尾时确认已展示的连续水位'),
        presence: presenceIntent,
        messages: z.union([z.string(), z.array(z.string()).min(1)])
          .describe('要分条说的话：字符串=一条，数组=多条；每条要读起来完整'),
        replyTo: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数）'),
        mention: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 用户 id（群聊）；与 replyTo 二选一'),
        media: media.optional().describe('使用 id 和 as 发送资源，或指定 type 与工作区 path 或 url'),
        reactions: z.array(z.string()).max(3).optional().describe('顺手动作，形如 <种类>:<参数>；种类见本平台声明的反应')
      },
      run: async ({ key, token, messages, replyTo, mention, media, reactions, finish, readThroughSeq, presence }) => {
        if (!messages && !media && !reactions?.length) {
          const names = ['messages', 'media', 'reactions'];
          return { content: [{ type: 'text', text: `say 需要至少一种内容：${names.join('、')}` }], isError: true };
        }
        try {
          const data = await agentApi('/api/outbox/say', {
            method: 'POST',
            body: JSON.stringify({ key, messages, replyTo, mention, media, reactions, finish, readThroughSeq, presence }),
            headers: { 'x-agent-token': token },
            timeoutMs: 300000
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    receiptAction('status', '查回执', '查看本会话发送句柄的投递进度和平台回执'),
    receiptAction('retry', '续发', '仅对明确失败的句柄续发剩余步骤，未知结果请先核对'),
    {
      op: 'search_images',
      label: '搜网图',
      summary: '搜索网图',
      requires: ['webImage'],
      params: {
        query: z.string().describe('要搜索的话')
      },
      run: async ({ key, token, query }) => {
        try {
          const params = new URLSearchParams({ key, query });
          const data = await agentApi(`/api/socialV2/image-search?${params}`, { headers: { 'x-agent-token': token }, timeoutMs: 45000 });
          return { content: [{ type: 'text', text: data?.text ?? serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `搜图失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'preview_image',
      label: '看图',
      summary: '预览一张网图',
      requires: ['webImage'],
      params: {
        n: z.number().int().min(1).describe('第几张（1 起）')
      },
      run: async ({ key, token, n }) => {
        try {
          const params = new URLSearchParams({ key, n: String(n) });
          const data = await agentApi(`/api/socialV2/image-preview?${params}`, { headers: { 'x-agent-token': token }, timeoutMs: 45000 });
          const content = [];
          if (data?.text) content.push({ type: 'text', text: data.text });
          if (data?.image) content.push({ type: 'image', data: data.image.data, mimeType: data.image.mimeType });
          if (!content.length) content.push({ type: 'text', text: '没有可预览的图片' });
          return { content };
        } catch (error) {
          return { content: [{ type: 'text', text: `预览失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'send_web_image',
      label: '发网图',
      summary: '把网图发到会话里',
      requires: ['webImage'],
      params: {
        n: z.number().int().min(1).describe('第几张（1 起）')
      },
      run: async ({ key, token, n }) => {
        try {
          const data = await agentApi('/api/socialV2/image-send', {
            method: 'POST',
            body: JSON.stringify({ key, n }),
            headers: { 'x-agent-token': token },
            timeoutMs: 90000
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `发图失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
