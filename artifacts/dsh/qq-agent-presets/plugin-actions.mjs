// DSH 原生工具保留 exec.agent.id 与 exec.callId。独立 stdio MCP 不携带这些字段。
import { agentApiBase, agentHeaders } from '../../../src/actions/execute.mjs';

export const name = 'nexus-plugin-actions';
export const inject = ['tools', 'sessions'];

export function createClient(base, credentials) {
  return async (body, signal) => {
    const headers = credentials();
    if (!headers['x-console-token']) throw new Error('桥接未就绪');
    const response = await fetch(`${base()}/api/actions/plugins`, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error',
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 32000 : 2500)]),
    });
    if (!response.ok) throw new Error('桥接未确认插件调用');
    return response.json();
  };
}

export function definition(tool, invoke, lifetime) {
  const { name, description, parameters } = tool;
  return {
    name, description, parameters,
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute(args, exec) {
      const sessionId = exec.agent?.id;
      if (!sessionId || !exec.callId) throw new Error('没有执行会话');
      const signal = AbortSignal.any([exec.signal, lifetime]);
      signal.throwIfAborted();
      const result = await invoke({ name, args, sessionId, callId: exec.callId }, signal);
      signal.throwIfAborted();
      const text = result.content.map((item) => item.text).join('\n');
      if (result.isError) throw new Error(text);
      return text;
    },
  };
}

// 仅在桥接确认本轮已经结账、后置检查接受原结果时结束模型循环。
// DSH 在校验输出值时记录 concludeTurn，所以交还相同的原值，不替换展示文本。
export async function concludeBridgeTurn(exec, result, next) {
  const decision = await next();
  if (decision.kind !== 'accept' || 'content' in decision || 'value' in decision ||
      exec.parent || exec.signal?.aborted || typeof exec.concludeTurn !== 'function' || result.isError) return decision;
  const args = exec.arguments;
  const finish = exec.name === 'mcp__qq__turn_finish' && args?.op === 'finish';
  const send = exec.name === 'mcp__qq__say' && args?.op === 'send' && args.finish === true;
  if ((!finish && !send) || !args.key) return decision;
  const content = result.value?.content;
  if (content?.length !== 1 || content[0]?.type !== 'text') return decision;
  let data;
  try { data = JSON.parse(content[0].text); } catch { return decision; }
  // 桥接结账后还可能有仅供操作者查看的本地短答，此时必须让模型继续。
  if (data?.ok !== true || data.key !== args.key || data.next != null ||
      !['silent', 'replied', 'deferred'].includes(data.terminal) ||
      (send && (data.finished !== true || data.queued !== false || data.terminal !== 'replied'))) return decision;
  exec.concludeTurn();
  return { ...decision, value: result.value };
}

// 预设可早于桥接启动。重连和热更新只替换发生变化的组，卸载时取消在途调用。
export async function apply(ctx) {
  ctx.on('tools/post-execute', concludeBridgeTurn);
  await mount(ctx, createClient(agentApiBase, agentHeaders));
}

export async function mount(ctx, rpc) {
  const stop = new AbortController();
  const tools = new Map();
  let timer;
  ctx.effect(() => () => {
    stop.abort();
    clearTimeout(timer);
    for (const entry of tools.values()) entry.dispose();
    tools.clear();
  }, name);
  async function sync() {
    let catalog;
    try { catalog = await rpc(null, stop.signal); } catch { catalog = []; }
    if (stop.signal.aborted) return;
    if (!Array.isArray(catalog)) catalog = [];
    const next = new Map(catalog.map((tool) => [tool.name, JSON.stringify(tool)]));
    for (const [id, entry] of tools) {
      if (entry.signature === next.get(id)) continue;
      entry.dispose();
      tools.delete(id);
    }
    for (const tool of catalog) {
      if (tools.has(tool.name)) continue;
      const lifetime = new AbortController();
      try {
        const unregister = ctx.tools.register(definition(tool, (body, signal) => {
          if (!ctx.sessions.get(body.sessionId)) throw new Error('执行会话已结束');
          return rpc(body, signal);
        }, lifetime.signal));
        tools.set(tool.name, { signature: next.get(tool.name), dispose() { lifetime.abort(); unregister(); } });
      } catch { ctx.logger.warn(`无法注册插件工具 ${tool.name}`); }
    }
    timer = setTimeout(sync, 15000);
    timer.unref();
  }
  await sync();
}
