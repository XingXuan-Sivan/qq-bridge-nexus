// 本机轻量记忆：写入、查询、召回、删除。
//
// `memory_remove` 先查一次再删：模型手里通常只有内容没有 id，让它先调 query 太啰嗦。
import { z } from '../schema.mjs';
import { agentApi, serializeModelData } from '../execute.mjs';

const CATEGORIES = ['topic', 'thought', 'impression', 'rule'];

export default {
  key: 'memory',
  order: 150,
  summary: '本机轻量记忆：写入、查询、召回、删除。',
  ops: [
    {
      op: 'memory_recall',
      label: '主动回忆',
      summary: '按一句话检索长期记忆',
      requires: ['memory'],
      params: {
        query: z.string().describe('检索词：一句话描述你想回忆什么'),
        provider: z.string().optional().describe('只查某一个记忆源'),
        limit: z.number().int().min(1).max(5).optional().describe('最多返回几个记忆源的结果，默认 3，最大 5')
      },
      run: async ({ key, token, query, provider, limit }) => {
        try {
          const data = await agentApi('/api/memory/recall', {
            method: 'POST',
            body: JSON.stringify({ key, query, provider: provider || '', limit }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `主动回忆失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'memory_note',
      label: '记一句',
      summary: '记一句想长期记住的话',
      requires: ['memory'],
      params: {
        text: z.string().describe('要记住的一句话（≤500 字），写成陈述句'),
        tags: z.array(z.string()).optional().describe('可选标签，最多 8 个，每个 ≤24 字')
      },
      run: async ({ key, token, text, tags }) => {
        try {
          const data = await agentApi('/api/memory/note', {
            method: 'POST',
            body: JSON.stringify({ key, text, tags: tags || [] }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'memory_append',
      label: '记一条',
      summary: '记一条本机轻量记忆',
      requires: ['memory'],
      params: {
        category: z.enum(CATEGORIES).describe('记忆类别'),
        content: z.string().describe('记忆内容；impression 时是一句印象'),
        extra: z.record(z.string(), z.unknown()).optional().describe('附加信息')
      },
      run: async ({ key, token, category, content, extra }) => {
        try {
          const data = await agentApi('/api/memory/entries', {
            method: 'POST',
            body: JSON.stringify({ key, category, content, extra: extra || {} }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'memory_query',
      label: '看记忆',
      summary: '看当前会话的记忆',
      requires: ['memory'],
      params: {
        category: z.enum(CATEGORIES).optional().describe('只看某一类记忆')
      },
      run: async ({ key, token, category }) => {
        try {
          const query = new URLSearchParams({ key });
          if (category) query.set('category', category);
          const data = await agentApi(`/api/memory/entries?${query}`, { headers: { 'x-agent-token': token } });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'memory_remove',
      label: '删一条',
      summary: '删一条记忆',
      requires: ['memory'],
      params: {
        id: z.string().optional().describe('条目 id（推荐；memory（op=memory_query） 返回）'),
        content: z.string().optional().describe('没有 id 时：要删除的原文'),
        category: z.enum(CATEGORIES).optional().describe('限定类别'),
        target: z.string().optional().describe('没有 id 时：impression 要删除的群友名字')
      },
      run: async ({ key, token, id, content, category, target }) => {
        try {
          const listQuery = new URLSearchParams({ key });
          if (category) listQuery.set('category', category);
          const listed = await agentApi(`/api/memory/entries?${listQuery}`, { headers: { 'x-agent-token': token } });
          const entries = (Array.isArray(listed?.entries) ? listed.entries : []).filter((entry) => {
            if (id) return String(entry.id) === String(id);
            if (content) return String(entry.content ?? '') === String(content);
            if (target) return String(entry?.extra?.target ?? '') === String(target);
            return false;
          });
          if (!id && !content && !target) {
            return { content: [{ type: 'text', text: '缺少 id：请先 memory（op=memory_query） 确认要删除的条目' }], isError: true };
          }
          if (!entries.length) {
            const what = id ? `id=${id}` : content ? `「${content}」` : `target=${target}`;
            return { content: [{ type: 'text', text: `没有找到要删除的${category || '记忆'}：${what}` }], isError: true };
          }
          if (entries.length > 1) {
            const lines = entries.map((entry) => `· ${entry.id}：${String(entry.content ?? '').slice(0, 40)}`).join('\n');
            return { content: [{ type: 'text', text: `匹配到 ${entries.length} 条，请先 memory（op=memory_query） 取 id 再删：\n${lines}` }], isError: true };
          }
          const data = await agentApi('/api/memory/entries', {
            method: 'DELETE',
            body: JSON.stringify({ key, category, id: entries[0].id }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
        }
      }
    },
    {
      op: 'memory_clear',
      label: '清空',
      summary: '清空某类记忆',
      requires: ['memory'],
      params: {
        category: z.enum(CATEGORIES).optional().describe('要清空的类别，缺省清空全部')
      },
      run: async ({ key, token, category }) => {
        try {
          const data = await agentApi('/api/memory/entries/clear', {
            method: 'POST',
            body: JSON.stringify({ key, category: category || '' }),
            headers: { 'x-agent-token': token }
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
        }
      }
    }
  ]
};
