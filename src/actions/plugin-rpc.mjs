import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { z } from './schema.mjs';
import { dispatchPluginAction, pluginCatalog } from './plugin-tools.mjs';

const request = z.strictObject({
  sessionId: z.string().min(1).max(256),
  callId: z.string().min(1).max(256),
  name: z.string().regex(/^nexus__[a-z][a-z0-9_]{1,31}$/),
  args: z.record(z.string(), z.unknown()),
});

// 仅接受已认证的本机执行体。事件流与 HTTP 独立到达，短暂等待同一次调用的开始事件。
export function createPluginRpc({ resolve, sessionFor, toolFor, roleFor }) {
  return {
    list: () => pluginCatalog(resolve()),
    async invoke(body, signal) {
      const { sessionId, callId, name, args } = request.parse(body);
      const key = sessionFor(sessionId);
      if (!key) throw new Error('非活跃会话');
      for (let n = 0; n < 40 && !toolFor(sessionId, callId); n++) {
        await delay(25, undefined, { signal });
      }
      const current = () => sessionFor(sessionId) === key && toolFor(sessionId, callId) === name;
      if (!current()) throw new Error('没有对应的工具调用');
      const revoked = new AbortController();
      const timer = setInterval(() => { if (!current()) revoked.abort(); }, 100);
      try {
        const result = await dispatchPluginAction(resolve(key), name, args, {
          sessionKey: key,
          ...(roleFor ? { role: roleFor(key) } : {}),
          callId: createHash('sha256').update(JSON.stringify([sessionId, callId])).digest('hex'),
          signal: AbortSignal.any([signal, revoked.signal]),
        });
        if (!current()) throw new Error('调用已结束');
        return result;
      } finally { clearInterval(timer); }
    },
  };
}

export async function handlePluginRpc({ req, res, readBody, sendJson, pluginRpc, authorized }) {
  if (req.headers['x-agent-call'] !== '1' || req.headers['x-agent-token'] !== undefined
      || !authorized || req.headers.origin
      || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
    sendJson({ error: '仅限本机执行体' }, 403);
    return;
  }
  if (req.method === 'GET') { sendJson(pluginRpc.list()); return; }
  if (req.method !== 'POST') { sendJson({ error: '方法不支持' }, 405); return; }
  const aborted = new AbortController();
  res.once('close', () => aborted.abort());
  try {
    const body = await readBody();
    sendJson(await pluginRpc.invoke(body, AbortSignal.any([aborted.signal, AbortSignal.timeout(30000)])));
  } catch {
    if (!res.destroyed) sendJson({ error: '插件调用未获授权、参数无效或执行失败' }, 400);
  }
}
