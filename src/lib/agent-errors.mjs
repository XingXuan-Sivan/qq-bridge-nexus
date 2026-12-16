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
  const direct = error?.code ?? error?.data?.code ?? error?.details?.code;
  if (typeof direct === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{1,60}$/.test(direct)) return direct;
  if (typeof direct === 'number') return `HTTP_${direct}`;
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
 * @returns {{code:string, kind:string, hint:string|null, logText:string, detail:string}}
 */
export function describeAgentError(error, { secrets = [] } = {}) {
  const code = agentErrorCode(error);
  const raw = String(error?.message ?? (typeof error === 'string' ? error : '') ?? '');
  const match = KINDS.find(k => k.re.test(code)) ?? KINDS.find(k => k.re.test(raw));
  const after = error?.retryAfter ?? error?.headers?.['retry-after'] ?? error?.details?.retryAfter;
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
