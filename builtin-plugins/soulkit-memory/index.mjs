import { embedded } from './embedded.mjs';
import { startOrganization } from './organize.mjs';
import { createHash, createHmac, randomBytes } from 'node:crypto';

const STORE = 'capture';
const NODE = 'soulkit-memory';
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const SOULKIT_LIMIT = 1024 * 1024;
const LIBRARY_RESPONSE_BYTES = 2 * 1024 * 1024;
const SESSION_KEY = /^[a-z][a-z0-9_-]{0,63}(?:@[A-Za-z0-9_-]{1,80})?:[a-z][a-z0-9_-]{0,63}:[^\s:/\\]{1,128}$/;
const ROLE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const INSTANCE = /^[A-Za-z0-9._-]{1,80}$/;
const TERMINAL_CAPTURE = new Set([400, 409, 410, 413]);
const PROMPT_WHEN = { profiles: ['wake', 'continuity'] };
const EXPLICIT_LOOKUP = /^请查记忆\s*[:：]\s*/;
const FOLLOW_UP = /^(?:好[的啊]?[,，。 ]*)?(?:继续(?:吧|聊|说)?|接着(?:来|说|聊)?|(?:那|再)?后来呢|那?然后呢|上次的呢|再后来怎么样了|那之后呢|还是那个.{0,10}|这次终于.{0,10}|那件事.{0,10}|那次.{0,10}|结果呢|接下来呢|之前那个.{0,10}|continue|go on|what happened next)[？?。.!！ ]*$/iu;
const TOPIC_MS = 5 * 60_000;
const MEDIA_FIELDS = ['duration', 'size', 'width', 'height', 'seconds'];
const WRITE_REQUEST = /记住|记下来|记一笔|写(?:入|一条)记忆|记忆工具.{0,12}写入|remember this/i;
const WRITE_HINT = '若要记忆，按当前格式调用 nexus__soulkit_memory，仅传 {"op":"memory_write","draft":{"kind":"memory","title":"标题","body":"有据事实","quote":"用户原话片段"}}。只在确认发布后说已记住。';
const ACTION_GROUP = 'soulkit_memory';

function identifier(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 256 && value.trim() === value
    && !/[\x00-\x1f\x7f]/.test(value);
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function alias(secret, ...parts) {
  return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
}

function actorRef(settings, secret, key, id) {
  if (settings.retainActorIdentity) return key.split(':', 1)[0].split('@', 1)[0] + ':' + String(id);
  return alias(secret, key, 'actor', String(id));
}

function configOf(ctx) {
  const config = ctx.config ?? {};
  const capture = config.captureEnabled === true;
  const recall = config.recallEnabled === true;
  const tools = config.toolsEnabled === true;
  const existing = config.roleCards?.length || config.bindings?.length || config.tokenFromState
    || config.baseUrl && config.baseUrl !== 'http://127.0.0.1:8765'
    || config.tokenEnv && config.tokenEnv !== 'SOULKIT_NEXUS_TOKEN';
  const internal = config.serviceMode === '内置服务' || config.serviceMode !== '外部服务' && !existing;
  if (internal && (!ctx.state?.directory || !ctx.roles)) return null;
  const url = new URL(internal ? 'http://127.0.0.1' : config.baseUrl ?? 'http://127.0.0.1:8765');
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback)
      || url.username || url.password || url.search || url.hash) {
    throw new Error('Soulkit URL must be a direct HTTPS or loopback HTTP service address');
  }
  const base = internal ? 'soulkit:embedded' : url.href.replace(/\/+$/, '');
  const instance = internal ? 'nexus-local' : config.instance ?? 'nexus-local';
  if (typeof instance !== 'string' || !INSTANCE.test(instance)) throw new Error('Invalid Soulkit source instance');
  const env = internal ? 'LOCAL' : config.tokenEnv ?? 'SOULKIT_NEXUS_TOKEN';
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(env)) throw new Error('Invalid token environment variable name');
  const fromState = config.tokenFromState === true;
  const organization = { enabled:config.organizeEnabled === true, executor:config.organizeExecutor ?? '跟随平台 Agent',
    frequency:config.organizeFrequency ?? '均衡', reminder:config.organizeDailyReminder ?? 0 };
  const conversation = organization.executor === '专用整理会话';
  const delegated = organization.enabled && (conversation || organization.executor === '跟随平台 Agent');
  const local = internal ? embedded(ctx,delegated,organization.frequency,conversation) : null;
  const rawToken = local ? local.token : fromState ? ctx.state.read('credentials')?.token : process.env[env];
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!/^[\x21-\x7e]{1,256}$/.test(token)) {
    throw new Error(fromState ? 'Set token in Soulkit plugin state credentials.json'
      : `Set ${env} to a Soulkit client token`);
  }
  const admin = !internal && ctx.state.read('provision');
  const creator = local?.creator ?? (admin ? (admin.base === base ? admin.token : null) : process.env.SOULKIT_NEXUS_CREATOR_TOKEN);
  const grant = delegated && !internal && fromState ? ctx.state.read('task-executor') : null;
  const pinned = grant?.base === base && grant.instance === instance && identifier(grant.bindingId)
    && typeof grant.token === 'string' ? grant : null;
  const executor = delegated ? local?.executor ?? (grant ? pinned?.token : process.env.SOULKIT_NEXUS_EXECUTOR_TOKEN?.trim()) : '';
  const executorToken = executor && /^[\x21-\x7e]{1,256}$/.test(executor) && executor !== token && executor !== creator
    ? executor : null;
  const organizationKey = 'org-' + hash([base,instance,executorToken,local?.generation,
    ...(conversation ? ['completion.v1'] : [])]).slice(0,32);
  const catalogKey = 'created-' + hash([base,instance]).slice(0,32);
  const created = ctx.state.read(catalogKey)?.cards ?? [];
  const cards = [...(internal ? [] : config.roleCards ?? [])];
  const bindings = new Map();
  const mapped = new Map();
  const names = new Set(), refs = new Set();
  for (const card of cards) {
    if (!ctx.roles || typeof card.role !== 'string' || !ROLE.test(card.role) || !identifier(card.name) || mapped.has(card.role)
        || names.has(card.name) || card.ref && (!identifier(card.ref) || refs.has(card.ref))
        || card.sync && !identifier(card.bindingId)) throw new Error('Invalid Soulkit role mapping');
    names.add(card.name);
    if (card.ref) refs.add(card.ref);
    mapped.set(card.role, card);
  }
  const literals = (config.redactLiterals ?? []).filter((value) => typeof value === 'string' && value.length > 0);
  const routes = (internal ? [] : config.bindings ?? []).flatMap((route) => {
    if (route.role !== undefined || !mapped.size) return [route];
    return cards.map(({ role }) => ({ ...route, role }));
  });
  const explicit = new Set();
  for (const { key, role, bindingId, instance: source = instance } of routes) {
    const slot = JSON.stringify([key, role]);
    const dynamic = key === '*';
    if (!dynamic) explicit.add(key);
    if (!(dynamic ? /^[A-Za-z0-9_-]{1,100}$/.test(bindingId) : typeof key === 'string' && SESSION_KEY.test(key))
        || !mapped.has(role) || typeof source !== 'string' || !INSTANCE.test(source)
        || bindings.has(slot) || !identifier(bindingId)) throw new Error('Soulkit 会话或角色绑定无效');
    const address = { role, binding_id: bindingId };
    const destination = hash([base, source, key, role, 'v2', bindingId, literals]);
    bindings.set(slot, { dynamic, address, instance: source, destination });
  }
  function attach(card) {
    const destination = hash([base, instance, '*', card.role, 'v2', 'managed-live', literals]);
    const binding = { dynamic:true, instance, destination,
      address:{role:card.role, binding_id:'managed-live'} };
    bindings.set(JSON.stringify(['*', card.role]), binding);
    cards.push(card);
    mapped.set(card.role, card);
    return binding;
  }
  for (const card of created) {
    if (!mapped.has(card.role) && !retired(ctx, base, card.role)) attach(card);
  }
  function select(sessionKey, current) {
    if (!current?.enabled || !current.ref || typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey)) return;
    const matches = [];
    for (const card of cards) {
      if (retired(ctx, base, card.role)) continue;
      const pair = pairing(ctx, base, card);
      if (current.ref !== (pair?.ref ?? card.ref)) continue;
      let binding = bindings.get(JSON.stringify([sessionKey, card.role]));
      if (!binding && (card.created || !explicit.has(sessionKey))) {
        const template = bindings.get(JSON.stringify(['*', card.role]));
        if (template) binding = { ...template, address: { role: card.role,
          binding_id: template.address.binding_id + '.' + hash([sessionKey]) } };
      }
      if (!binding) continue;
      matches.push({ binding, version: pair && pair.revision === current.revision ? pair.version : null });
    }
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (!internal) {
    const saved = ctx.state.read('local-service');
    if (saved?.generation) {
      const {generation,...keys} = saved;
      ctx.state.write('local-service',keys);
    }
  }
  return { capture, recall, tools, base, token, bindings, cards, select, literals, local, creator, instance, catalogKey, attach,
    organization, executorToken, executorBinding:pinned?.bindingId, organizationKey, retainActorIdentity: config.retainActorIdentity === true,
    period: config.flushIntervalMs ?? 1000, timeout: config.timeoutMs ?? 800,
    toolTimeout: config.toolTimeoutMs ?? 4000, budget: config.contextBudget ?? 800 };
}

function redact(text, literals) {
  let value = text.replace(/\b(Bearer\s+)[A-Za-z0-9_.+~=/\-]{8,}/gi, '$1[已脱敏]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|token|password|密码|密钥)\s*[:=：]\s*)[^\s,，;；]+/gi, '$1[已脱敏]');
  // Nexus can repeat platform identifiers inside its display text.
  value = value.replace(/@\d{5,20}(?!\d)/g, '@成员')
    .replace(/(\[转发消息) id=[\w:.\/\-+@=]+(?=\])/g, '$1')
    .replace(/(\[引用消息) id=[\w-]+(?=[（\]])/g, '$1');
  for (const literal of literals) value = value.replaceAll(literal, '[已脱敏]');
  return value;
}

// Keep the server's wording, attribution and warnings. Only remove complete
// ranked entries, never clip a qualification or an unattributed quotation.
function renderContext(result, budget) {
  if (result?.status !== 'found' || typeof result.text !== 'string') return '';
  const text = result.text;
  if (text.length <= budget) return text;
  const entries = new Set(Object.values(result.layers ?? {}).flatMap(rows =>
    Array.isArray(rows) ? rows.filter(row => typeof row?.text === 'string').map(row => '- ' + row.text) : []));
  const start = text.search(/^\[[^\n\]]+\]\n- /m);
  if (start <= 0 || !entries.size) return '';
  const preface = text.slice(0, start);
  const sections = [];
  let size = preface.length;
  for (const section of text.slice(start).split('\n\n')) {
    const [heading, ...lines] = section.split('\n');
    if (!/^\[[^\n\]]+\]$/.test(heading) || lines.some(line => !entries.has(line))) return '';
    let selected = '';
    for (const line of lines) {
      const extra = (selected ? '' : (sections.length ? '\n\n' : '') + heading) + '\n' + line;
      if (size + extra.length > budget) continue;
      selected += extra;
      size += extra.length;
    }
    if (selected) sections.push(selected);
  }
  return sections.length ? preface + sections.join('') : '';
}

function renderHits(result, budget) {
  if (result?.status !== 'found' || !Array.isArray(result.hits)) return '';
  const escape = (value) => value.replace(/[<>]/g, (char) => char === '<' ? '&lt;' : '&gt;');
  const header = result.hits.some(hit => hit?.cross_origin)
    ? '含其他场合的记忆。结合在场人判断能说什么，勿转述私事。' : '记忆仅作参考，存疑先查证。';
  let text = header;
  const seen = new Set();
  for (const hit of result.hits.slice(0, 3)) {
    if (typeof hit?.title !== 'string' || typeof hit?.body !== 'string') continue;
    const body = hit.body.trim();
    const signature = body.replace(/\s+/gu, ' ');
    if (!body || seen.has(signature)) continue;
    seen.add(signature);
    const title = hit.title.trim();
    const note = escape(body.includes(title) ? body : title + '\n' + body)
      .split(/\r?\n/).map(line => '> ' + line).join('\n');
    // Never turn a clipped negation or qualification into a complete fact.
    if (text.length + note.length + 2 <= budget) text += '\n\n' + note;
    else if (identifier(hit.id)) {
      const ref = '> ' + escape(title) + '（摘要过长，按需 memory_read ' + escape(hit.id) + '）';
      if (text.length + ref.length + 2 <= budget) text += '\n\n' + ref;
    }
  }
  return text === header ? '' : text;
}

function sanitizeSegments(segments, cleanText, ref) {
  return (Array.isArray(segments) ? segments : []).map(({ type, data = {} }) => {
    const clean = {};
    if (type === 'text' && typeof data.text === 'string') clean.text = cleanText(data.text);
    if (type === 'mention' && data.target !== 'all' && data.target) clean.actor_ref = ref('actor', data.target);
    if (type === 'mention' && data.target === 'all') clean.target = 'all';
    if (type === 'reply' && data.messageId) clean.message_ref = ref('message', data.messageId);
    if (type === 'forward' && data.id) clean.forward_ref = ref('forward', data.id);
    if (type === 'file' && typeof data.name === 'string') clean.name = cleanText(data.name);
    for (const field of MEDIA_FIELDS) {
      if (Number.isFinite(data[field])) clean[field] = data[field];
    }
    return { type, data: clean };
  });
}

function registerMemoryActions(ctx, settings, request, ending) {
  if (!ctx.actions) return;
  // Identity always arrives out of band from the Nexus action dispatcher.
  const schema = ctx.actions.schema;
  const enabled = Boolean(settings?.tools && schema && ctx.actions.trustedInvocation === true
    && (settings.creator || settings.bindings.size));
  const limitText = (value, maximum) => typeof value === 'string' ? value.slice(0, maximum) : '';
  const excerpt = (value, maximum) => {
    if (typeof value !== 'string') return '';
    const chars = Array.from(value);
    return chars.length > maximum ? chars.slice(0, maximum - 1).join('') + '…' : value;
  };
  const response = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
  const summary = (card, maximum) => ({ id: card.id, revision: card.revision, title: excerpt(card.title, 140),
    ...(card.cross_origin ? { cross_origin: true } : {}), body: excerpt(card.body, maximum), type: card.type, status: card.status });
  const refs = (card) => (Array.isArray(card.evidence) ? card.evidence : []).slice(0, 6)
    .map(({ card_id, anchor, revision }) => ({ card_id, anchor, revision }));
  const clean = (value, maximum) => redact(limitText(value, maximum), settings.literals);

  const guarded = (handler) => async (args, invocation) => {
    const binding = settings?.select(invocation?.sessionKey, invocation?.role)?.binding;
    if (!enabled || ending() || !binding || !identifier(invocation?.callId) || invocation.signal?.aborted) {
      return response('当前调用缺少 Nexus 已验证的活跃会话，或记忆工具未启用。', true);
    }
    let operation;
    try {
      if (handler === write) {
        if (Boolean(args.operation) === Boolean(args.draft)) return response('写入请传 draft，查状态只传 operation。', true);
        if (args.draft) args = args.draft;
      }
      if (handler === write && args.quote !== undefined) {
        if (args.operation !== undefined || args.evidence !== undefined) return response('quote 不能和操作号或 evidence 同用。', true);
        const query = clean(args.quote.trim(), 500);
        const secret = ctx.state.read(STORE)?.aliasSecret;
        if (!query || !secret) return response('没有可核对的会话原文。', true);
        const found = await request('source-search', { ...binding.address, query, limit: 10 },
          settings.toolTimeout, invocation.signal);
        if (!found?.ok || ending() || invocation.signal?.aborted) return response('本轮未能核对原话。', true);
        const stream = `nexus-${alias(secret, invocation.sessionKey)}`;
        const hits = found.json?.hits ?? [];
        const matches = hits.filter((hit) => hit.stream === stream && hit.speaker === 'user'
          && hit.type === 'message' && hit.text?.includes(query));
        if (matches.length !== 1 || hits.length >= 10) return response('请提供本会话中能唯一定位的用户原话，或稍后重试。', true);
        const { source_id, revision, locator } = matches[0];
        // A short locator can identify the wrong part of a longer assertion (e.g. a negation).
        // Keep the entire selected quote instead of accepting a free-form expansion.
        if (args.kind === 'memory') {
          const fact = query.replace(/^(?:请)?(?:帮我)?记住[：:，,\s]+/u, '')
            .replace(/([。！？])\s*写完再查一次(?:确认)?[。！]?$/u, '$1').trim() || query;
          const title = fact.includes(args.title) ? args.title : Array.from(fact.replace(/\s+/gu, ' ')).slice(0, 48).join('');
          args = { ...args, title, body: fact };
        }
        args = { ...args, evidence: [{ source_id, revision, locator }] };
      }
      const { route, fields, render } = handler(args, binding, invocation);
      operation = fields.operation;
      const reply = await request(route, { ...fields, ...binding.address }, settings.toolTimeout, invocation.signal);
      if (ending() || invocation.signal?.aborted) return response('当前回合已取消。', true);
      if (!reply?.ok) {
        if (reply?.status === 404) return response('未找到可读取的记忆、证据或操作。', true);
        if (reply?.status === 409) return response('当前修订或操作已冲突。请重新读取状态。', true);
        if (reply?.status === 401 || reply?.status === 403) return response('当前绑定没有该记忆操作的权限。', true);
        if (reply?.status === 400 || reply?.status === 410) return response('记忆参数无效，或证据已失效。', true);
        return response(operation ? `操作未确认，操作号 ${operation}。` : '记忆服务暂时不可用。', true);
      }
      return response(render(reply.json));
    } catch {
      return response(operation ? `操作未确认，操作号 ${operation}。` : '记忆操作未确认。', true);
    }
  };

  function lookup({ query, filters }) {
    const args = { query, ...filters };
    const fields = { limit: 3 };
    for (const name of ['query', 'subject', 'place', 'tag', 'start', 'end', 'as_of', 'type', 'person', 'event', 'section']) {
      if (typeof args[name] === 'string' && args[name].trim()) fields[name] = clean(args[name].trim(), name === 'query' ? 2000 : 160);
    }
    if (Number.isSafeInteger(args.hours)) fields.hours = args.hours;
    return { route: 'search', fields, render: (value) => {
      const hits = Array.isArray(value?.hits) ? value.hits.slice(0, 3) : [];
      return hits.length ? JSON.stringify(hits.map((card) => summary(card, 160))) : '没有匹配的可见记忆。';
    } };
  }

  function open(args) {
    const fields = args.anchor ? { card_id: args.id, anchor: args.anchor } : { id: args.id };
    if (args.revision !== undefined) fields.revision = args.revision;
    return { route: args.anchor ? 'evidence' : 'card', fields, render: (value) => {
      if (value?.evidence) return JSON.stringify({ ...value.evidence, text: excerpt(value.evidence.text, 1200) });
      if (value?.card) {
        const card = value.card;
        const detail = { ...summary(card, 1200), evidence: refs(card) };
        if (card.type === 'impact') {
          for (const name of ['feeling', 'change', 'intention']) {
            if (card[name] && card[name] !== card.body) detail[name] = excerpt(card[name], 300);
          }
        }
        const related = (card.related ?? []).filter(row => ['impact', 'memory', 'event'].includes(row.type));
        if (related.length) detail.related = related.slice(0, 3).map(({ id, type }) => ({ id, type }));
        return JSON.stringify(detail);
      }
      return '该记忆或证据不可用。';
    } };
  }

  function write(args, binding, invocation) {
    const statusCheck = args.operation !== undefined;
    const operation = statusCheck ? args.operation : `nexus-${hash([binding.address, invocation.sessionKey, invocation.callId])}`;
    const fields = statusCheck ? { operation } : { operation, kind: args.kind, title: clean(args.title, 200),
      body: clean(args.body, 1800), evidence: args.evidence };
    if (!statusCheck && args.target_id !== undefined) Object.assign(fields, { target_id: args.target_id, base: args.base });
    if (!statusCheck && args.state !== undefined) fields.state = args.state;
    return { route: statusCheck ? 'memory-write-status' : 'memory-write', fields, render: (value) => {
      if (value?.status === 'published' && identifier(value.id)) return `已记住。卡片 ${value.id}，修订 ${value.revision}。`;
      if (value?.status === 'pending') return `待处理，尚未确认写入。操作号 ${operation}。`;
      if (value?.status === 'conflict') return '卡片已更新。请重新读取当前修订。';
      return '服务未确认发布。';
    } };
  }

  const params = enabled ? actionParams(schema) : {};
  const ops = [['memory_search', '搜索记忆', 'query 用一两个主题关键词，不加入猜测的答案。可选 filters 按时间、人物、地点筛选。跨场合记忆须结合在场人判断能否透露。', lookup],
    ['memory_read', '读记忆及原话', '按卡片 ID 阅读，传入 anchor 可核对原话。结合在场人判断能说什么，勿转述他人私事。', open],
    ['memory_write', '记下或更新', '仅传 draft 对象，如 {"draft":{"kind":"memory","title":"共读","body":"周四共读","quote":"周四一起读吧"}}。quote 须逐字引用本会话用户消息，只写原话支持的事实。也可改用 evidence。查状态只传 operation。', write]];
  ctx.actions.register({ key: ACTION_GROUP, label: 'Soulkit 记忆', summary: '查阅、核对或提交角色记忆。',
    ops: ops.map(([op, label, description, handler]) => ({ op, label, description, requires: [],
      params: params[op] ?? {}, enabled: () => enabled && (!settings.local || settings.cards.length > 0), run: guarded(handler) })) });
}

function actionParams(z) {
  const short = z.string().min(1).max(160);
  const id = z.string().min(1).max(128);
  const revision = z.number().int().positive();
  const evidence = z.union([
    z.object({ card_id: id, anchor: id, revision: revision.optional() }),
    z.object({ source_id: id, locator: short, revision }),
  ]);
  return {
    memory_search: { query: z.string().min(1).max(2000).optional(), filters: z.strictObject({ hours: revision.optional(),
      subject: short.optional(), place: short.optional(), tag: short.optional(), type: short.optional(),
      person: short.optional(), event: short.optional(),
      section: short.optional(), start: short.optional(), end: short.optional(), as_of: short.optional() }).optional() },
    memory_read: { id, anchor: id.optional(), revision: revision.optional() },
    memory_write: { operation: id.optional(), draft: z.strictObject({ quote: z.string().min(1).max(500).optional(), title: z.string().min(1).max(200),
      body: z.string().min(1).max(1800), kind: z.enum(['memory', 'open_loop', 'journal']), target_id: id.optional(), base: revision.optional(),
      state: short.optional(), evidence: z.array(evidence).max(8).optional() }).optional() },
  };
}

function pairKey(base, card) {
  return 'role-' + hash([base, card.role, card.name, card.ref ?? null]).slice(0, 32);
}

function pairing(ctx, base, card) {
  return ctx.state.read(pairKey(base, card));
}

function libraryKey(base, role) {
  return 'library-' + hash([base, role]).slice(0, 32);
}

function retired(ctx, base, role) {
  return ctx.state.read(libraryKey(base, role))?.deleted === true;
}

function startSync(ctx, settings, request, ending, destinations, organization) {
  const active = card => !retired(ctx, settings.base, card.role);
  function detach(role) {
    organization.retire(role);
    ctx.state.write(libraryKey(settings.base, role), { deleted: true });
    const catalog = ctx.state.read(settings.catalogKey);
    if (catalog?.cards.some(c => c.role === role)) {
      ctx.state.write(settings.catalogKey, { cards:catalog.cards.filter(c => c.role !== role) });
    }
    const state = ctx.state.read(STORE);
    if (state?.queue) ctx.state.write(STORE, { ...state, queue:state.queue.filter(item => item.role !== role) });
  }
  const targets = settings?.cards.filter((c) => c.sync) ?? [];
  ctx.console?.route({ method:'GET', path:'/organization', handler:async ({query}={}) => ({
    json:query?.preview==='1' ? await organization.preview() : organization.status(),
  }) });
  ctx.console?.route({ method: 'GET', path: '/roles', handler: () => {
    const last = ctx.state.read('role-sync');
    const cards = ctx.roles?.list() ?? [];
    return { json: { internal:!!settings?.local, canCreate:!!settings?.creator,
      organization:organization.status(),
      startup:settings?.local?.status.message || '', at: last?.at ?? null, capture: !!settings?.capture, recall: !!settings?.recall,
      pending: ctx.state.read(STORE)?.queue?.length ?? 0, mappings: (settings?.cards ?? []).filter(active).map((card) => {
      const pair = pairing(ctx, settings.base, card);
      const local = cards.find((c) => c.ref === (pair?.ref ?? card.ref));
      const result = last?.results?.find((item) => item.role === card.role);
      const status = !card.sync ? 'disabled' : result?.status === 'failed' ? 'failed'
        : !local ? 'missing' : pair?.revision === local.revision ? 'current' : 'changed';
      return { role: card.role, name: ctx.state.read(libraryKey(settings.base, card.role))?.name ?? local?.name ?? pair?.name ?? card.name,
        status, sync: !!card.sync, managed: !!card.bindingId };
    }) } };
  } });
  ctx.console?.route({ method: 'POST', path: '/graph', timeoutMs: 13000, maxBytes: LIBRARY_RESPONSE_BYTES,
    handler: async ({ body, signal }) => {
    const { role } = body ?? {};
    const error = (status, message) => ({ status, json: { error: message } });
    if (!settings?.cards.some(card => card.role === role && active(card))) {
      return error(400, '请选择已关联的角色。');
    }
    const node = body.node;
    if (node !== undefined && (typeof node !== 'string' || !/^[a-f0-9]{64}$/.test(node))) {
      return error(400, '卡片引用无效。');
    }
    // The console can choose a role, never an endpoint, grant or session.
    const routes = [...settings.bindings.values()].filter(b => b.address.role === role);
    const ids = new Set(routes.sort((a, b) => Number(b.dynamic) - Number(a.dynamic)).map(b => b.address.binding_id));
    for (const binding_id of ids) {
      try {
        if (signal?.aborted) return error(504, '图谱读取已取消。');
        const reply = await request('graph', { role, binding_id, node }, 12000, signal);
        if (reply.error?.code === 'timeout') return error(504, '图谱读取超时，请稍后刷新。');
        if (reply.status === 403) continue;
        if (node && reply.status === 404) return error(404, '卡片已变更，请刷新记忆库。');
        if (reply.ok && reply.json?.role === role && (node
          ? reply.json.ref === node && typeof reply.json.card?.body === 'string'
          : Array.isArray(reply.json.nodes))) return { json: reply.json };
        if (reply.error?.code === 'too_large') return error(413, '图谱超过显示容量，请在本地查看记忆库。');
      } catch { /* Do not relay private connection details to the page. */ }
      return error(503, '暂时无法读取图谱，请检查服务连接和版本。');
    }
    return error(403, '当前角色缺少整库读取授权，请检查服务绑定。');
  } });
  ctx.console?.route({ method: 'GET', path: '/role-links', handler: () => {
    const links = [];
    for (const card of targets.filter(active)) {
      const pair = pairing(ctx, settings.base, card);
      const ref = pair?.ref ?? card.ref;
      const local = ref && ctx.roles.read(ref);
      if (local) links.push({ ref, sync: true, changed: pair?.revision !== local.revision });
    }
    return { json: { label: 'Soulkit', links } };
  } });

  const controller = new AbortController();
  let pending = null;

  async function one(card) {
    const prior = pairing(ctx, settings.base, card);
    const ref = prior?.ref ?? card.ref;
    const before = ref && ctx.roles.read(ref);
    const name = before?.name ?? prior?.name ?? card.name;
    if (!before && (ref && !prior || ctx.roles.list().some((row) => row.name === name))) {
      throw new Error('target conflict');
    }
    const reply = await request('persona', { role: card.role, binding_id: card.bindingId },
      4000, controller.signal);
    if (ending()) return 'cancelled';
    if (reply.status === 410) { detach(card.role); return 'deleted'; }
    const data = reply?.json;
    if (!reply?.ok || data?.role !== card.role || !identifier(data.persona_revision)
        || typeof data.content !== 'string' || !data.content.trim()) throw new Error('source unavailable');
    const content = data.content.replace(/\r\n/g, '\n').trim();
    const saved = !before ? ctx.roles.create(name, content)
      : ctx.roles.update(before.ref, content, before.revision);
    ctx.state.write(pairKey(settings.base, card), { ref: saved.ref, name: saved.name,
      revision: saved.revision, version: data.persona_revision });
    return !before ? 'created' : saved.revision === before.revision ? 'current' : 'updated';
  }

  async function run(selected = targets) {
    const results = [];
    for (const card of selected.filter(active)) {
      if (ending()) break;
      try {
        results.push({ role: card.role, status: await one(card) });
      } catch {
        results.push({ role: card.role, status: 'failed' });
        if (!ending()) ctx.log('Soulkit 人格同步失败，请检查来源、权限或目标冲突 ' + card.role);
      }
    }
    if (!ending()) {
      const previous = ctx.state.read('role-sync')?.results ?? [];
      const byRole = new Map([...previous, ...results].map((item) => [item.role, item]));
      ctx.state.write('role-sync', { at: ctx.now(), results: targets.map((c) => byRole.get(c.role)).filter(Boolean) });
    }
    return { results };
  }

  let batch = null;
  function sync() {
    batch ??= (async () => {
      if (pending) await pending;
      if (ending()) return { results: [] };
      pending = run().finally(() => { pending = null; });
      return pending;
    })().finally(() => { batch = null; });
    return batch;
  }
  ctx.console?.route({ method: 'POST', path: '/role-sync', timeoutMs: 5000, handler: async ({ body }) => {
    const reject = (error, status = 409) => ({ status, json: { ok: false, error } });
    if (ending() || pending || batch) return reject('已有同步正在进行，请稍后重试');
    if (!identifier(body?.ref) || !identifier(body?.revision)) return reject('缺少人格卡引用或修订', 400);
    const selected = targets.filter(active).filter((card) => (pairing(ctx, settings.base, card)?.ref ?? card.ref) === body.ref);
    if (selected.length !== 1 || ctx.roles.read(body.ref)?.revision !== body.revision) {
      return reject('人格卡或关联已变化，请刷新后重试');
    }
    pending = run(selected).finally(() => { pending = null; });
    const { results } = await pending;
    const status = results[0]?.status;
    return ['updated', 'current'].includes(status) ? { json: { ok: true, status } }
      : reject('无法同步，请检查人格来源和本地修改', 503);
  } });
  ctx.console?.route({ method: 'POST', path: '/sync', timeoutMs: 60000, handler: async () => ({ json: await sync() }) });
  async function manage(body, card) {
    const { action, role, ...values } = body;
    const fail = (status, error) => ({ status, json: { error } });
    let reply;
    try {
      reply = await request('library', { ...values, action, role, binding_id:card.bindingId },
        30000, controller.signal);
    } catch { return fail(503, '无法确认结果，请刷新后再试。'); }
    if (ending()) return fail(503, '插件已重载，请刷新。');
    if (!reply.ok || reply.json?.role !== role) {
      const errors = { 400:'请检查标题、正文长度及原有引用标记。', 403:'当前绑定无管理权限，或人设来自外部服务。',
        404:'找不到角色库。', 409:'库正在使用或内容已变更，请刷新后重试。', 410:'该角色库已删除。', 413:'内容过长。' };
      return fail(errors[reply.status] ? reply.status : 503, errors[reply.status] || '操作未完成，请检查 Soulkit 服务。');
    }
    const data = reply.json;
    if (action === 'delete_library' && data.deleted === true) detach(role);
    if (action === 'save_persona') {
      ctx.state.write(libraryKey(settings.base, role), { name:data.display_name });
      const syncStatus = card.sync ? (await run([card])).results[0]?.status : 'disabled';
      return { json: { role, syncStatus } };
    }
    return { json:data };
  }

  ctx.console?.route({ method:'POST', path:'/library', timeoutMs:35000, maxBytes:LIBRARY_RESPONSE_BYTES, handler:async ({ body }) => {
    const card = settings?.cards.find(c => c.role === body?.role && active(c));
    if (!card?.bindingId || !['persona','save_persona','edit','preview','delete','preview_library','delete_library'].includes(body.action)) {
      return { status:400, json:{error:'请选择已配置人格来源的角色库。'} };
    }
    if (!['delete_library','save_persona'].includes(body.action)) return manage(body, card);
    if (pending || batch || ending()) return { status:409, json:{error:'正在同步，请稍后再试。'} };
    pending = manage(body, card).finally(() => { pending = null; });
    return pending;
  } });
  ctx.console?.route({ method:'POST', path:'/create', timeoutMs:20000, handler:async ({body}) => {
    const fail = (status,error) => ({ status, json:{error} });
    if (!settings?.creator || !ctx.roles) return fail(403, '外部服务未授权创建角色。');
    if (pending || batch || ending()) return fail(409, '正在同步，请稍后再试。');
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const content = typeof body?.content === 'string' ? body.content.replace(/\r\n?/g,'\n').trim() : '';
    if (!/^[\w\u4e00-\u9fff-]{1,40}$/.test(name) || /^(README|off|clear|default|CON|AUX|PRN|NUL|COM[1-9]|LPT[1-9])$/i.test(name)
        || !content || content.includes('\0') || Buffer.byteLength(content) > 65536) {
      return fail(400, '请输入有效角色名和人设，正文不得超过 64 KB。');
    }
    if (settings.local?.status.message) return fail(503, settings.local.status.message);
    const catalog = ctx.state.read(settings.catalogKey) ?? { cards:[] };
    if (catalog.cards.length >= 100) return fail(409, '已达到角色数量上限。');
    if (ctx.roles.list().some(c => c.name.toLowerCase() === name.toLowerCase())
        || settings.cards.some(c => active(c) && c.name === name)) return fail(409, '已有同名人格，请换一个名字。');
    // Retrying after a lost response must return the same library. Never attach to a same-name card.
    const key = 'creating-' + hash([settings.catalogKey, name, content]).slice(0,32);
    const request_id = ctx.state.read(key)?.id ?? randomBytes(16).toString('hex');
    ctx.state.write(key, { id:request_id });
    pending = (async () => {
      const reply = await request('libraries', {request_id, name, content, instance:settings.instance,
        client_sha256:createHash('sha256').update(settings.token).digest('hex')}, 15000, controller.signal);
      if (ending()) return fail(503,'插件已重载，请重试。');
      if (!reply.ok) return fail(503, [401,403,404].includes(reply.status)
        ? '请确认外部 Soulkit 版本和新建角色授权。' : '未确认建库结果，请稍后用同样的内容重试。');
      const {role, persona_revision} = reply.json ?? {};
      if (!/^r-[a-f0-9]{32}$/.test(role) || !identifier(persona_revision) || reply.json.content !== content
          || reply.json.display_name !== name || settings.cards.some(c => c.role === role)) return fail(409,'服务返回的角色信息不一致。');
      const card = { name, role, bindingId:'managed-persona', sync:true, created:true };
      ctx.state.write(settings.catalogKey, { cards:[...catalog.cards,card] });
      const binding = settings.attach(card);
      destinations.set(binding.destination,binding);
      targets.push(card);
      ctx.state.write(key, null);
      try {
        const saved = ctx.roles.create(name, content);
        ctx.state.write(pairKey(settings.base, card), {ref:saved.ref,name,revision:saved.revision,version:persona_revision});
      } catch {
        return { json:{ role, syncStatus:'failed' } };
      }
      return { json:{role, syncStatus:'created'} };
    })().catch(() => fail(503, '创建未完成，请稍后重试。')).finally(() => { pending = null; });
    return pending;
  } });
  if (!targets.length && !settings?.creator) return () => controller.abort();
  const timer = setInterval(() => { void sync(); }, 15 * 60 * 1000);
  timer.unref();
  let initial;
  function firstSync() {
    if (ending()) return;
    if (settings.local && !settings.local.status.url) {
      initial = setTimeout(firstSync, 500);
      initial.unref();
      return;
    }
    void sync();
  }
  if (targets.length) initial = setTimeout(firstSync, 0);
  return () => { clearTimeout(initial); clearInterval(timer); controller.abort(); };
}

export function activate(ctx) {
  const settings = configOf(ctx);
  let running = null;
  let ending = false;
  let stopped = false;
  let warned = false;
  const destinations = new Map();
  for (const binding of settings?.bindings.values() ?? []) {
    destinations.set(binding.destination, binding);
  }

  // 无法从匿名请求反查会话授权，单独封存，避免错误投递。
  const stored = ctx.state.read(STORE);
  if (stored?.version === 1) {
    if (stored.queue?.length) {
      ctx.state.write('pending-' + ctx.now(),stored.queue);
      ctx.log('已封存无法核验来源的待同步请求，共 ' + stored.queue.length + ' 条');
    }
    ctx.state.write(STORE,{ version:2,aliasSecret:stored.aliasSecret,sequence:stored.sequence,queue:[] });
  }
  function readState() {
    const value = ctx.state.read(STORE);
    return {
      version: 2,
      aliasSecret: typeof value?.aliasSecret === 'string' ? value.aliasSecret : randomBytes(32).toString('hex'),
      sequence: Number.isSafeInteger(value?.sequence) ? value.sequence : 0,
      queue: Array.isArray(value?.queue) ? value.queue : [],
    };
  }

  function request(route, body, timeoutMs = settings.timeout, signal) {
    const address = settings.local ? settings.local.status.url : settings.base;
    const admin = route === 'libraries' || body.binding_id === 'managed-persona' && ['library','persona'].includes(route)
      && settings.cards.some(c => c.created && c.role === body.role);
    const token = route.startsWith('tasks/') ? settings.executorToken : admin ? settings.creator : settings.token;
    if (!address || !token) return Promise.resolve({ ok:false, status:503 });
    return ctx.http.request(`${address}/v2/${route}`, {
      method: 'POST', json: true, redirect: 'manual', timeoutMs, signal,
      ...(['graph', 'library', 'persona'].includes(route) ? { maxBytes: LIBRARY_RESPONSE_BYTES } : {}),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function captureBody(event, binding, entry, aliasSecret) {
    const { type, sessionKey, observedAt, data } = event;
    const { segment, version, sequence } = entry;
    const inbound = type === 'message.received';
    const ref = (kind, value) => kind === 'actor' ? actorRef(settings, aliasSecret, sessionKey, value)
      : alias(aliasSecret, sessionKey, kind, String(value));
    const segments = sanitizeSegments(data.segments, (value) => redact(value, settings.literals), ref);
    const text = inbound ? redact(data.text, settings.literals)
      : segments.filter(({ type }) => type === 'text').map(({ data }) => data.text ?? '').join('');
    const delivery = inbound ? 'observed' : data.status === 'accepted' ? 'sent' : data.status;
    const row = {
      id: segment, type: 'message', nexus_type: type,
      speaker: inbound ? 'user' : data.origin === 'reply' ? 'assistant' : 'system',
      observed_at: observedAt, delivery, visibility: delivery === 'sent' ? 'observed' : delivery, segments,
    };
    if (text) row.text = text;
    const reply = segments.find((part) => part.type === 'reply' && part.data.message_ref);
    if (reply) row.reply_ref = reply.data.message_ref;
    if (data.messageId) row.message_ref = ref('message', data.messageId);
    if (inbound) {
      row.source = data.source;
      row.occurred_at = data.occurredAt ?? null;
      row.at_self = data.atSelf === true;
      row.quote_target_is_self = data.quoteTargetIsSelf === true;
      if (data.author?.id) row.actor_ref = ref('actor', data.author.id);
      if (settings.retainActorIdentity && data.author?.name) {
        row.speaker_label = redact(String(data.author.name), settings.literals).trim().slice(0, 80);
      }
    } else {
      row.status = data.status;
      row.origin = data.origin;
      if (data.attemptId) row.attempt_ref = ref('attempt', data.attemptId);
      if (typeof data.error?.code === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(data.error.code)) {
        row.error_code = redact(data.error.code, settings.literals);
      }
    }
    return { ...binding.address, ...(version ? { persona_revision: version } : {}), version: 1, instance: binding.instance,
      stream: `nexus-${alias(aliasSecret, sessionKey)}`, segment, sequence, revision: 1,
      format: 'conversation.v1', payload: { records: [row], capture: 'nexus-event-v1' } };
  }

  function enqueue(event) {
    if (ending) return;
    if (event.type === 'message.revoked') {
      // 上一轮也可能引用了撤回消息。只清会话内的短期话题，不删除服务端已接收的来源。
      takeTopic(event.sessionKey);
      return;
    }
    if (!settings.capture) return;
    const { binding, version } = settings.select(event.sessionKey,event.role) ?? {};
    if (!binding) return;
    const state = readState();
    const { id, sessionKey:key, eventId } = event;
    const segment = eventId.startsWith('evt-') ? alias(state.aliasSecret,key,event.type,eventId)
      : alias(state.aliasSecret,key,event.type,eventId,id);
    const sequence = Math.max(state.sequence + 1, ctx.now());
    const item = { key, id, segment, sequence, version, role:binding.address.role,
      destination:binding.destination, attempts:0, retryAt:0 };
    state.sequence = sequence;
    state.queue.push(item);
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) {
      if (!warned) ctx.log('记忆同步积压达到容量上限，请检查服务连接');
      warned = true;
      return;
    }
    ctx.state.write(STORE,state);
    void flush();
  }

  async function drain() {
    const {queue,aliasSecret} = readState();
    const ready = queue.filter(entry => entry.retryAt <= ctx.now()).slice(0,12);
    for (const entry of ready) {
      if (stopped) return;
      let acknowledged = false;
      try {
        const event = ctx.conversations.read(entry.key,{id:entry.id,changes:true}).messages[0];
        const binding = event && settings.select(event.sessionKey,event.role)?.binding;
        if (!event || !destinations.has(entry.destination) || binding?.destination !== entry.destination || binding.address.role !== entry.role) {
          acknowledged = true;
          continue;
        }
        const body = captureBody(event,binding,entry,aliasSecret);
        if (Buffer.byteLength(JSON.stringify(body)) > SOULKIT_LIMIT) {
          ctx.log('单条对话超过记忆服务接收上限，已跳过');
          acknowledged = true;
          continue;
        }
        const reply = await request('capture', body);
        acknowledged = reply?.ok && ['accepted', 'duplicate'].includes(reply.json?.status);
        if (TERMINAL_CAPTURE.has(reply?.status)) {
          acknowledged = true;
          if (reply.status !== 409) ctx.log(`记忆服务拒绝本条记录，已停止重试（HTTP ${reply.status}）`);
        }
      } catch (error) {
        if (error?.code === 'conversation_denied') acknowledged = true;
      } finally {
        if (!stopped) settle(entry,acknowledged);
      }
    }
  }

  function settle(entry,acknowledged) {
    const state = readState();
    const index = state.queue.findIndex((item) => item.segment === entry.segment
      && item.destination === entry.destination && item.sequence === entry.sequence
      && item.attempts === entry.attempts);
    if (index === -1) return;
    if (acknowledged) {
      state.queue.splice(index, 1);
      warned = false;
    } else {
      const attempts = entry.attempts + 1;
      const retryAt = ctx.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
      state.queue[index] = { ...entry, attempts, retryAt };
    }
    ctx.state.write(STORE, state);
  }

  function flush() {
    if (stopped || !settings?.capture) return Promise.resolve();
    if (!running) running = drain().catch(() => ctx.log('记忆同步尚未完成，将自动重试')).finally(() => { running = null; });
    return running;
  }

  // Only the preceding wake in this session can disambiguate a short follow-up.
  // A topic is consumed once, never written to plugin state or replayed on restart.
  const topics = new Map();
  const queries = new Map();
  function takeTopic(key) {
    queries.delete(key);
    const previous = topics.get(key);
    if (previous) {
      clearTimeout(previous.timer);
      topics.delete(key);
    }
    return previous;
  }

  async function prepare({ sessionKey, role, trigger, budgetMs, signal, report }) {
    if (ending || signal?.aborted) return;
    if (!settings?.recall) { report?.('disabled'); return; }
    if (trigger?.backfill || trigger && !['message', 'reaction'].includes(trigger.kind)) {
      report?.('no-trigger'); return;
    }
    const previous = takeTopic(sessionKey);
    const binding = settings.select(sessionKey, role)?.binding;
    if (!binding) { report?.('unbound'); return; }
    // Empty v2 queries request background only. Never reuse text from a previous wake.
    const text = trigger?.kind === 'message' && typeof trigger.text === 'string'
      ? redact(trigger.text, settings.literals).trim() : '';
    const lookup = EXPLICIT_LOOKUP.test(text);
    const writeHint = settings.tools && ctx.actions?.trustedInvocation && !lookup && WRITE_REQUEST.test(text)
      ? WRITE_HINT : '';
    const query = (lookup ? text.replace(EXPLICIT_LOOKUP, '') : text).replace(/\s+/gu, ' ').trim().slice(0, 2000).trim();
    if (!query && lookup) { report?.('no-trigger'); return; }
    const current = {};
    queries.set(sessionKey,current);
    try {
      const timeoutMs = Math.min(settings.timeout, budgetMs ?? settings.timeout);
      if (timeoutMs <= 0) { report?.('timeout'); return; }
      const payload = { ...binding.address, query };
      let topic;
      if (lookup) payload.limit = 3;
      if (!lookup && trigger?.author?.id) {
        const secret = ctx.state.read(STORE)?.aliasSecret;
        if (typeof secret === 'string' && secret) {
          const actor = actorRef(settings, secret, sessionKey, trigger.author.id);
          payload.participants = [actor];
          const now = ctx.now();
          if (FOLLOW_UP.test(query)) {
            if (previous?.binding.destination === binding.destination && previous.actor === actor && now >= previous.at
                && now - previous.at < TOPIC_MS) payload.recent = [previous.query];
          } else if (query && !WRITE_REQUEST.test(query) && !/[\x00-\x1f\x7f]/u.test(query)) {
            topic = { binding, actor, at: now, query: Array.from(query).slice(0, 1000).join('').trim() };
          }
        }
      }
      const result = await request(lookup ? 'search' : 'context', payload, timeoutMs, signal);
      if (queries.get(sessionKey) !== current) return;
      if (!ending && !signal?.aborted && result?.ok) {
        if (!lookup) {
          // 超时、取消和拒绝访问均不能成为下一轮追问的查询依据。
          if (topic && ['found','no_match'].includes(result.json?.status)) {
            const timer = setTimeout(() => {
              if (topics.get(sessionKey)?.timer === timer) topics.delete(sessionKey);
            }, TOPIC_MS);
            timer.unref?.();
            topics.set(sessionKey, { ...topic, timer });
          }
          const memory = renderContext(result.json, settings.budget);
          if (!writeHint && !memory) report?.('no-match');
          return [writeHint, memory].filter(Boolean).join('\n');
        }
        const hits = renderHits(result.json, settings.budget);
        if (!hits) report?.('no-match');
        return hits;
      }
      if (!ending && !signal?.aborted) report?.(result?.error?.code === 'timeout' ? 'timeout' : 'unavailable');
    } catch (error) {
      if (!ending && !signal?.aborted) report?.(error?.name === 'TimeoutError' ? 'timeout' : 'unavailable');
    } finally {
      if (queries.get(sessionKey) === current) queries.delete(sessionKey);
    }
  }

  ctx.prompt.register({ id: NODE, label: 'Soulkit 记忆', when: PROMPT_WHEN, delivery: { fold: 'auto' }, prepare,
    render: ({ prepared }) => prepared?.[NODE] ?? '' });
  registerMemoryActions(ctx, settings, request, () => ending);
  const organization = startOrganization(ctx,settings,request,role => !retired(ctx,settings.base,role));
  const stopSync = startSync(ctx, settings, request, () => ending, destinations, organization);
  const unsubscribe = settings?.capture || settings?.recall ? ctx.conversations?.subscribe(enqueue) : null;
  const timer = settings?.capture ? setInterval(() => { void flush(); }, settings.period) : null;
  timer?.unref();
  function dispose() {
    stopped = ending = true;
    organization.stop();
    unsubscribe?.();
    queries.clear();
    for (const key of topics.keys()) takeTopic(key);
    stopSync();
    settings?.local?.release();
    if (timer) clearInterval(timer);
  }

  return { dispose, hooks: {
    async onShutdown() {
      ending = true;
      organization.stop();
      if (timer) clearInterval(timer);
      let deadline;
      try {
        if (settings?.capture) {
          await Promise.race([(async () => { await flush(); await flush(); })(),
            new Promise((resolve) => { deadline = setTimeout(resolve, settings.timeout + 100); })]);
        }
      } finally {
        clearTimeout(deadline);
        dispose();
      }
    },
  } };
}
