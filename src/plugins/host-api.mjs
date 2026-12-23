// 每个插件拿到的 ctx（docs/design/PLUGIN_SYSTEM_SPEC.md §3.2）。
//
// 权限在这里收口：没申请的权限，ctx 上**根本不存在**对应属性。
// 这样插件越权时是 `TypeError`，而不是「调用成功但被内核忽略」——后者会让插件作者
// 以为能力可用，直到线上才发现没生效。
import { z } from '../actions/schema.mjs';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeSegments } from '../user-side/segments.mjs';
import { deepFreeze } from '../lib/freeze.mjs';

const STATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const HTTP_BYTES_DEFAULT = 256 * 1024;
const HTTP_BYTES_MAX = 2 * 1024 * 1024;
const HTTP_TIMEOUT_DEFAULT = 5000;
const HTTP_TIMEOUT_MAX = 30000;
const HTTP_REDIRECT_MAX = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** 出参只收「字符串 / 单个段 / 段数组」，出口统一成中立段数组。 */
function toSegments(payload) {
  if (typeof payload === 'string') return normalizeSegments([{ type: 'text', data: { text: payload } }]);
  if (Array.isArray(payload)) return normalizeSegments(payload);
  if (payload && typeof payload === 'object' && typeof payload.type === 'string') return normalizeSegments([payload]);
  if (payload === null || payload === undefined) return [];
  throw new Error('send 只接受字符串、单个消息段或消息段数组');
}

/** 稳定的错误码：插件靠它分支，不靠错误文本。 */
function httpError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** 地址校验：不合法就抛，`code` 由调用方转成结果对象。 */
function safeUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch (error) {
    throw httpError('blocked_url', `网址不合法：${rawUrl}`, error);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw httpError('blocked_url', `只允许 http/https，收到 ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase();
  // 云元数据与链路本地：插件没有理由访问，直接拒绝（环回地址仍然允许，本机服务就在环回上）。
  if (host === 'metadata.google.internal' || host === 'metadata' || /^169\.254\./.test(host)) {
    throw httpError('blocked_url', `拒绝访问链路本地/元数据地址: ${host}`);
  }
  return url;
}

/**
 * 边读边计数：越过 maxBytes 立即停下并 abort，不把整个响应先读进内存再判大小。
 * 是否「超限」由返回值告诉调用方 —— 它是一条可判定的结果，不是异常。
 */
async function readBody(response, { maxBytes, controller }) {
  const stream = response.body;
  if (!stream || typeof stream.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      controller?.abort();
      return { body: '', overflow: true };
    }
    return { body: buffer.toString('utf8'), overflow: false };
  }
  const reader = stream.getReader();
  const chunks = [];
  let bytes = 0;
  let overflow = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      if (bytes + value.length > maxBytes) {
        overflow = true;
        controller?.abort();
        break;
      }
      chunks.push(Buffer.from(value));
      bytes += value.length;
    }
  } catch (error) {
    if (!overflow) throw error;
  } finally {
    try { await reader.cancel(); } catch { /* 已读完、已截断或已断开 */ }
  }
  return { body: overflow ? '' : Buffer.concat(chunks).toString('utf8'), overflow };
}

/**
 * @param {object} options
 * @param {string} options.id
 * @param {string} options.version
 * @param {string[]} options.permissions
 * @param {object} options.config
 * @param {string} options.stateDir      桥接的 state 根目录
 * @param {(message: string) => void} options.log
 * @param {object} options.deps          { roles, registerPluginCommand, sendMessage, hasSession, fetch, registerConsoleRoute, consoleBasePath, registerPluginActions, askAgent, agentSession, agentInfo, now, random }
 */
export function createHostApi({ id, version, permissions, config, stateDir, log, deps }) {
  const granted = new Set(permissions);
  const pluginStateDir = path.join(stateDir, 'plugins', id);
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const ctx = {
    id,
    version,
    log: (message) => log(`[plugin:${id}] ${message}`),
    config: deepFreeze(structuredClone(config ?? {})),
    now: () => (typeof deps.now === 'function' ? deps.now() : Date.now()),
    random: () => (typeof deps.random === 'function' ? deps.random() : Math.random()),
  };

  if (granted.has('state:store')) {
    ctx.state = {
      directory: path.resolve(pluginStateDir),
      read(name) {
        if (!STATE_NAME_RE.test(String(name))) throw new Error(`非法状态名: ${name}`);
        const file = path.join(pluginStateDir, `${name}.json`);
        try {
          return JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (error) {
          if (error?.code === 'ENOENT') return null;
          throw error;
        }
      },
      write(name, value) {
        if (!STATE_NAME_RE.test(String(name))) throw new Error(`非法状态名: ${name}`);
        fs.mkdirSync(pluginStateDir, { recursive: true });
        const file = path.join(pluginStateDir, `${name}.json`);
        const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
        fs.renameSync(temporary, file);
      },
    };
  }

  if (granted.has('member:read')) {
    // 名录只读：会话 key 由核心解释，插件拿不到平台 id 的解析规则。
    ctx.members = {
      list: async (sessionKey) => {
        try {
          return await deps.listMembers?.(String(sessionKey ?? '')) ?? [];
        } catch {
          return [];
        }
      },
    };
  }

  if (granted.has('wake:request')) {
    // 唤醒请求由核心校验、合并后交给调度器；插件不接触内部调度函数。
    ctx.wake = {
      request: async (request) => {
        try {
          return await deps.requestWake?.(request) ?? { ok: false, coalesced: false };
        } catch {
          return { ok: false, coalesced: false };
        }
      },
    };
  }

  // 当前激活的用户平台 id；插件用 `platforms` 清单守卫自己的激活范围。
  try {
    ctx.platforms = Object.freeze([...(deps.platforms?.() ?? [])]);
  } catch {
    ctx.platforms = Object.freeze([]);
  }

  if (deps.conversations && granted.has('conversations:read')) {
    const allowed = key => !deps.allowConversation || deps.allowConversation(key);
    ctx.conversations = Object.freeze({
      read(key, options) {
        if (!allowed(key)) throw Object.assign(Error('无权访问该会话'),{code:'conversation_denied'});
        return deps.conversations.read(key,options);
      },
      subscribe(handler) {
        if (typeof handler !== 'function') throw TypeError('需要对话处理函数');
        return deps.conversations.subscribe(record => {
          if (allowed(record.sessionKey)) return handler(record);
        });
      },
    });
  }
  if (deps.roles) {
    const roles = {};
    for (const [permission, methods] of Object.entries({
      'roles:read': ['list', 'read', 'resolve'], 'roles:write': ['create', 'update', 'rename'],
      'roles:delete': ['delete'], 'roles:assign': ['assign'],
    })) {
      if (granted.has(permission)) for (const method of methods) roles[method] = deps.roles[method];
    }
    if (Object.keys(roles).length) ctx.roles = Object.freeze(roles);
  }

  if (granted.has('media:provide') && deps.registerMedia) {
    ctx.media = Object.freeze(Object.fromEntries(['kind', 'resolver', 'locator', 'transformer', 'renderer', 'generator', 'processor']
      .map(type => [type, definition => deps.registerMedia(type, definition)])));
  }
  if (granted.has('action:register')) {
    // Agent 工具：插件声明一组动作，内核校验它与清单 `actions` 段一致后登记进动作表，
    // 于是它和其它工具一样出现在提示词、`/api/actions` 快照与控制台「命令」页里。
    ctx.actions = {
      schema: z,
      trustedInvocation: true,
      register: (definition) => deps.registerPluginActions?.(definition, id),
    };
  }

  /**
   * @typedef {{operation:string,attempt:string}} AgentAttempt
   * @typedef {AgentAttempt & {key:string,label:string,title:string,timeoutMs?:number,signal?:AbortSignal}} AgentRequest
   * @typedef {AgentRequest & {mode:'task'}} AgentTask
   * @typedef {AgentRequest & {mode:'conversation',channel:string}} AgentConversation
   * @typedef {{task:boolean,maxInput:number,reason?:string,conversation:boolean,conversationMaxInput:number,
   *    conversationReason?:string,model?:string,provider?:string,priced?:boolean}} AgentCapability
   * @typedef {{status:string,executionRef:string,usageRef:string,model:string,finishReason?:string,
   *    text?:string,workspaceRef?:string,sessionRef?:string}} AgentExecution
   */
  if (granted.has('agent:ask')) {
    // 通用 Agent 能力：一次性问答、多轮会话、只查不建。会话 id 只是诊断信息，
    // 插件不能把它当句柄传回内核；preset 由内核转交桥接校验。
    ctx.agent = {
      ask: (text, options = {}) => deps.askAgent?.(id, text, options),
      session: (options = {}) => deps.agentSession?.(id, options),
      info: (key, query) => deps.agentInfo?.(id, key, query) ?? null,
    };
  }

  if (granted.has('command:register')) {
    // 插件命令统一打上来源与 pluginId：内置永远优先，插件之间按 pluginId 字典序；
    // 卸载/重载时内核按 pluginId 批量注销，插件不需要自己清。
    ctx.commands = {
      register: (definition) => deps.registerPluginCommand(definition, id),
    };
  }

  if (granted.has('prompt:provide')) {
    // 节点先进 staging，activate 成功后才生效；停用/卸载由内核按 owner 批量注销。
    ctx.prompt = {
      register: (definition) => deps.registerPromptBlock(definition, id),
    };
  }

  if (granted.has('task:provide')) {
    // 定时任务类型：注册后控制台能选到，执行时由内核把任务交给插件的 run()。
    ctx.scheduler = {
      registerTaskType: (definition) => deps.registerTaskType(definition, id),
    };
  }

  if (granted.has('adapter:provide')) {
    // 两端适配器：平台/Agent 的描述性注册，卸载时内核按 pluginId 批量清。
    ctx.adapters = {
      register: (kind, adapter) => deps.registerAdapter?.(kind, adapter, id),
      unregister: () => deps.unregisterAdapters?.(id),
    };
  }

  if (granted.has('transport:provide')) {
    // 插件提供 UserPlatform 实现（连接/发送）。内核只把**已校验、已降级**的段
    // 交给它的 send；能力声明由它自己报，内核不允许它扩大已声明能力。
    ctx.transport = {
      register: (definition) => deps.registerTransport?.(definition, id),
      unregister: () => deps.unregisterTransport?.(id),
    };
  }

  if (granted.has('agent:provide')) {
    // 插件提供 Agent 平台（执行体）。与 transport 同形，但多一道校验：注册时必须给出
    // `createRuntime`（连接层），少了就直接拒 ——
    // 「能被选为当前执行体」是个承诺，不能等到被选中的那一刻才验。
    // 能力位同理不由插件自证：它声明的 `capabilities` 只是描述，真正的闸门是 port 装配。
    ctx.agentPlatforms = {
      register: (definition) => deps.registerAgentProvider?.(definition, id),
      list: () => deps.listAgentPlatforms?.() ?? [],
    };
  }

  if (granted.has('message:send')) {
    // 出站：插件只能给「文本或中立段」，准入、段校验、能力降级全在内核里。
    // 投递回执里的来源由宿主定型为 `plugin`，分片位置也由宿主决定 —— 这两个字段下游插件
    // 当成可信信息用，不能由发送方自报。
    ctx.message = {
      async send(key, payload, options = {}) {
        const target = String(key ?? '').trim();
        if (!target) throw new Error('send: 会话 key 不能为空');
        if (!deps.hasSession?.(target)) throw new Error(`未知会话: ${target}`);
        const segments = toSegments(payload);
        if (!segments.length) return null;
        const result = await deps.sendMessage(target, segments, { timeoutMs: options.timeoutMs, origin: 'plugin' });
        return result?.messageId ?? null;
      },
    };
  }

  if (granted.has('http:request')) {
    /**
     * 发一个 HTTP 请求，永远用一个结果对象回答：
     *
     *   { ok, status, headers: { etag, location }, body, json, error: { code, message } | null }
     *
     * 只有一种形状 —— 插件不必在「拿到了响应」与「抛了一个异常」之间分两条路走。
     * `ok` 只在 2xx 且未请求 JSON 解析失败时为真；`status` 永远是数字（传输层失败为 0）；
     * `error.code` 是稳定闭集：
     *   blocked_url   网址非法，或指向链路本地/元数据地址
     *   network       DNS/连接/TLS 失败，或读到一半断开
     *   timeout       超过 timeoutMs 仍未完成（含读响应体）
     *   aborted       调用方通过 signal 取消
     *   redirect      跟随时跳转到了不允许的地址，或超过跳转上限
     *   too_large     响应体超过 maxBytes（边读边限，不会先读完再判）
     *   invalid_json  声明了 `json: true` 但正文不是合法 JSON
     *
     * `redirect` 默认 'manual'：不跟跳转，3xx 与 `location` 原样返回；传 'follow' 时
     * 每次跳转都重新过地址校验，最多 3 跳。
     */
    async function request(rawUrl, options = {}) {
      const timeoutMs = Math.max(200, Math.min(HTTP_TIMEOUT_MAX, Number(options.timeoutMs) || HTTP_TIMEOUT_DEFAULT));
      const maxBytes = Math.max(1024, Math.min(HTTP_BYTES_MAX, Number(options.maxBytes) || HTTP_BYTES_DEFAULT));
      const follow = options.redirect === 'follow';
      let method = String(options.method ?? 'GET').toUpperCase();
      let body = options.body;
      const fail = (code, message, status = 0, headers = { etag: null, location: null }) => deepFreeze({
        ok: false, status, headers, body: '', json: null, error: { code, message: String(message ?? '') },
      });

      const controller = new AbortController();
      const outer = options.signal;
      const onAbort = () => controller.abort();
      if (outer) {
        if (outer.aborted) return fail('aborted', '请求已取消');
        outer.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      // 个别传输实现会在取消后正常返回响应或最后一段正文，不能把迟到内容交给插件。
      const cancelled = () => outer?.aborted ? fail('aborted', '请求已取消')
        : fail('timeout', `请求超过 ${timeoutMs}ms`);
      try {
        let url;
        try {
          url = safeUrl(rawUrl);
        } catch (error) {
          return fail(error?.code ?? 'blocked_url', error?.message ?? error);
        }

        let response = null;
        for (let hop = 0; ; hop += 1) {
          try {
            response = await fetchImpl(url.href, {
              method,
              headers: options.headers,
              body,
              redirect: 'manual',
              signal: controller.signal,
            });
          } catch (error) {
            if (outer?.aborted) return fail('aborted', '请求已取消');
            if (controller.signal.aborted) return fail('timeout', `请求超过 ${timeoutMs}ms`);
            return fail('network', `请求失败：${error?.message ?? error}`);
          }
          if (controller.signal.aborted) {
            void Promise.resolve().then(()=>response.body?.cancel?.()).catch(()=>{});
            return cancelled();
          }
          const location = response.headers?.get?.('location');
          if (!follow || !REDIRECT_STATUSES.has(response.status) || !location) break;
          if (hop >= HTTP_REDIRECT_MAX) return fail('redirect', `跳转超过 ${HTTP_REDIRECT_MAX} 次`, response.status);
          try { await response.body?.cancel?.(); } catch { /* 丢弃这一跳的正文 */ }
          let next;
          try {
            next = safeUrl(new URL(location, url).href);
          } catch (error) {
            return fail('redirect', error?.message ?? error, response.status);
          }
          url = next;
          if (response.status === 303) {
            method = 'GET';
            body = undefined;
          }
        }

        const header = (name) => (typeof response.headers?.get === 'function' ? response.headers.get(name) : null);
        const headers = { etag: header('etag'), location: header('location') };
        let read;
        try {
          read = await readBody(response, { maxBytes, controller });
        } catch (error) {
          if (controller.signal.aborted && !outer?.aborted) return fail('timeout', `读取响应超过 ${timeoutMs}ms`, response.status, headers);
          if (outer?.aborted) return fail('aborted', '请求已取消', response.status, headers);
          return fail('network', `读取响应失败：${error?.message ?? error}`, response.status, headers);
        }
        if (read.overflow) return fail('too_large', `响应超过 ${maxBytes} 字节`, response.status, headers);

        if (controller.signal.aborted) return cancelled();
        const wantJson = options.json === true;
        let json = null;
        if (read.body.trim()) {
          try {
            json = JSON.parse(read.body);
          } catch (error) {
            if (wantJson) return fail('invalid_json', `响应不是合法 JSON：${error?.message ?? error}`, response.status, headers);
          }
        } else if (wantJson) {
          return fail('invalid_json', '响应体为空，无法解析 JSON', response.status, headers);
        }

        return deepFreeze({
          ok: response.status >= 200 && response.status < 300,
          status: response.status,
          headers,
          body: read.body,
          json,
          error: null,
        });
      } finally {
        clearTimeout(timer);
        outer?.removeEventListener?.('abort', onAbort);
      }
    }
    ctx.http = { request };
  }

  if (granted.has('console:page')) {
    // 插件页面的接口：路径挂在 `/plugin-api/<id>` 下，鉴权与 404 由桥接统一处理。
    ctx.console = {
      route: (definition) => deps.registerConsoleRoute?.(definition, id),
    };
  }

  return ctx;
}
