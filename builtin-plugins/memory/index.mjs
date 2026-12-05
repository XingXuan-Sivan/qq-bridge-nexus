import { z } from 'zod';
import { createStore, normalizeLimits, DEFAULT_LIMITS } from './store.mjs';

// 本机轻量记忆插件：话题/想法/印象/规则四个分类，唤醒时注入提示词，
// 同时作为智能体工具（memory_*）与控制台页面（files.console）的数据面。
//
// 内核里已经不存在记忆抽象：存储、注入、工具、接口、页面全在插件里。

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /\b(?:token|api[_-]?key|secret)=[A-Za-z0-9._-]{12,}\b/gi,
];

function redactSecrets(text) {
  let out = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[已脱敏]');
  return out;
}

const CATEGORY = z.enum(['topic', 'thought', 'impression', 'rule']);

export async function activate(ctx) {
  if (!ctx.state) throw new Error('memory 插件需要 state:store 权限');
  if (!ctx.prompt) throw new Error('memory 插件需要 prompt:provide 权限');

  const store = createStore({
    read: (name) => ctx.state.read(name),
    write: (name, value) => ctx.state.write(name, value),
    limits: () => ctx.config.limits ?? {},
    sanitize: redactSecrets,
    log: (message) => ctx.log.info?.(message) ?? ctx.log(message),
  });

  const inject = () => ctx.config.inject ?? {};
  const tools = () => ctx.config.tools ?? {};

  ctx.prompt.registerBlock({
    id: 'memory',
    label: '记忆',
    // 自带一段记忆时用自己的名字，合并进系统的 <memory> 容器：
    // 只有一家贡献时不叠层，多家贡献时各自包一层，谁写了什么一眼能看出来。
    tag: 'memory-notes',
    into: 'memory',
    timing: 'on-change',
    priority: 210,
    profiles: ['context'],
    maxChars: inject().maxChars ?? 2400,
    render: ({ key }) => store.digest(key),
  });

  const guard = (name) => {
    if (tools()[name] !== true) return { ok: false, status: 400, error: `工具未启用：${name}（在插件配置里打开）` };
    return null;
  };

  if (ctx.actions) {
    ctx.actions.register({
      key: 'memory_tools',
      label: '记忆',
      summary: '本机轻量记忆的读写工具。',
      ops: [
        {
          op: 'memory_recall',
          label: '回忆记忆',
          summary: '按一句话检索记忆（只读）。',
          requires: ['memory'],
          params: { query: z.string().min(1).max(200), key: z.string().optional() },
          run: ({ query, key }) => {
            const denied = guard('recall');
            if (denied) return denied;
            const text = store.digest(key ?? '', { injectTopics: 5, injectThoughts: 5, injectImpressions: 5 });
            return { ok: true, text, query };
          },
        },
        {
          op: 'memory_note',
          label: '记一笔',
          summary: '把一句话写进当前会话的记忆。',
          requires: ['memory'],
          params: { text: z.string().min(1).max(500), key: z.string().optional() },
          run: ({ text, key }) => {
            const denied = guard('note');
            if (denied) return denied;
            return store.add({ key: key ?? '', category: 'topic', content: text });
          },
        },
        {
          op: 'memory_append',
          label: '新增记忆条目',
          summary: '按分类新增一条记忆（topic/thought/impression/rule）。',
          requires: ['memory'],
          params: { key: z.string().min(1), category: CATEGORY, content: z.string().min(1).max(500), extra: z.record(z.unknown()).optional() },
          run: ({ key, category, content, extra }) => store.add({ key, category, content, extra: extra ?? {} }),
        },
        {
          op: 'memory_query',
          label: '查看记忆',
          summary: '读取某个会话的全部记忆条目。',
          requires: ['memory'],
          params: { key: z.string().min(1) },
          run: ({ key }) => {
            const row = store.list({ key });
            return row ? { ok: true, ...row } : { ok: false, status: 404, error: '这个会话还没有记忆' };
          },
        },
        {
          op: 'memory_remove',
          label: '删除记忆条目',
          summary: '按 id 删除一条记忆。',
          requires: ['memory'],
          params: { key: z.string().min(1), category: CATEGORY, id: z.string().min(1) },
          run: ({ key, category, id }) => store.remove({ key, category, id }),
        },
        {
          op: 'memory_clear',
          label: '清空记忆',
          summary: '清空某个会话的记忆（可按分类）。',
          requires: ['memory'],
          params: { key: z.string().min(1), category: CATEGORY.optional() },
          run: ({ key, category }) => store.clear({ key, category }),
        },
      ],
    });
  }

  if (ctx.console) {
    const body = (value) => (value && typeof value === 'object' ? value : {});
    ctx.console.route({ method: 'GET', path: '/state', handler: () => ({ json: { ok: true, limits: store.limits(), inject: inject(), tools: tools(), sessions: store.sessions().sessions } }) });
    ctx.console.route({ method: 'GET', path: '/entries', handler: ({ query }) => {
      const key = String(query?.key ?? '').trim();
      if (!key) return { json: { ok: false, error: '缺少 key' }, status: 400 };
      const row = store.list({ key });
      return row ? { json: { ok: true, ...row } } : { json: { ok: false, error: '这个会话还没有记忆' }, status: 404 };
    } });
    ctx.console.route({ method: 'POST', path: '/entries', handler: ({ body: raw }) => {
      const b = body(raw);
      const r = store.add({ key: b.key, category: b.category, content: b.content, extra: body(b.extra) });
      return r.ok ? { json: r } : { json: r, status: r.status ?? 400 };
    } });
    ctx.console.route({ method: 'PATCH', path: '/entries', handler: ({ body: raw }) => {
      const b = body(raw);
      const r = store.update({ key: b.key, category: b.category, id: b.id, content: b.content, extra: body(b.extra) });
      return r.ok ? { json: r } : { json: r, status: r.status ?? 400 };
    } });
    ctx.console.route({ method: 'DELETE', path: '/entries', handler: ({ body: raw, query }) => {
      const b = { ...(query ?? {}), ...body(raw) };
      const r = store.remove({ key: b.key, category: b.category, id: b.id });
      return r.ok ? { json: r } : { json: r, status: r.status ?? 400 };
    } });
    ctx.console.route({ method: 'POST', path: '/entries/clear', handler: ({ body: raw }) => {
      const b = body(raw);
      return { json: store.clear({ key: b.key, category: b.category }) };
    } });
    ctx.console.route({ method: 'GET', path: '/sessions', handler: () => ({ json: store.sessions() }) });
    ctx.console.route({ method: 'POST', path: '/sessions', handler: ({ body: raw }) => {
      const r = store.ensure({ key: body(raw).key });
      return r.ok ? { json: r } : { json: r, status: r.status ?? 400 };
    } });
    ctx.console.route({ method: 'DELETE', path: '/sessions', handler: ({ body: raw, query }) => {
      const b = { ...(query ?? {}), ...body(raw) };
      return { json: store.drop({ key: b.key }) };
    } });
  }

  ctx.log.info?.(`记忆插件已启用（注入上限 ${inject().maxChars ?? DEFAULT_LIMITS.maxTopics} 字）`);
}
