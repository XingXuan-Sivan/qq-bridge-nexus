// 声明 → 执行：把一次动作变成一次桥接 HTTP 调用。
//
// 这一层只负责传输与鉴权（谁的身份、发到哪个端口、错误怎么变成人话），不认识任何具体动作。
// 动作的主体在 src/actions/groups/（核心）与平台声明（平台组）里，各自只写「要什么」
// 与「调哪个端点」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeModelData } from '../model-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根：配置与状态文件都在这里。 */
export const ROOT = path.resolve(__dirname, '../..');

export { serializeModelData };

export function getConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}

/**
 * 桥接控制台的令牌：每次请求都重新读，避免令牌变了之后本进程还拿着启动时的旧值一直 401。
 * 校验口径必须与桥接一致（长度 16~128、只允许 [A-Za-z0-9_-]，不合法就忽略并回退状态文件），
 * 否则用户手填一个短令牌时桥接正常运行、这边每个工具都 401，且看不出原因是格式不合法。
 */
export function readConsoleToken() {
  try {
    const configured = String(getConfig().consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 * 桥接个别分支会回一个对象（例如 `{code, message}`），直接 String 化只剩 "[object Object]"，
 * 模型和运维都读不到任何信息。
 */
export function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

/**
 * 桥接 API 请求头：控制台令牌 + 「这是一次智能体调用」。
 *
 * `x-agent-call` 绝不能随令牌一起被省略：桥接据此把「没带会话令牌」判定为拒绝，
 * 而不是退化成管理端全权。省掉这个头会让「模型漏传 token」变成提权（confused deputy）。
 */
export function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  return {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {}),
    'x-agent-call': '1'
  };
}

export async function agentApi(pathname, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${pathname}`, {
    ...rest,
    headers,
    signal: AbortSignal.timeout(timeoutMs)
  });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    throw new Error(errorText(body?.error, `桥接 API HTTP ${res.status}`));
  }
  // 部分端点用 200 + {ok:false,error} 表达业务失败。不检查 body.ok 会把「被拦截」
  // 当成「发送成功」上报给模型，模型据此认为消息已发出，是典型的静默错误。
  // 例外：act 的「没配上」是正常业务结果（ok:false + miss:true + text 候选），候选就在
  // text 里，当成错误会把候选吞掉，只剩「未说明原因」。
  const softMiss = Boolean(body && typeof body === 'object' && body.ok === false && body.miss === true && typeof body.text === 'string');
  if (body && typeof body === 'object' && body.ok === false && !softMiss) {
    throw new Error(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）'));
  }
  return body;
}

/**
 * 平台组的 op：声明给 `call`，这里带着会话令牌把请求发出去。
 *
 * `call` 只描述请求（path/body/timeoutMs），不碰网络；那样平台适配器里就没有鉴权代码，
 * 换一个平台也不必重复一遍「怎么拿控制台令牌、怎么判断 ok:false」。
 */
export async function runDeclaredAction(spec, args) {
  const { key, token, ...rest } = args;
  let request;
  try {
    request = spec.call({ ...rest, key, token });
  } catch (error) {
    return { content: [{ type: 'text', text: `${spec.failure || '动作失败'}：${error?.message ?? error}` }], isError: true };
  }
  try {
    const data = await agentApi(request.path, {
      method: 'POST',
      headers: { 'x-agent-token': token },
      body: JSON.stringify(request.body),
      timeoutMs: request.timeoutMs ?? 60000
    });
    if (typeof spec.render === 'function') {
      const rendered = spec.render(data, { ...rest, key, token });
      if (rendered) return rendered;
    }
    return { content: [{ type: 'text', text: serializeModelData(data) }] };
  } catch (error) {
    return { content: [{ type: 'text', text: `${spec.failure || '动作失败'}：${error?.message ?? error}` }], isError: true };
  }
}
