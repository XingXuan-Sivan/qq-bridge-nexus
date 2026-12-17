import { redactCredentials, redactKnown } from './redact.mjs';

const PATH_RE = /((?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]+|\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9])(?:\/home\/|\/Users\/|\/root\/)[^\s"'<>|]*)/g;

const KINDS = [
  { kind: 'credential', re: /MISSING_CREDENTIAL|INVALID_CREDENTIAL|no api key|invalid[_ ]api[_ ]key|api key (?:is )?(?:invalid|missing)/i, hint: '请检查执行体配置中的 API Key 或登录状态' },
  { kind: 'quota', re: /insufficient[_ ](?:balance|quota|credits?|funds)|billing_hard_limit_reached|余额不足|账户欠费|额度(?:已)?用尽/i, hint: '请检查模型账户余额和额度' },
  { kind: 'rate', re: /rate.?limit|too many requests|\b429\b|HTTP_429/i, hint: '模型服务限流，将自动重试' },
  { kind: 'model', re: /model[_ ](?:not[_ ]found|access[_ ]denied)|no access to model|模型不存在/i, hint: '请检查模型名称和访问权限' },
  { kind: 'network', re: /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|network error|fetch failed|socket hang up|timed? ?out|timeout|HTTP_50[0234]/i, hint: '请检查执行体或模型服务的连接' },
];

/** 从错误对象里取一个不含秘密的错误码。 */
export function agentErrorCode(error) {
  const codes = [error?.code, error?.error?.code, error?.data?.error?.code, error?.data?.code,
    error?.details?.code, error?.error?.type, error?.data?.error?.type, error?.status, error?.statusCode];
  const symbolic = codes.filter(c => typeof c === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{1,60}$/.test(c) && !/^HTTP_\d{3}$/.test(c));
  const direct = symbolic.find(c => KINDS.some(k => k.re.test(c)));
  if (direct) return direct;
  const http = codes.find(c => /^(?:HTTP_)?[45]\d\d$/.test(String(c)));
  if (http != null) return 'HTTP_' + String(http).slice(-3);
  if (symbolic.length) return symbolic[0];
  if (typeof error?.code === 'number') return 'HTTP_' + error.code;
  const msg = String(error?.message ?? error ?? '');
  const quoted = /code[\s:=]*["'`]?([A-Z][A-Z0-9_]{3,60})["'`]?/.exec(msg);
  if (quoted) return quoted[1];
  const status = /\b(4\d\d|5\d\d)\b/.exec(msg);
  if (status) return `HTTP_${status[1]}`;
  return 'UNKNOWN';
}

/**
 * @param {unknown} error   DSH 回合结束原因里的 error（或 accepted.result.error）
 * @param {object} [o]
 * @param {string[]} [o.secrets]  需要精确抹掉的已知秘密（会话令牌等）
 * @returns {{code:string, kind:string, hint:string|null, logText:string, detail:string, retryAfterMs:number}}
 */
export function describeAgentError(error, { secrets = [] } = {}) {
  const code = agentErrorCode(error);
  const raw = String(error?.message ?? error?.error?.message ?? error?.data?.error?.message ??
    (typeof error === 'string' ? error : ''));
  const byCode = KINDS.find(k => k.re.test(code));
  // 明确的供应方错误优先，HTTP 状态只说明请求被拒的方式。
  const evidence = [error?.error?.message,error?.data?.error?.message,raw].filter(x => typeof x === 'string');
  const byMessage = KINDS.find(k => evidence.some(s => k.re.test(s)));
  const specific = ['quota','credential','model'].includes(byMessage?.kind);
  const match = /^HTTP_\d{3}$/.test(code) && specific ? byMessage : byCode ?? byMessage;
  const headers = error?.headers;
  const after = error?.retryAfter ?? headers?.['retry-after'] ?? headers?.['Retry-After'] ??
    (typeof headers?.get === 'function' ? headers.get('retry-after') : undefined) ?? error?.details?.retryAfter;
  const ms = Number(error?.retryAfterMs) || (Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - Date.now());
  const retryAfterMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const detail = redactKnown(redactCredentials(raw), secrets).replace(PATH_RE, '<路径>').replace(/\s+/g, ' ').trim().slice(0, 200);
  return {
    code, retryAfterMs,
    kind: match?.kind ?? 'other',
    hint: match?.hint ?? null,
    detail,
    logText: `[${code}] ${detail || '（无错误信息）'}`,
  };
}
