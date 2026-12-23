import { z } from './schema.mjs';
import { pluginToolName, toolSpecs } from './project.mjs';

// 发现仅给出参数并集。执行时重新读取当前注册表，严格按所选 op 校验。
export function pluginCatalog(resolved) {
  return toolSpecs(resolved).filter((spec) => spec.source === 'plugin').map(({ name, description, ops }) => {
    const fields = new Map();
    for (const { params } of ops) {
      for (const [key, schema] of Object.entries(params)) {
        if (!fields.has(key)) fields.set(key, new Set());
        fields.get(key).add(schema);
      }
    }
    const params = Object.fromEntries([...fields].map(([key, schemas]) => {
      const choices = [...schemas];
      return [key, (choices.length === 1 ? choices[0] : z.union(choices)).optional()];
    }));
    const op = z.enum(ops.map((item) => item.op)).describe(ops.map((item) =>
      `${item.op}：${item.description || item.summary || item.label} 必填[${item.required.join(', ')}]`).join('\n'));
    const parameters = z.toJSONSchema(z.strictObject({ op, ...params }), { io: 'input', target: 'draft-7' });
    delete parameters.$schema;
    return { name, description, parameters };
  });
}

const resultSchema = z.strictObject({
  content: z.array(z.strictObject({ type: z.literal('text'), text: z.string() })).min(1),
  isError: z.boolean().optional(),
});

export async function dispatchPluginAction(resolved, name, input, invocation) {
  const { sessionKey, callId, signal } = invocation ?? {};
  if (!sessionKey || !callId || !(signal instanceof AbortSignal)) throw new Error('缺少可信执行上下文');
  signal.throwIfAborted();
  const group = resolved.groups.find((g) => g.source === 'plugin' && pluginToolName(g.key) === name);
  const action = group?.ops.find((item) => item.op === input?.op && item.state === 'on');
  if (!action) throw new Error('动作不可用');
  const { op, ...args } = z.strictObject({ op: z.literal(action.op), ...action.params }).parse(input);
  const result = await action.run(args, Object.freeze({ sessionKey, callId, signal, ...('role' in invocation ? { role: invocation.role } : {}) }));
  signal.throwIfAborted();
  return resultSchema.parse(result);
}
