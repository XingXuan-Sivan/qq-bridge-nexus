// 发消息：文本、引用、@、媒体、表情包与拍一拍。
//
// `reactions` 是平台声明的反应种类：核心只知道「有多少种、叫什么」，不知道哪一种对应
// 平台上的什么动作——那句话由 `actions.reactions` 的标签拼出来。
import { presenceIntent } from './presence.mjs';
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

const RICH_TEXT = z.union([z.string(), z.number(), z.boolean()]);

const media = z.object({
  type: z.enum(['image', 'voice', 'video', 'file']),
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
        media: media.optional().describe('媒体段：type + path 或 url，可选 name；表情不走这里'),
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
    {
      op: 'send_voice',
      label: '发语音',
      summary: '发一条语音',
      requires: ['sendVoice'],
      enabled: (cfg) => cfg.voice?.enabled !== false,
      params: {
        voice: z.string().describe('语音名或资源 id'),
        label: z.string().optional().describe('显示的语音名；省略时用配置里的名字'),
        verify: z.boolean().optional().describe('发送前后做一次收件校验，默认开'),
        readback: z.boolean().optional().describe('检查是否被平台回读成音频段，默认关')
      },
      run: async ({ key, token, voice, label, verify, readback }) => {
        try {
          const data = await agentApi('/api/socialV2/send-voice', {
            method: 'POST',
            body: JSON.stringify({ key, voice, label: label || '', verify: verify !== false, readback: readback === true, token }),
            headers: { 'x-agent-token': token },
            timeoutMs: 300000
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'list_voices',
      label: '看语音库',
      summary: '列出可用语音',
      requires: ['sendVoice'],
      enabled: (cfg) => cfg.voice?.enabled !== false,
      params: {
        probe: z.boolean().optional().describe('顺手测一次平台语音能力，默认开')
      },
      run: async ({ key, token, probe }) => {
        try {
          const query = new URLSearchParams({ key });
          if (probe === false) query.set('probe', '0');
          const data = await agentApi(`/api/socialV2/voices?${query}`, { headers: { 'x-agent-token': token } });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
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
