// 收尾：给本回合一个终态，并声明读到哪一条。
import { presenceIntent } from './presence.mjs';
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export default {
  key: 'turn_finish',
  order: 130,
  summary: '给本回合一个终态，并声明读到哪一条。',
  ops: [
    {
      op: 'finish',
      label: '收尾',
      summary: '交代去向（说了/不说/稍后说）',
      requires: ['turnFinish'],
      paramRequires: { presence: ['inbox', 'presence'] },
      params: {
        presence: presenceIntent,
        terminal: z.enum(['replied', 'silent', 'deferred']).describe('回合终态'),
        readThroughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe('要把已读水位推进到哪一条（用快照返回的 readThroughSeq）'),
        until: z.string().optional().describe('deferred 的再唤醒条件：quiet:300s 或 after:5m'),
        onEvent: z.enum(['any', 'directed']).optional().describe('deferred 期间哪种事件会提前唤醒')
      },
      run: async ({ key, token, terminal, readThroughSeq, until, onEvent, presence }) => {
        try {
          const data = await agentApi('/api/turn/finish', {
            method: 'POST',
            body: JSON.stringify({ key, terminal, readThroughSeq, until, onEvent, presence }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `收尾失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
