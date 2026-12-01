// 黑话：查已确认的词条，或把陌生词提交给管理员筛选。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

export default {
  key: 'slang',
  order: 160,
  summary: '查群黑话，或提交新候选。',
  ops: [
    {
      op: 'slang_query',
      label: '查黑话',
      summary: '查已确认的黑话',
      requires: ['slangQuery'],
      params: {
        q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
      },
      run: async ({ key, token, q }) => {
        try {
          const params = new URLSearchParams({ key });
          if (q) params.set('q', q);
          const data = await agentApi(`/api/socialV2/slang/query?${params}`, { headers: { 'x-agent-token': token } });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'slang_submit',
      label: '提交候选',
      summary: '提交黑话候选给管理员',
      requires: ['slangSubmit'],
      params: {
        content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
        context: z.string().optional().describe('你是在什么语境/哪条消息里看到的')
      },
      run: async ({ key, token, content, context }) => {
        try {
          const data = await agentApi('/api/socialV2/slang/submit', {
            method: 'POST',
            body: JSON.stringify({ key, content, context: context || '' }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
